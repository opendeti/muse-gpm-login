#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DETI_BASE, DETI_BRIDGE_DIR } from "./bridge-modules.mjs";
import { loadAccountsFile, maskAccount } from "./accounts.mjs";
import { GpmMcpClient } from "./gpm-client.mjs";
import {
  discoverDetiBridge,
  exportMuseCookiesBackup,
  loadMuseCookiesBackup,
  resolveDetiBase,
  sealAndPostMuseSession,
  transferViaDetiBridgeApi,
  transferViaLoadedDetiBridgeExtension,
} from "./muse-bridge.mjs";
import { attachToDeti, cdpHttpUrl, signInGoogleViaCdp } from "./google-login.mjs";
import { inspectMuseViaCdp, loginMuseViaCdp } from "./muse-login.mjs";
import { getFreshTotp } from "./totp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(__dirname, "..");
const DEFAULT_ACCOUNTS_FILE = path.join(TOOL_ROOT, "accounts.txt");
const DEFAULT_GOOGLE_ACCOUNTS_FILE = path.join(TOOL_ROOT, "google-accounts.txt");
const DEFAULT_OUTPUT_DIR = path.join(TOOL_ROOT, "output");
const DEFAULT_DIAG_DIR = path.join(TOOL_ROOT, ".tmp");
const DETI_BRIDGE_EXT_DIR = DETI_BRIDGE_DIR;

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || "help", positionals: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`Muse AI + GPMLogin MCP Login Tool

Usage:
  node src/cli.mjs status [--deti-url http://127.0.0.1:7979] [--deti-token <bearer>]
  node src/cli.mjs sync-profiles [--file accounts.txt] [--group "Muse AI"] [--proxy <raw_proxy>] [--browser-version <ver>] [--concurrency 10]
  node src/cli.mjs totp <accountId|base32Secret> [--file accounts.txt] [--totp-source local|2fa-live]
  node src/cli.mjs inspect [--account <id>] [--file accounts.txt]
  node src/cli.mjs push [--account <id> | --accounts <id1,id2,...> | --all] [--file accounts.txt] [--output-dir output] [--deti-account <id>: with one --account, the Deti account it goes to]
                        [--deti-url http://127.0.0.1:3840] [--deti-token <bearer>] [--concurrency 10] [--delay-ms 0]
  node src/cli.mjs login [--account <id> | --accounts <id1,id2,...> | --all] [--file accounts.txt] [--group "Muse AI"]
                         [--deti-url http://127.0.0.1:7979] [--transfer-mode auto|api|extension]
                         [--cdp-map path/to/cdp-map.json]
                         [--concurrency 3] [--columns 2] [--window-width 920] [--window-height 720]
                         [--step-delay 1500] [--stagger-ms 2000]
                         [--proxy <raw_proxy>] [--browser-version <ver>]
                         [--totp-source local|2fa-live] [--human-timeout 180] [--keep-open]
  node src/cli.mjs flow-attach [--account <id> | --accounts <id1,id2,...> | --all] [--file google-accounts.txt] [--group "Google Flow"]
                         [--deti-url http://127.0.0.1:7979] [--concurrency 3] [--columns 3] [--window-width 640] [--window-height 560]
                         [--proxy <raw_proxy>] [--browser-version <ver>] [--totp-source local|2fa-live] [--human-timeout 180]

Notes:
  - Reads GPMLogin MCP URL & Bearer token from GPM_MCP_URL / GPM_MCP_TOKEN or %LOCALAPPDATA%\\deti-gpmlogin-mcp\\instances.json.
  - Transfers sealed Muse AI sessions to Deti Admin (default http://127.0.0.1:7979, /api/bridge/session-key & /api/bridge/session).
  - Override Deti Admin address with --deti-url, DETI_URL, or DETI_WEB_PORT.
  - Supports parallel multi-worker login (--concurrency N) with automatic window tiling and serialized Deti Bridge transfers.
  - Backs up filtered cookies to gitignored output/<accountId>.cookies.json; use 'push' to re-send backups without re-logging in.
  - Never bypasses CAPTCHAs; pauses cleanly so you can finish challenges directly in the GPMLogin browser window.
  - flow-attach (Google Flow): Google refuses a copied session, so each GPM profile ("flow-<id>", group "Google Flow") is signed in
    to Google and left OPEN; Deti drives that browser (/api/bridge/browser). Keep the profiles open while Deti makes pictures;
    after GPMLogin or the PC restarts, run flow-attach again (signed-in profiles are only handed over again).`);
}

function createMutex() {
  let chain = Promise.resolve();
  return async (fn) => {
    const prev = chain;
    let release;
    chain = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeTileGeometry(slotIndex, { columns = 3, width = 640, height = 560 } = {}) {
  const safeCols = Math.max(1, Math.min(8, Number(columns) || 3));
  const col = slotIndex % safeCols;
  const row = Math.floor(slotIndex / safeCols);
  return {
    windowSize: `${width},${height}`,
    windowPos: `${col * width + 16},${row * height + 16}`,
  };
}

export async function runWithConcurrency(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(items.length || 1, Number(concurrency) || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker(slotIndex) {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await workerFn(items[idx], idx, slotIndex);
    }
  }

  await Promise.all(Array.from({ length: limit }, (_, slotIndex) => worker(slotIndex)));
  return results;
}

function selectAccounts(allAccounts, flags, accountsFile) {
  if (typeof flags.accounts === "string") {
    const needles = new Set(
      flags.accounts
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const selected = allAccounts.filter(
      (a) => needles.has(a.accountId.toLowerCase()) || needles.has(a.email.toLowerCase()),
    );
    if (selected.length === 0) {
      throw new Error(`No accounts matched '--accounts ${flags.accounts}' in ${accountsFile}`);
    }
    return selected;
  }

  if (typeof flags.account === "string") {
    const needle = flags.account.toLowerCase();
    const selected = allAccounts.filter((a) => a.accountId === needle || a.email.toLowerCase() === needle);
    if (selected.length === 0) {
      throw new Error(`Account '${flags.account}' not found in ${accountsFile}`);
    }
    return selected;
  }

  if (flags.all) {
    return allAccounts;
  }

  console.log("Tip: pass --all (or --accounts a,b,c) with --concurrency 3 to run accounts in parallel.");
  return allAccounts.slice(0, 1);
}

async function cmdStatus(flags) {
  const detiUrl = typeof flags["deti-url"] === "string" ? flags["deti-url"] : undefined;
  const detiToken = typeof flags["deti-token"] === "string" ? flags["deti-token"] : undefined;
  const expectedDetiBase = resolveDetiBase(detiUrl) || DEFAULT_DETI_BASE;
  const gpm = new GpmMcpClient({ url: flags["gpm-url"], token: flags["gpm-token"] });

  const [gpmStatus, bridge] = await Promise.all([
    (async () => {
      try {
        const init = await gpm.initialize();
        const groups = await gpm.listGroups();
        const profiles = await gpm.listProfiles("muse-");
        return {
          reachable: true,
          url: gpm.url,
          server: init?.serverInfo,
          groupCount: groups.length,
          museProfiles: profiles.map((p) => ({
            id: p.id,
            name: p.name,
            browser: p.browser,
            hasProxy: Boolean(p.raw_proxy),
          })),
        };
      } catch (err) {
        return {
          reachable: false,
          url: gpm.url,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })(),
    discoverDetiBridge({ detiUrl, detiToken }),
  ]);

  console.log(
    JSON.stringify(
      {
        gpm: gpmStatus,
        detiBridge: bridge
          ? {
              running: true,
              base: bridge.base,
              fingerprint: bridge.fingerprint,
              ttlMs: bridge.ttlMs,
            }
          : {
              running: false,
              expectedBase: expectedDetiBase,
            },
      },
      null,
      2,
    ),
  );

  if (!gpmStatus.reachable) {
    process.exitCode = 1;
  }
}

async function cmdSyncProfiles(flags) {
  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_ACCOUNTS_FILE;
  const groupName = typeof flags.group === "string" ? flags.group : "Muse AI";
  const globalProxy = typeof flags.proxy === "string" ? flags.proxy : undefined;
  const browserVersion = typeof flags["browser-version"] === "string" ? flags["browser-version"] : undefined;

  const accounts = loadAccountsFile(accountsFile);
  const concurrency = Math.max(1, Math.min(20, Number(flags.concurrency || Math.min(10, accounts.length || 1))));
  const gpm = new GpmMcpClient({ url: flags["gpm-url"], token: flags["gpm-token"] });
  const [group, existingProfiles] = await Promise.all([gpm.ensureGroup(groupName), gpm.listProfiles("muse-")]);
  const existingMap = new Map(existingProfiles.map((p) => [p.name, p]));
  console.log(`GPMLogin group '${group.name}' ready (id: ${group.id}); syncing ${accounts.length} profiles (concurrency=${concurrency}).`);

  const summary = await runWithConcurrency(accounts, concurrency, async (acc) => {
    const { profile, created, updated } = await gpm.ensureProfile({
      name: acc.profileName,
      groupId: group.id,
      browserVersion,
      rawProxy: acc.proxy || globalProxy,
      note: `Muse AI account: ${acc.email}`,
      existingMap,
    });
    return {
      ...maskAccount(acc),
      profileId: profile.id,
      action: created ? "created" : updated ? "updated" : "reused",
      browser: profile.browser,
    };
  });
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdTotp(positionals, flags) {
  const target = positionals[0];
  if (!target) {
    throw new Error("Provide an accountId or Base32 secret: node src/cli.mjs totp <accountId|secret>");
  }
  const source = flags["totp-source"] === "2fa-live" ? "2fa-live" : "local";
  let secret = target;
  let label = "raw-secret";

  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_ACCOUNTS_FILE;
  try {
    const accounts = loadAccountsFile(accountsFile);
    const match = accounts.find(
      (a) => a.accountId === target.toLowerCase() || a.email.toLowerCase() === target.toLowerCase(),
    );
    if (match) {
      secret = match.totpSecret;
      label = match.accountId;
    }
  } catch {
    // Treat positional as raw Base32 secret
  }

  const res = await getFreshTotp(secret, { source, minRemainingSec: 1 });
  console.log(JSON.stringify({ account: label, code: res.code, remainingSeconds: res.remainingSeconds, source: res.source }));
}

async function cmdInspect(flags) {
  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_ACCOUNTS_FILE;
  const allAccounts = loadAccountsFile(accountsFile);
  const needle = typeof flags.account === "string" ? flags.account.toLowerCase() : allAccounts[0]?.accountId;
  const acc = allAccounts.find((a) => a.accountId === needle || a.email.toLowerCase() === needle) || allAccounts[0];
  const gpm = new GpmMcpClient({ url: flags["gpm-url"], token: flags["gpm-token"] });
  const profiles = await gpm.listProfiles(acc.profileName);
  const profile = profiles.find((p) => p.name === acc.profileName);
  if (!profile) throw new Error(`Profile '${acc.profileName}' not found.`);
  const started = await gpm.startProfile(profile.id, { windowSize: "1100,820", windowPos: "40,40" });
  const info = await inspectMuseViaCdp({
    websocketDebuggingUrl: started.websocketDebuggingUrl,
    accountId: acc.accountId,
    diagnosticsDir: DEFAULT_DIAG_DIR,
  });
  console.log(JSON.stringify(info, null, 2));
}

async function cmdPush(flags) {
  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_ACCOUNTS_FILE;
  const outputDir = flags["output-dir"] ? path.resolve(flags["output-dir"]) : DEFAULT_OUTPUT_DIR;
  const detiUrl = typeof flags["deti-url"] === "string" ? flags["deti-url"] : undefined;
  const detiToken = typeof flags["deti-token"] === "string" ? flags["deti-token"] : undefined;
  const delayMs = Math.max(0, Number(flags["delay-ms"] ?? 0));

  const bridge = await discoverDetiBridge({ detiUrl, detiToken });
  if (!bridge) {
    const expected = resolveDetiBase(detiUrl) || DEFAULT_DETI_BASE;
    throw new Error(`Deti Admin Bridge is not reachable at ${expected}. Start Deti first or pass --deti-url.`);
  }

  console.log(`[bridge] Connected to Deti Admin at ${bridge.base} (${bridge.apiVersion || "v1"}, key ${bridge.fingerprint}).`);

  let targets = [];
  if (fs.existsSync(accountsFile)) {
    const allAccounts = loadAccountsFile(accountsFile);
    try {
      targets = selectAccounts(allAccounts, flags, accountsFile).map((acc) => ({
        accountId: acc.accountId,
        label: acc.email,
      }));
    } catch (err) {
      if (typeof flags.account === "string") {
        targets = [{ accountId: flags.account.toLowerCase(), label: flags.account.toLowerCase() }];
      } else {
        throw err;
      }
    }
  } else if (typeof flags.account === "string") {
    targets = [{ accountId: flags.account.toLowerCase(), label: flags.account.toLowerCase() }];
  } else if (typeof flags.accounts === "string") {
    targets = flags.accounts
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((id) => ({ accountId: id, label: id }));
  } else if (flags.all && fs.existsSync(outputDir)) {
    targets = fs
      .readdirSync(outputDir)
      .filter((f) => f.endsWith(".cookies.json"))
      .map((f) => f.replace(/\.cookies\.json$/i, ""))
      .map((id) => ({ accountId: id, label: id }));
  } else {
    throw new Error(`No accounts file (${accountsFile}) and no --account / --accounts specified.`);
  }

  const defaultConcurrency = delayMs > 0 ? 1 : Math.min(20, targets.length || 1);
  const concurrency = Math.max(1, Math.min(20, Number(flags.concurrency || defaultConcurrency)));
  console.log(`[push] Sending ${targets.length} account(s) in parallel (concurrency=${concurrency}).`);

  const results = await runWithConcurrency(targets, concurrency, async (target, idx) => {
    try {
      const backup = loadMuseCookiesBackup(target.accountId, outputDir);
      const res = await sealAndPostMuseSession({
        base: bridge.base,
        key: bridge.key,
        fingerprint: bridge.fingerprint,
        sessionPath: bridge.sessionPath,
        authHeader: bridge.authHeader,
        detiToken,
        cookies: backup.cookies,
        profile: target.label || target.accountId,
        // --deti-account <id>: put this one backup into an existing Deti account of another id (e.g. "default")
        accountId: typeof flags["deti-account"] === "string" && targets.length === 1 ? flags["deti-account"].toLowerCase() : target.accountId,
        label: target.label,
      });
      console.log(
        `[${target.accountId}] Push ${res.transferred ? "OK" : "FAILED"} (${res.transferred ? `${res.cookieCount} cookies → Deti account ${res.detiAccountId ?? "?"}` : res.reason})`,
      );
      if (concurrency === 1 && idx < targets.length - 1 && delayMs > 0) {
        await sleep(delayMs);
      }
      return { accountId: target.accountId, backupFile: backup.filePath, ...res };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`[${target.accountId}] Push ERROR: ${msg}`);
      return { accountId: target.accountId, transferred: false, reason: msg };
    }
  });

  console.log("\n=== Push Summary ===");
  console.log(JSON.stringify(results, null, 2));
}

async function transferMuseSession(loginRes, acc, { bridge, detiUrl, detiToken, transferMode }) {
  if (transferMode === "extension") {
    return transferViaLoadedDetiBridgeExtension(loginRes.context, { detiUrl });
  }

  const apiRes = await transferViaDetiBridgeApi(loginRes.context, {
    accountId: acc.accountId,
    label: acc.email,
    detiUrl,
    detiToken,
    bridge,
    page: loginRes.page,
  });

  if (apiRes.transferred || transferMode === "api" || apiRes.status !== undefined) {
    return apiRes;
  }

  // Fallback to loaded extension popup only when local API connection failed in 'auto' mode
  const extRes = await transferViaLoadedDetiBridgeExtension(loginRes.context, { detiUrl });
  return extRes.transferred ? extRes : apiRes;
}

async function cmdLogin(flags) {
  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_ACCOUNTS_FILE;
  const groupName = typeof flags.group === "string" ? flags.group : "Muse AI";
  const globalProxy = typeof flags.proxy === "string" ? flags.proxy : undefined;
  const browserVersion = typeof flags["browser-version"] === "string" ? flags["browser-version"] : undefined;
  const totpSource = flags["totp-source"] === "2fa-live" ? "2fa-live" : "local";
  const humanTimeoutSec = Number(flags["human-timeout"] || 180);
  const keepOpen = Boolean(flags["keep-open"]);
  const columns = Number(flags.columns || 2);
  const windowWidth = Number(flags["window-width"] || 920);
  const windowHeight = Number(flags["window-height"] || 720);
  const windowScale = flags["window-scale"] !== undefined ? Number(flags["window-scale"]) : undefined;
  const stepDelayMs = Math.max(0, Number(flags["step-delay"] ?? 1500));
  const staggerMs = Math.max(0, Number(flags["stagger-ms"] ?? 2000));
  const detiUrl = typeof flags["deti-url"] === "string" ? flags["deti-url"] : undefined;
  const detiToken = typeof flags["deti-token"] === "string" ? flags["deti-token"] : undefined;
  const transferMode = ["api", "extension", "auto"].includes(flags["transfer-mode"])
    ? flags["transfer-mode"]
    : "auto";
  const cdpMapPath = typeof flags["cdp-map"] === "string" ? path.resolve(flags["cdp-map"]) : null;
  const cdpMap = cdpMapPath ? JSON.parse(fs.readFileSync(cdpMapPath, "utf8")) : null;

  const allAccounts = loadAccountsFile(accountsFile);
  const selected = selectAccounts(allAccounts, flags, accountsFile);

  const defaultConcurrency = selected.length > 1 ? Math.min(3, selected.length) : 1;
  const concurrency = Math.max(1, Math.min(10, Number(flags.concurrency || defaultConcurrency)));

  const bridge = await discoverDetiBridge({ detiUrl, detiToken });
  if (!bridge) {
    const expected = resolveDetiBase(detiUrl) || DEFAULT_DETI_BASE;
    console.warn(
      `[warn] No running Deti Admin Bridge detected at ${expected}. Cookies will still be backed up to output/<accountId>.cookies.json (use 'npm run push' once Deti is running).`,
    );
  } else {
    console.log(`[bridge] Detected Deti Admin Bridge at ${bridge.base} (key ${bridge.fingerprint}).`);
  }

  const gpm = cdpMap ? null : new GpmMcpClient({ url: flags["gpm-url"], token: flags["gpm-token"] });
  const group = gpm ? await gpm.ensureGroup(groupName) : null;
  const startMutex = createMutex();
  const bridgeMutex = createMutex();

  if (selected.length > 1) {
    console.log(
      `[pool] Running ${selected.length} accounts with concurrency=${concurrency} (tile grid: ${columns} cols, ${windowWidth}x${windowHeight}).`,
    );
  }

  const results = await runWithConcurrency(selected, concurrency, async (acc, _idx, slotIndex) => {
    const prefix = selected.length > 1 ? `[${acc.accountId}]` : "";
    const log = (msg) => console.log(prefix ? `${prefix} ${msg.trimStart()}` : msg);

    log(`=== Processing ${acc.accountId} (${acc.email}) [slot #${slotIndex + 1}] ===`);

    let profile;
    let browser;
    try {
      let websocketDebuggingUrl = cdpMap ? cdpMap[acc.accountId] || cdpMap[acc.profileName] || cdpMap[acc.email] : null;
      if (cdpMap) {
        if (!websocketDebuggingUrl) {
          throw new Error(`No CDP websocket URL found in --cdp-map for '${acc.accountId}'.`);
        }
        profile = { id: null, name: acc.profileName };
      } else {
        const ensured = await startMutex(async () =>
          gpm.ensureProfile({
            name: acc.profileName,
            groupId: group.id,
            browserVersion,
            rawProxy: acc.proxy || globalProxy,
            note: `Muse AI account: ${acc.email}`,
          }),
        );
        profile = ensured.profile;

        const additionArgs = `--load-extension=${DETI_BRIDGE_EXT_DIR}`;
        const tile =
          selected.length > 1
            ? computeTileGeometry(slotIndex, { columns, width: windowWidth, height: windowHeight })
            : { windowSize: "1100,820", windowPos: "40,40" };

        const started = await startMutex(async () => {
          try {
            const res = await gpm.startProfile(profile.id, {
              windowSize: tile.windowSize,
              windowPos: tile.windowPos,
              ...(selected.length > 1 && Number.isFinite(windowScale) ? { windowScale } : {}),
              additionArgs,
            });
            if (selected.length > 1 && staggerMs > 0) {
              const jitter = Math.round(staggerMs * (0.8 + Math.random() * 0.4));
              await sleep(jitter);
            }
            return res;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/BrowserNotFound/i.test(msg)) {
              throw new Error(
                `GPMLogin returned BrowserNotFound for profile '${profile.name}' (core ${profile.browser?.version || "default"}). Open GPMLogin Global and download the Chromium browser core first, then re-run.`,
              );
            }
            throw err;
          }
        });
        websocketDebuggingUrl = started.websocketDebuggingUrl;
      }

      const loginRes = await loginMuseViaCdp({
        websocketDebuggingUrl,
        account: acc,
        totpSource,
        humanTimeoutSec,
        stepDelayMs,
        diagnosticsDir: DEFAULT_DIAG_DIR,
        log,
      });
      browser = loginRes.browser;

      if (loginRes.status !== "authenticated") {
        log(`[warn] Finished with status=${loginRes.status} (${loginRes.currentUrl})`);
        return {
          ...maskAccount(acc),
          profileId: profile.id,
          status: loginRes.status,
          currentUrl: loginRes.currentUrl,
        };
      }

      const backup = await exportMuseCookiesBackup(loginRes.context, acc.accountId, DEFAULT_OUTPUT_DIR);
      const runTransfer = () => transferMuseSession(loginRes, acc, { bridge, detiUrl, detiToken, transferMode });
      const bridgeRes =
        bridge || transferMode === "extension"
          ? transferMode === "extension"
            ? await bridgeMutex(runTransfer)
            : await runTransfer()
          : { transferred: false, reason: "Deti Admin Bridge not running" };

      log(
        `[done] Backed up ${backup.cookieCount} cookies -> ${backup.filePath} | Deti Bridge transfer: ${bridgeRes.transferred ? "OK" : bridgeRes.reason}`,
      );

      return {
        ...maskAccount(acc),
        profileId: profile.id,
        status: "authenticated",
        cookieCount: backup.cookieCount,
        backupFile: backup.filePath,
        bridgeTransfer: bridgeRes,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`[error] ${msg}`);
      return {
        ...maskAccount(acc),
        profileId: profile?.id || null,
        status: "error",
        error: msg,
      };
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
      if (!keepOpen && gpm && profile?.id) {
        await gpm.stopProfile(profile.id).catch(() => {});
      }
    }
  });

  console.log("\n=== Summary ===");
  console.log(JSON.stringify(results, null, 2));
}

async function cmdFlowAttach(flags) {
  const accountsFile = flags.file ? path.resolve(flags.file) : DEFAULT_GOOGLE_ACCOUNTS_FILE;
  const groupName = typeof flags.group === "string" ? flags.group : "Google Flow";
  const globalProxy = typeof flags.proxy === "string" ? flags.proxy : undefined;
  const browserVersion = typeof flags["browser-version"] === "string" ? flags["browser-version"] : undefined;
  const totpSource = flags["totp-source"] === "2fa-live" ? "2fa-live" : "local";
  const humanTimeoutSec = Number(flags["human-timeout"] || 180);
  const columns = Number(flags.columns || 3);
  const windowWidth = Number(flags["window-width"] || 640);
  const windowHeight = Number(flags["window-height"] || 560);
  const detiUrl = typeof flags["deti-url"] === "string" ? flags["deti-url"] : undefined;

  const bridge = await discoverDetiBridge({ detiUrl });
  if (!bridge) {
    const expected = resolveDetiBase(detiUrl) || DEFAULT_DETI_BASE;
    throw new Error(`Deti is not reachable at ${expected}. Start Deti first or pass --deti-url.`);
  }
  console.log(`[deti] ${bridge.base}`);

  const selected = selectAccounts(loadAccountsFile(accountsFile), flags, accountsFile);
  const concurrency = Math.max(1, Math.min(10, Number(flags.concurrency || Math.min(3, selected.length))));
  const gpm = new GpmMcpClient({ url: flags["gpm-url"], token: flags["gpm-token"] });
  const group = await gpm.ensureGroup(groupName);
  const startMutex = createMutex();
  const detiMutex = createMutex();

  const results = await runWithConcurrency(selected, concurrency, async (acc, _idx, slotIndex) => {
    const log = (msg) => console.log(`[${acc.accountId}] ${msg.trimStart()}`);
    try {
      const profileName = `flow-${acc.accountId}`;
      const { profile } = await startMutex(() =>
        gpm.ensureProfile({ name: profileName, groupId: group.id, browserVersion, rawProxy: acc.proxy || globalProxy, note: `Google Flow account: ${acc.email}` }),
      );
      const tile = computeTileGeometry(slotIndex, { columns, width: windowWidth, height: windowHeight });
      const started = await startMutex(() => gpm.startProfile(profile.id, { windowSize: tile.windowSize, windowPos: tile.windowPos }));
      const cdpUrl = cdpHttpUrl(started);
      const signed = await signInGoogleViaCdp({ websocketDebuggingUrl: started.websocketDebuggingUrl || cdpUrl, account: acc, totpSource, humanTimeoutSec, log });
      if (signed.status !== "authenticated") {
        log(`[warn] Google not signed in: ${signed.status}${signed.reason ? ` (${signed.reason})` : ""}`);
        return { ...maskAccount(acc), profile: profileName, attached: false, reason: signed.reason || signed.status };
      }
      // one hand-over at a time: Deti checks each account in Flow before answering
      const r = await detiMutex(() => attachToDeti({ base: bridge.base, cdpUrl, accountId: acc.accountId, label: acc.email }));
      log(r.ok ? `Deti runs Google Flow account '${r.accountId}' in this profile (keep it open).` : `[warn] Deti refused: ${r.reason}${r.error ? ` — ${r.error}` : ""}`);
      return { ...maskAccount(acc), profile: profileName, attached: r.ok, ...(r.ok ? { detiAccountId: r.accountId } : { reason: r.reason }) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`[error] ${msg}`);
      return { ...maskAccount(acc), attached: false, reason: msg };
    }
  });

  console.log("");
  console.log("=== Flow attach summary ===");
  console.log(JSON.stringify(results, null, 2));
  console.log(`${results.filter((r) => r.attached).length}/${results.length} attached. Keep the GPM profiles open while Deti uses them.`);
}

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || flags.help || flags.h) {
    printHelp();
    return;
  }
  if (command === "status") {
    await cmdStatus(flags);
    return;
  }
  if (command === "sync-profiles") {
    await cmdSyncProfiles(flags);
    return;
  }
  if (command === "totp") {
    await cmdTotp(positionals, flags);
    return;
  }
  if (command === "inspect") {
    await cmdInspect(flags);
    return;
  }
  if (command === "push") {
    await cmdPush(flags);
    return;
  }
  if (command === "login") {
    await cmdLogin(flags);
    return;
  }
  if (command === "flow-attach") {
    await cmdFlowAttach(flags);
    // the CDP connections are dropped by ending the process: the GPM browsers stay open for Deti
    process.exit(0);
  }
  throw new Error(`Unknown command '${command}'. Run with 'help' for usage.`);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
