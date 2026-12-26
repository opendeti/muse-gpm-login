import fs from "node:fs";
import path from "node:path";
import {
  cookiesForSite,
  DEFAULT_DETI_BASE,
  findLocalDeti,
  normalizeDetiBase,
  parseDetiKey,
  sealSession,
  SESSION_KEY_PATH,
  SESSION_PATH,
  SITES,
} from "./bridge-modules.mjs";

export const MUSE_SITE = SITES.find((site) => site.id === "muse-ai") || {
  id: "muse-ai",
  title: "Muse AI",
  home: "meta.ai",
  domains: ["muse.ai", "meta.ai", "meta.com", "facebook.com"],
  tabHosts: ["muse.ai", "agent.meta.ai", "meta.ai"],
};

export const MUSE_COOKIE_DOMAINS = MUSE_SITE.domains;
export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
export const DEFAULT_LOOKUP_TIMEOUT_MS = 1_500;
export const DETI_V2_SESSION_KEY_PATH = "/api/media-providers/session-key";
export const DETI_V2_MUSE_SESSION_PATH = "/api/media-providers/muse-ai/session";
const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostMatchesDomain(hostname, domain) {
  const h = String(hostname || "").replace(/^\./, "").toLowerCase();
  const d = String(domain || "").replace(/^\./, "").toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Resolve explicit Deti Admin URL from CLI flag or environment (`DETI_URL`, `DETI_WEB_PORT`).
 * Returns normalized `http://127.0.0.1:<port>` or `null` if none configured.
 * Throws if an explicit value is malformed or non-local.
 *
 * @param {string} [detiUrl]
 */
export function resolveDetiBase(detiUrl) {
  const rawUrl = typeof detiUrl === "string" && detiUrl.trim() ? detiUrl.trim() : process.env.DETI_URL?.trim();
  if (rawUrl) {
    const normalized = normalizeDetiBase(rawUrl);
    if (!normalized) {
      throw new Error(`Invalid Deti Admin address '${rawUrl}'. Expected http://127.0.0.1:<port> or localhost:<port>.`);
    }
    return normalized;
  }

  const rawPort = process.env.DETI_WEB_PORT?.trim();
  if (rawPort) {
    const normalized = normalizeDetiBase(`http://127.0.0.1:${rawPort}`);
    if (!normalized) {
      throw new Error(`Invalid DETI_WEB_PORT '${rawPort}'. Expected a port number between 1 and 65535.`);
    }
    return normalized;
  }

  return null;
}

/**
 * Convert Playwright cookies (`expires`, `sameSite: "Lax"|"Strict"|"None"`) into the Chrome cookie
 * shape consumed by `deti-bridge-extension/session-seal.js`.
 *
 * @param {Array<Record<string, any>>} cookies
 */
export function playwrightCookiesToChrome(cookies) {
  const sameSiteMap = {
    none: "no_restriction",
    no_restriction: "no_restriction",
    lax: "lax",
    strict: "strict",
    unspecified: "unspecified",
  };

  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && typeof c.name === "string" && typeof c.value === "string" && typeof c.domain === "string" && c.name)
    .map((c) => {
      const normalizedSameSite =
        typeof c.sameSite === "string" ? sameSiteMap[c.sameSite.trim().toLowerCase()] : undefined;
      const expirationDate =
        typeof c.expirationDate === "number" && c.expirationDate > 0
          ? c.expirationDate
          : typeof c.expires === "number" && c.expires > 0
            ? c.expires
            : undefined;
      const hostOnly = typeof c.hostOnly === "boolean" ? c.hostOnly : !c.domain.startsWith(".");

      return {
        name: c.name,
        value: c.value,
        domain: c.domain,
        ...(typeof c.path === "string" ? { path: c.path } : {}),
        hostOnly,
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(normalizedSameSite ? { sameSite: normalizedSameSite } : {}),
        ...(expirationDate !== undefined ? { expirationDate } : {}),
      };
    });
}

async function fetchJsonWithTimeout(url, fetchImpl = fetch, timeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS, headers = undefined) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, cache: "no-store", ...(headers ? { headers } : {}) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function resolveDetiAuthHeader(detiToken) {
  const raw = typeof detiToken === "string" && detiToken.trim() ? detiToken.trim() : process.env.DETI_TOKEN?.trim();
  if (!raw) return undefined;
  return raw.startsWith("Bearer ") ? raw : `Bearer ${raw}`;
}

async function probeDetiBridgeAtBase(base, { fetchImpl, timeoutMs, authHeader }) {
  const headers = authHeader ? { Authorization: authHeader } : undefined;
  // Try Deti v1 bridge endpoint first, then fall back to Deti v2 Core media-providers endpoint.
  const candidates = [
    { keyPath: SESSION_KEY_PATH, sessionPath: SESSION_PATH, apiVersion: "v1" },
    { keyPath: DETI_V2_SESSION_KEY_PATH, sessionPath: DETI_V2_MUSE_SESSION_PATH, apiVersion: "v2" },
  ];
  for (const candidate of candidates) {
    try {
      const answer = await fetchJsonWithTimeout(`${base}${candidate.keyPath}`, fetchImpl, timeoutMs, headers);
      const parsed = await parseDetiKey(answer?.key);
      return {
        base,
        key: parsed.key,
        fingerprint: parsed.fingerprint,
        ttlMs: answer?.ttlMs,
        changed: false,
        apiVersion: candidate.apiVersion,
        sessionPath: candidate.sessionPath,
        ...(authHeader ? { authHeader } : {}),
      };
    } catch {
      // Try next endpoint candidate
    }
  }
  return null;
}

/**
 * Discover Deti Admin's local bridge endpoint (`/api/bridge/session-key` or Deti v2
 * `/api/media-providers/session-key`) and public sealing key.
 * When `detiUrl` (or `DETI_URL` / `DETI_WEB_PORT`) is set, probes only that address; otherwise
 * probes `DEFAULT_DETI_BASE` (`http://127.0.0.1:7979`) and Deti v2 default (`http://127.0.0.1:3840`).
 *
 * @param {{ detiUrl?: string, detiToken?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 */
export async function discoverDetiBridge(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs || DEFAULT_LOOKUP_TIMEOUT_MS;
  const explicitBase = resolveDetiBase(opts.detiUrl);
  const authHeader = resolveDetiAuthHeader(opts.detiToken);

  if (explicitBase) {
    return probeDetiBridgeAtBase(explicitBase, { fetchImpl, timeoutMs, authHeader });
  }

  const found = await findLocalDeti({
    saved: null,
    fetchJson: (url) => fetchJsonWithTimeout(url, fetchImpl, timeoutMs, authHeader ? { Authorization: authHeader } : undefined),
  });
  if (found) {
    return { ...found, apiVersion: "v1", sessionPath: SESSION_PATH, ...(authHeader ? { authHeader } : {}) };
  }

  return probeDetiBridgeAtBase("http://127.0.0.1:3840", { fetchImpl, timeoutMs, authHeader });
}

/**
 * Backward-compatible alias for callers expecting `discoverMuseBridge`.
 * @deprecated Use `discoverDetiBridge`.
 */
export const discoverMuseBridge = discoverDetiBridge;

/**
 * Seal Muse AI cookies with Deti's public X25519 key and POST them to `POST /api/bridge/session`.
 * Never logs raw cookies or sealed session text.
 *
 * @param {{
 *   base: string,
 *   key: string,
 *   fingerprint?: string,
 *   cookies: Array<Record<string, any>>,
 *   browser?: string,
 *   profile?: string,
 *   accountId?: string,
 *   label?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxRateLimitRetries?: number,
 * }} opts
 */
export async function sealAndPostMuseSession(opts) {
  const {
    base,
    key,
    fingerprint,
    cookies,
    browser = DEFAULT_BROWSER_UA,
    profile,
    accountId,
    label,
    sessionPath = SESSION_PATH,
    authHeader,
    detiToken,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    maxRateLimitRetries = 2,
  } = opts;
  const resolvedAuthHeader = authHeader || resolveDetiAuthHeader(detiToken);

  const filtered = cookiesForSite(MUSE_SITE, playwrightCookiesToChrome(cookies));
  if (filtered.length === 0) {
    return {
      transferred: false,
      base,
      reason: "No active Muse AI / Meta cookies found to seal.",
    };
  }

  const sealed = await sealSession({
    detiKey: key,
    site: MUSE_SITE.id,
    cookies: filtered,
    browser,
    profile,
  });

  let attempt = 0;
  while (true) {
    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${base}${sessionPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(resolvedAuthHeader ? { Authorization: resolvedAuthHeader } : {}),
        },
        // name the Deti account: without it Deti puts every session into its default account (each push replaces the last)
        body: JSON.stringify({
          session: sealed.text,
          ...(accountId ? { accountId } : {}),
          ...(label ? { label: String(label).slice(0, 100) } : {}),
        }),
        signal: controller.signal,
        cache: "no-store",
      });
      const answer = await response.json().catch(() => ({}));

      if (response.status === 429 && attempt <= maxRateLimitRetries) {
        const retryAfterSec = Number(response.headers?.get?.("retry-after"));
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 2500 * attempt;
        await sleep(Math.min(waitMs, 15_000));
        continue;
      }

      if (response.ok && answer?.ok === true) {
        const detiAccountId =
          typeof answer.accountId === "string"
            ? answer.accountId
            : typeof answer?.login?.accountId === "string"
              ? answer.login.accountId
              : undefined;
        return {
          transferred: true,
          mode: "api",
          base,
          fingerprint: fingerprint || undefined,
          detiAccountId,
          cookieCount: sealed.cookieCount,
          expiresAt: sealed.expiresAt,
        };
      }

      const reason =
        (typeof answer?.error === "string" && answer.error) ||
        (typeof answer?.reason === "string" && answer.reason) ||
        `HTTP ${response.status}`;
      return {
        transferred: false,
        mode: "api",
        base,
        status: response.status,
        reason,
      };
    } catch (err) {
      return {
        transferred: false,
        mode: "api",
        base,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Extract Muse/Meta cookies directly from Playwright BrowserContext, seal them for Deti Admin,
 * and submit to `POST /api/bridge/session`.
 *
 * @param {import("playwright-core").BrowserContext} context
 * @param {{
 *   accountId?: string,
 *   label?: string,
 *   detiUrl?: string,
 *   bridge?: { base: string, key: string, fingerprint?: string } | null,
 *   page?: import("playwright-core").Page,
 *   fetchImpl?: typeof fetch,
 * }} [opts]
 */
export async function transferViaDetiBridgeApi(context, opts = {}) {
  const bridge =
    opts.bridge ||
    (await discoverDetiBridge({ detiUrl: opts.detiUrl, detiToken: opts.detiToken, fetchImpl: opts.fetchImpl }));
  if (!bridge) {
    const target = resolveDetiBase(opts.detiUrl) || DEFAULT_DETI_BASE;
    return {
      transferred: false,
      mode: "api",
      reason: `Deti Admin Bridge not reachable at ${target}${SESSION_KEY_PATH}`,
    };
  }

  const allCookies = await context.cookies();
  let browserUa = DEFAULT_BROWSER_UA;
  if (opts.page) {
    browserUa = await opts.page.evaluate(() => navigator.userAgent).catch(() => DEFAULT_BROWSER_UA);
  }

  return sealAndPostMuseSession({
    base: bridge.base,
    key: bridge.key,
    fingerprint: bridge.fingerprint,
    sessionPath: bridge.sessionPath,
    authHeader: bridge.authHeader,
    detiToken: opts.detiToken,
    cookies: allCookies,
    browser: browserUa,
    profile: opts.label || opts.accountId || "Chrome",
    accountId: opts.accountId,
    label: opts.label,
    fetchImpl: opts.fetchImpl,
  });
}

/**
 * Extract Muse/Meta cookies from Playwright BrowserContext and save a backup JSON file (gitignored).
 * @param {import("playwright-core").BrowserContext} context
 * @param {string} accountId
 * @param {string} outputDir
 */
export async function exportMuseCookiesBackup(context, accountId, outputDir) {
  const allCookies = await context.cookies();
  const filtered = allCookies.filter((cookie) =>
    MUSE_COOKIE_DOMAINS.some((domain) => hostMatchesDomain(cookie.domain, domain)),
  );

  fs.mkdirSync(outputDir, { recursive: true });
  const filePath = path.join(outputDir, `${accountId}.cookies.json`);
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        accountId,
        exportedAt: new Date().toISOString(),
        domains: MUSE_COOKIE_DOMAINS,
        cookieCount: filtered.length,
        cookies: filtered,
      },
      null,
      2,
    ),
    "utf8",
  );

  return { filePath, cookieCount: filtered.length };
}

/**
 * Load a previously saved `output/<accountId>.cookies.json` backup file.
 * @param {string} accountId
 * @param {string} outputDir
 */
export function loadMuseCookiesBackup(accountId, outputDir) {
  const filePath = path.join(outputDir, `${accountId}.cookies.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Cookie backup not found: ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || !Array.isArray(parsed.cookies)) {
    throw new Error(`Invalid cookie backup format in ${filePath}`);
  }
  return {
    accountId: parsed.accountId || accountId,
    filePath,
    exportedAt: parsed.exportedAt || null,
    cookieCount: parsed.cookies.length,
    cookies: parsed.cookies,
  };
}

/**
 * Locate the real "Deti Bridge" extension ID loaded inside this Chromium session.
 * Does NOT blindly pick the first chrome-extension:// target because GPMLogin may load its own helper extensions.
 *
 * @param {import("playwright-core").BrowserContext} context
 * @returns {Promise<{ extensionId: string, loadedExtensions: Array<{ id: string, name: string }> }>}
 */
export async function findDetiBridgeExtension(context) {
  const loadedExtensions = [];
  const extPage = await context.newPage();
  try {
    await extPage.goto("chrome://extensions/", { waitUntil: "domcontentloaded", timeout: 10_000 });
    await extPage.waitForTimeout(600);
    const items = await extPage.evaluate(async () => {
      if (typeof chrome !== "undefined" && chrome.developerPrivate && typeof chrome.developerPrivate.getExtensionsInfo === "function") {
        try {
          const list = await new Promise((resolve) => chrome.developerPrivate.getExtensionsInfo({}, resolve));
          if (Array.isArray(list)) {
            return list.map((ext) => ({ id: String(ext.id || ""), name: String(ext.name || "") }));
          }
        } catch {
          // Fall through to shadow DOM inspection
        }
      }
      const out = [];
      const walk = (root) => {
        if (!root) return;
        for (const el of root.querySelectorAll("extensions-item")) {
          const name = el.shadowRoot?.querySelector("#name")?.textContent?.trim() || "";
          const id = el.getAttribute("id") || "";
          if (id) out.push({ id, name });
        }
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return out;
    });

    if (Array.isArray(items)) {
      loadedExtensions.push(...items);
    }
  } catch {
    // Ignore if chrome://extensions cannot be inspected
  } finally {
    await extPage.close().catch(() => {});
  }

  const matched = loadedExtensions.find((ext) => /deti\s*bridge/i.test(ext.name));
  return {
    extensionId: matched?.id || "",
    loadedExtensions,
  };
}

/**
 * Transfer cookies from the live GPMLogin browser into Deti Admin through the real loaded
 * `deti-bridge-extension` v1.3+ popup page (no origin spoofing).
 *
 * @param {import("playwright-core").BrowserContext} context
 * @param {{ detiUrl?: string, timeoutMs?: number }} [opts]
 */
export async function transferViaLoadedDetiBridgeExtension(context, opts = {}) {
  const { detiUrl, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS + 5_000 } = opts;
  const { extensionId, loadedExtensions } = await findDetiBridgeExtension(context);

  if (!extensionId) {
    const names = loadedExtensions.map((e) => e.name || e.id).join(", ") || "none";
    return {
      transferred: false,
      mode: "extension",
      loadedExtensions,
      reason: `Deti Bridge extension was not found in this GPMLogin Chromium session (loaded: ${names}). Load deti-bridge-extension via GPMLogin Extensions or restart the profile with --load-extension.`,
    };
  }

  const waitForExtensionReady = async (popup) => {
    await popup.waitForSelector("#localSites .site-row", { timeout: 10_000 });
    await popup
      .waitForFunction(
        () => {
          const lead = document.querySelector("#localLead")?.textContent || "";
          const refreshBtn = document.querySelector("#refresh");
          return !/Looking for Deti|Đang tìm Deti/i.test(lead) && !refreshBtn?.disabled;
        },
        { timeout: 10_000 },
      )
      .catch(() => {});
  };

  const popup = await context.newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded", timeout: 15_000 });
    await waitForExtensionReady(popup);

    // If Deti runs on a custom local port, enter it into #addressForm when shown
    const explicitBase = resolveDetiBase(detiUrl);
    const addressFormVisible = await popup.locator("#addressForm").isVisible().catch(() => false);
    if (explicitBase && addressFormVisible) {
      await popup.fill("#detiAddress", explicitBase);
      await popup.click('#addressForm button[type="submit"]');
      await popup.waitForTimeout(300);
      await waitForExtensionReady(popup);
    }

    // Accept local Deti's public key if Deti restarted/reset since last use
    const trustVisible = await popup.locator("#localTrustRow").isVisible().catch(() => false);
    if (trustVisible) {
      await popup.click("#localTrust");
      await popup.waitForTimeout(300);
    }

    const museRow = popup.locator("#localSites .site-row", { hasText: /Muse AI/i }).first();
    await museRow.waitFor({ state: "visible", timeout: 5_000 });
    const connectBtn = museRow.locator("button");
    await connectBtn.waitFor({ state: "visible", timeout: 5_000 });

    if (await connectBtn.isDisabled()) {
      const leadText = (await popup.locator("#localLead").textContent().catch(() => ""))?.trim();
      const rowMeta = (await museRow.locator(".plugin-port").textContent().catch(() => ""))?.trim();
      return {
        transferred: false,
        mode: "extension",
        extensionId,
        reason: [leadText, rowMeta].filter(Boolean).join(" | ") || "Connect button is disabled in Deti Bridge popup.",
      };
    }

    await connectBtn.click();
    await popup.waitForFunction(
      () => {
        const el = document.querySelector("#status");
        return Boolean(el && (el.classList.contains("ready") || el.classList.contains("error")));
      },
      { timeout: timeoutMs },
    );

    const statusText = ((await popup.locator("#status").textContent()) || "").trim();
    const isReady = await popup.locator("#status").evaluate((el) => el.classList.contains("ready"));
    return {
      transferred: isReady,
      mode: "extension",
      statusText,
      extensionId,
      ...(isReady ? {} : { reason: statusText || "Deti Bridge returned an error status." }),
    };
  } catch (err) {
    return {
      transferred: false,
      mode: "extension",
      extensionId,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await popup.close().catch(() => {});
  }
}
