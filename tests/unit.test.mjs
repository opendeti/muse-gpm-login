import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { KEY_PREFIX, SESSION_PREFIX } from "../src/bridge-modules.mjs";
import { decodeBase32, generateLocalTotp } from "../src/totp.mjs";
import { deriveAccountId, parseAccountsText, maskAccount } from "../src/accounts.mjs";
import { GpmMcpClient, parseMcpHttpBody } from "../src/gpm-client.mjs";
import {
  discoverDetiBridge,
  loadMuseCookiesBackup,
  playwrightCookiesToChrome,
  resolveDetiBase,
  sealAndPostMuseSession,
} from "../src/muse-bridge.mjs";
import { computeTileGeometry, parseArgs, runWithConcurrency } from "../src/cli.mjs";

function makeDetiKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("x25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return {
    text: KEY_PREFIX + raw.toString("base64url"),
    raw,
    privateKey,
    fingerprint: crypto.createHash("sha256").update(raw).digest().subarray(0, 8).toString("base64url"),
  };
}

function openSealedSession(pair, text) {
  const site = text.slice(SESSION_PREFIX.length).split(".", 1)[0];
  const prefix = `${SESSION_PREFIX}${site}.`;
  const bin = Buffer.from(text.slice(prefix.length), "base64url");
  const keyId = bin.subarray(0, 8);
  const ephPub = bin.subarray(8, 40);
  const nonce = bin.subarray(40, 52);
  const tag = bin.subarray(bin.length - 16);
  const ct = bin.subarray(52, bin.length - 16);
  assert.deepEqual(keyId, crypto.createHash("sha256").update(pair.raw).digest().subarray(0, 8));
  const peer = crypto.createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: ephPub.toString("base64url") },
    format: "jwk",
  });
  const shared = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: peer });
  const key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([ephPub, pair.raw]), "deti-session-v1", 32));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.concat([Buffer.from(prefix), keyId, ephPub]));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  return { site, json: JSON.parse(zlib.inflateRawSync(plain).toString("utf8")) };
}

test("RFC 6238 TOTP SHA-1 standard test vector", () => {
  // RFC 6238 Appendix B: secret = "12345678901234567890" (Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ)
  // T = 59s -> 94287082 (8 digits) -> last 6 digits = 287082
  const res = generateLocalTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", { nowMs: 59_000 });
  assert.equal(res.code, "287082");
  assert.equal(res.remainingSeconds, 1);
  assert.equal(res.source, "local");

  const buf = decodeBase32("JBSW Y3DP EHPK 3PXP");
  assert.equal(buf.length, 10);
});

test("parseAccountsText parses mail|pass|2fa| lines, non-proxy tags, and masks sensitive values", () => {
  const parsed = parseAccountsText(`
    # comment line
    alice.smith@gmail.com|SecretPass!1|JBSWY3DPEHPK3PXP|
    bob_99@gmail.com|Pass#2|NB2W45DFOIZA2345|1.2.3.4:8080:usr:pwd|custom_bob
    carol@gmail.com|Pass#3|KRSXG5CTMVRXEZLU|TAG001
  `);

  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].accountId, "alice-smith");
  assert.equal(parsed[0].profileName, "muse-alice-smith");
  assert.equal(parsed[0].totpSecret, "JBSWY3DPEHPK3PXP");

  assert.equal(parsed[1].accountId, "custom_bob");
  assert.equal(parsed[1].profileName, "muse-custom_bob");

  assert.equal(parsed[2].accountId, "carol");
  assert.equal(parsed[2].proxy, "");
  assert.equal(parsed[2].tag, "TAG001");

  const masked = maskAccount(parsed[1]);
  assert.equal(masked.has2fa, true);
  assert.equal(masked.proxy, "1.2.3.4:8080:***");
  assert.equal("password" in masked, false);
  assert.equal("totpSecret" in masked, false);
  assert.equal(deriveAccountId("___Test+User@gmail.com"), "test-user");
});

test("parseMcpHttpBody handles JSON and SSE payloads", () => {
  const jsonRes = parseMcpHttpBody('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', "application/json");
  assert.equal(jsonRes.result.ok, true);

  const sseBody = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true,"n":42}}\n\n';
  const sseRes = parseMcpHttpBody(sseBody, "text/event-stream");
  assert.equal(sseRes.result.n, 42);
});

test("GpmMcpClient performs initialize and tools/call over Streamable HTTP", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer test-token");
      const msg = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Mcp-Session-Id", "sess-1");
      if (msg.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-gpm" } } }));
        return;
      }
      if (msg.method === "tools/call" && msg.params.name === "list_groups") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ data: { data: [{ id: "g1", name: "Muse AI" }] } }) }],
            },
          }),
        );
        return;
      }
      res.statusCode = 400;
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown" } }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const client = new GpmMcpClient({ url: `http://127.0.0.1:${port}/mcp`, token: "test-token" });
    const group = await client.ensureGroup("Muse AI");
    assert.equal(group.id, "g1");
    assert.equal(client.sessionId, "sess-1");
  } finally {
    server.close();
  }
});

test("computeTileGeometry tiles slots and runWithConcurrency caps active workers", async () => {
  assert.deepEqual(computeTileGeometry(0, { columns: 3, width: 600, height: 500 }), {
    windowSize: "600,500",
    windowPos: "16,16",
  });
  assert.deepEqual(computeTileGeometry(4, { columns: 3, width: 600, height: 500 }), {
    windowSize: "600,500",
    windowPos: "616,516",
  });

  let active = 0;
  let peak = 0;
  const items = [1, 2, 3, 4, 5, 6];
  const out = await runWithConcurrency(items, 3, async (item, idx, slot) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return { item, idx, slot };
  });

  assert.equal(peak, 3);
  assert.deepEqual(
    out.map((r) => r.item),
    items,
  );
  assert.ok(out.every((r) => r.slot >= 0 && r.slot < 3));
});

test("playwrightCookiesToChrome normalizes expiry, hostOnly, and sameSite", () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const converted = playwrightCookiesToChrome([
    {
      name: "c_user",
      value: "123",
      domain: ".meta.com",
      path: "/",
      expires: futureExp,
      httpOnly: false,
      secure: true,
      sameSite: "None",
    },
    {
      name: "session_only",
      value: "abc",
      domain: "muse.ai",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);

  assert.equal(converted.length, 2);
  assert.deepEqual(converted[0], {
    name: "c_user",
    value: "123",
    domain: ".meta.com",
    path: "/",
    hostOnly: false,
    secure: true,
    httpOnly: false,
    sameSite: "no_restriction",
    expirationDate: futureExp,
  });
  assert.equal(converted[1].hostOnly, true);
  assert.equal(converted[1].sameSite, "lax");
  assert.equal("expirationDate" in converted[1], false);
});

test("resolveDetiBase handles explicit URLs, DETI_WEB_PORT, and invalid addresses", () => {
  assert.equal(resolveDetiBase("localhost:8181/"), "http://127.0.0.1:8181");
  assert.throws(() => resolveDetiBase("https://example.com:7979"), /Invalid Deti Admin address/);

  const prevPort = process.env.DETI_WEB_PORT;
  const prevUrl = process.env.DETI_URL;
  try {
    delete process.env.DETI_URL;
    process.env.DETI_WEB_PORT = "7988";
    assert.equal(resolveDetiBase(), "http://127.0.0.1:7988");
  } finally {
    if (prevPort === undefined) delete process.env.DETI_WEB_PORT;
    else process.env.DETI_WEB_PORT = prevPort;
    if (prevUrl === undefined) delete process.env.DETI_URL;
    else process.env.DETI_URL = prevUrl;
  }
});

test("discoverDetiBridge and sealAndPostMuseSession seal cookies for Deti Admin and handle 429 retry", async () => {
  const pair = makeDetiKeyPair();
  let postAttempts = 0;
  let opened = null;

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/bridge/session-key") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ key: pair.text, fingerprint: pair.fingerprint, ttlMs: 600_000 }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/bridge/session") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        postAttempts += 1;
        if (postAttempts === 1) {
          res.statusCode = 429;
          res.setHeader("Retry-After", "0.05");
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: "rate limited" }));
          return;
        }
        const payload = JSON.parse(body);
        assert.match(payload.session, /^deti-session\.v1\.muse-ai\./);
        opened = openSealedSession(pair, payload.session);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const base = `http://127.0.0.1:${port}`;
    const bridge = await discoverDetiBridge({ detiUrl: base });
    assert.equal(bridge?.base, base);
    assert.equal(bridge?.key, pair.text);
    assert.equal(bridge?.fingerprint, pair.fingerprint);

    const futureExp = Math.floor(Date.now() / 1000) + 7200;
    const result = await sealAndPostMuseSession({
      base: bridge.base,
      key: bridge.key,
      fingerprint: bridge.fingerprint,
      profile: "alice@gmail.com",
      browser: "Mozilla/5.0 Test",
      cookies: [
        { name: "c_user", value: "1001", domain: ".meta.com", path: "/", expires: futureExp, secure: true, sameSite: "None" },
        { name: "muse_sid", value: "xyz", domain: "muse.ai", path: "/", expires: -1, httpOnly: true, secure: true },
        { name: "unrelated", value: "drop", domain: ".example.com", path: "/" },
      ],
    });

    assert.equal(result.transferred, true);
    assert.equal(result.mode, "api");
    assert.equal(result.cookieCount, 2);
    assert.equal(postAttempts, 2);
    assert.equal(opened?.site, "muse-ai");
    assert.equal(opened?.json.profile, "alice@gmail.com");
    assert.deepEqual(
      opened?.json.cookies.map((c) => c.name),
      ["c_user", "muse_sid"],
    );
  } finally {
    server.close();
  }
});

test("loadMuseCookiesBackup and parseArgs support push command options", () => {
  const parsed = parseArgs(["push", "--accounts", "a,b", "--deti-url", "http://127.0.0.1:7979", "--delay-ms", "500"]);
  assert.equal(parsed.command, "push");
  assert.equal(parsed.flags.accounts, "a,b");
  assert.equal(parsed.flags["deti-url"], "http://127.0.0.1:7979");
  assert.equal(parsed.flags["delay-ms"], "500");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-gpm-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "demo.cookies.json"),
      JSON.stringify({ accountId: "demo", exportedAt: "2026-12-04T00:00:00.000Z", cookies: [{ name: "x", value: "1", domain: ".muse.ai" }] }),
      "utf8",
    );
    const loaded = loadMuseCookiesBackup("demo", tmpDir);
    assert.equal(loaded.accountId, "demo");
    assert.equal(loaded.cookieCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("flow-attach hands Deti the GPM browser's local debugging address only", async () => {
  const { cdpHttpUrl, attachToDeti } = await import("../src/google-login.mjs");
  assert.equal(cdpHttpUrl({ remoteDebuggingPort: 51234 }), "http://127.0.0.1:51234");
  assert.equal(cdpHttpUrl({ websocketDebuggingUrl: "ws://127.0.0.1:40001/devtools/browser/abc" }), "http://127.0.0.1:40001");
  assert.throws(() => cdpHttpUrl({ websocketDebuggingUrl: "ws://10.0.0.5:9222/devtools/browser/x" }), /local debugging port/);
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, accountId: "a01" }) };
  };
  assert.deepEqual(await attachToDeti({ base: "http://127.0.0.1:7979", cdpUrl: "http://127.0.0.1:51234", accountId: "a01", label: "a01@example.com", fetchImpl }), { ok: true, accountId: "a01" });
  assert.deepEqual(sent, [{ url: "http://127.0.0.1:7979/api/bridge/browser", body: { provider: "google-flow", cdpUrl: "http://127.0.0.1:51234", accountId: "a01", label: "a01@example.com" } }]);
  const refused = async () => ({ ok: false, status: 502, json: async () => ({ ok: false, reason: "notSignedIn", error: "x" }) });
  assert.deepEqual(await attachToDeti({ base: "b", cdpUrl: "c", accountId: "a", fetchImpl: refused }), { ok: false, reason: "notSignedIn", error: "x" });
});

test("GpmMcpClient deduplicates initialize under Promise.all and discoverDetiBridge/sealAndPostMuseSession support Deti v2 concurrent push", async () => {
  let initCount = 0;
  const gpmServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      if (msg.method === "initialize") {
        initCount += 1;
        setTimeout(() => {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-gpm" } } }));
        }, 15);
        return;
      }
      if (msg.method === "tools/call") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify({ data: { id: msg.params.arguments?.name || "ok" } }) }] },
          }),
        );
        return;
      }
      res.statusCode = 400;
      res.end();
    });
  });

  const pair = makeDetiKeyPair();
  const receivedAccounts = [];
  const detiV2Server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer secret-v2") {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/media-providers/session-key") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, key: pair.text, fingerprint: pair.fingerprint, ttlMs: 600_000 }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/media-providers/muse-ai/session") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const payload = JSON.parse(body);
        const opened = openSealedSession(pair, payload.session);
        receivedAccounts.push({ accountId: payload.accountId, site: opened.site });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, login: { status: "done", accountId: payload.accountId } }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await Promise.all([
    new Promise((resolve) => gpmServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => detiV2Server.listen(0, "127.0.0.1", resolve)),
  ]);
  try {
    const client = new GpmMcpClient({ url: `http://127.0.0.1:${gpmServer.address().port}/mcp` });
    const existingMap = new Map();
    const synced = await Promise.all([
      client.ensureProfile({ name: "muse-a1", groupId: "g1", existingMap }),
      client.ensureProfile({ name: "muse-a2", groupId: "g1", existingMap }),
      client.ensureProfile({ name: "muse-a3", groupId: "g1", existingMap }),
    ]);
    assert.equal(initCount, 1);
    assert.equal(synced.length, 3);

    const base = `http://127.0.0.1:${detiV2Server.address().port}`;
    const bridge = await discoverDetiBridge({ detiUrl: base, detiToken: "secret-v2" });
    assert.equal(bridge?.apiVersion, "v2");
    assert.equal(bridge?.sessionPath, "/api/media-providers/muse-ai/session");

    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const sampleCookies = [{ name: "c_user", value: "1", domain: ".meta.com", path: "/", expires: futureExp, secure: true }];
    const pushed = await Promise.all(
      ["acc1", "acc2", "acc3"].map((accountId) =>
        sealAndPostMuseSession({
          base: bridge.base,
          key: bridge.key,
          fingerprint: bridge.fingerprint,
          sessionPath: bridge.sessionPath,
          authHeader: bridge.authHeader,
          cookies: sampleCookies,
          accountId,
          label: `${accountId}@gmail.com`,
        }),
      ),
    );
    assert.ok(pushed.every((r) => r.transferred && r.detiAccountId));
    assert.deepEqual(
      receivedAccounts.map((r) => r.accountId).sort(),
      ["acc1", "acc2", "acc3"],
    );
  } finally {
    gpmServer.close();
    detiV2Server.close();
  }
});

test("parseAccountsText handles non-2FA tempmail.plus inbox URLs and tempmail-plus extracts Meta login codes", async () => {
  const { extractVerificationCodeFromEmail, isTempMailPlusAccount } = await import("../src/tempmail-plus.mjs");
  const parsed = parseAccountsText(
    [
      "pauljonesag1722w@mailto.plus|Pass123!|https://tempmail.plus/en/#!",
      "emilydaviscn8cyhz@merepost.com|Pass456!|https://tempmail.plus/en/#!|1.2.3.4:8080:u:p",
      "pbdnhk4uicv@any.pink|https://tempmail.plus/en/?pbdnhk4uicv@any.pink",
      "hn4tg5qws97@fextemp.com|https://tempmail.plus/en/?hn4tg5qws97@fextemp.com|5.6.7.8:3128:u:p",
    ].join("\n"),
  );
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].totpSecret, "");
  assert.equal(parsed[0].emailInboxUrl, "https://tempmail.plus/en/#!");
  assert.equal(parsed[0].proxy, "");
  assert.equal(parsed[1].totpSecret, "");
  assert.equal(parsed[1].emailInboxUrl, "https://tempmail.plus/en/#!");
  assert.equal(parsed[1].proxy, "1.2.3.4:8080:u:p");
  assert.equal(parsed[2].password, "");
  assert.equal(parsed[2].totpSecret, "");
  assert.equal(parsed[2].emailInboxUrl, "https://tempmail.plus/en/?pbdnhk4uicv@any.pink");
  assert.equal(parsed[2].proxy, "");
  assert.equal(parsed[3].password, "");
  assert.equal(parsed[3].proxy, "5.6.7.8:3128:u:p");
  assert.equal(isTempMailPlusAccount(parsed[0]), true);
  assert.equal(isTempMailPlusAccount(parsed[2]), true);
  assert.equal(isTempMailPlusAccount({ email: "demo@any.pink" }), true);
  assert.equal(isTempMailPlusAccount({ email: "demo@fextemp.com" }), true);
  assert.equal(isTempMailPlusAccount({ email: "demo@fexpost.com" }), true);
  assert.equal(isTempMailPlusAccount({ email: "demo@gmail.com" }), false);

  assert.equal(extractVerificationCodeFromEmail("Use code 908239 to log in", ""), "908239");
  assert.equal(extractVerificationCodeFromEmail("Meta security", "Your confirmation code is 441827."), "441827");
  assert.equal(extractVerificationCodeFromEmail("Meta", "", "<div>Verification code: <b>773201</b></div>"), "773201");
});
