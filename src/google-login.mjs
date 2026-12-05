// Google sign-in inside a GPMLogin profile, for Deti's Google Flow accounts (owner, 2026-12-05: many Google accounts at once, like
// Muse's). Google refuses a copied session since Dec 2026 (a sign-in is bound to the browser that made it), so the session never
// leaves the GPM browser: this signs the profile in (email, password, TOTP), then Deti drives that same browser over its local
// debugging address (POST /api/bridge/browser → Google Flow's flow_account_attach). Never solves a CAPTCHA or a phone / e-mail check:
// it waits for the person to finish it in the window.
import { chromium } from "playwright-core";
import { getFreshTotp } from "./totp.mjs";

const SIGN_IN_URL = "https://accounts.google.com/ServiceLogin?continue=" + encodeURIComponent("https://labs.google/fx/tools/flow");
/** The cookies of a signed-in Google account. */
const SIGNED_IN_COOKIES = ["SID", "__Secure-1PSID", "__Secure-3PSID"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = (baseMs) => sleep(Math.max(200, Math.round(baseMs * (0.75 + Math.random() * 0.5))));

/** The browser's debugging address Deti takes (http://127.0.0.1:<port>), from what GPMLogin answers. */
export function cdpHttpUrl({ remoteDebuggingPort, websocketDebuggingUrl }) {
  if (remoteDebuggingPort) return `http://127.0.0.1:${Number(remoteDebuggingPort)}`;
  const m = /^wss?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})\//i.exec(String(websocketDebuggingUrl || ""));
  if (!m) throw new Error("GPMLogin gave no local debugging port for this profile.");
  return `http://127.0.0.1:${m[1]}`;
}

/** Whether the profile holds a signed-in Google account. */
export async function googleSignedIn(context) {
  const cookies = await context.cookies("https://accounts.google.com").catch(() => []);
  return cookies.some((c) => SIGNED_IN_COOKIES.includes(c.name) && c.value);
}

async function visible(page, selector) {
  const loc = page.locator(selector).first();
  return (await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false)) ? loc : null;
}

/** A step Google shows that only the person can do (CAPTCHA, phone / e-mail code, "verify it's you" by device). */
async function humanStep(page) {
  if (await visible(page, 'iframe[src*="recaptcha" i], #captchaimg, img[src*="Captcha" i]')) return "CAPTCHA";
  const text = (await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "")) || "";
  if (/verify it'?s you|xác minh đó là bạn|confirm your recovery|check your phone|kiểm tra điện thoại|enter the code we sent|nhập mã chúng tôi đã gửi/i.test(text)
    && !(await visible(page, 'input[name="totpPin"], #totpPin'))) return "Google identity check";
  return null;
}

/**
 * Sign the GPM profile at `websocketDebuggingUrl` in to `account` (email, password, TOTP secret). Answers "authenticated" (already
 * or now signed in), "needs_human" (the person did not finish Google's check in time) or "failed" (with the reason). Leaves the
 * browser open (Deti drives it next); the CDP connection is the caller's to drop.
 */
export async function signInGoogleViaCdp(opts) {
  const { websocketDebuggingUrl, account, totpSource = "local", humanTimeoutSec = 180, stepDelayMs = 1200, log = console.log } = opts;
  const browser = await chromium.connectOverCDP(websocketDebuggingUrl);
  const context = browser.contexts()[0] || (await browser.newContext());
  if (await googleSignedIn(context)) {
    log(`  [google] ${account.accountId} is already signed in.`);
    return { browser, status: "authenticated" };
  }
  const page = await context.newPage();
  await page.goto(SIGN_IN_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
  await pause(stepDelayMs);

  const deadline = Date.now() + 90_000;
  let humanSince = null;
  let typedEmail = false, typedPassword = false, typedCode = 0;
  while (Date.now() < deadline || humanSince) {
    if (await googleSignedIn(context) && !/accounts\.google\.com\/(?:v3\/)?signin/i.test(page.url())) {
      log(`  [google] ${account.accountId} signed in.`);
      await page.close().catch(() => {});
      return { browser, status: "authenticated" };
    }
    const human = await humanStep(page);
    if (human) {
      if (!humanSince) {
        humanSince = Date.now();
        log(`  [google] ${account.accountId}: ${human} — finish it in the GPM window (waiting ${humanTimeoutSec}s).`);
      }
      if (Date.now() - humanSince > humanTimeoutSec * 1000) return { browser, status: "needs_human", reason: human };
      await sleep(2_000);
      continue;
    }
    humanSince = null;

    const email = await visible(page, 'input[type="email"]#identifierId, input[type="email"][name="identifier"]');
    if (email && !typedEmail) {
      await email.fill(account.email);
      await pause(stepDelayMs);
      await (await visible(page, "#identifierNext button, #identifierNext"))?.click().catch(() => {});
      typedEmail = true;
      await pause(stepDelayMs * 2);
      continue;
    }
    const password = await visible(page, 'input[type="password"][name="Passwd"], input[type="password"][name="password"]');
    if (password && !typedPassword) {
      await password.fill(account.password);
      await pause(stepDelayMs);
      await (await visible(page, "#passwordNext button, #passwordNext"))?.click().catch(() => {});
      typedPassword = true;
      await pause(stepDelayMs * 2);
      continue;
    }
    const code = await visible(page, 'input[name="totpPin"], #totpPin');
    if (code && account.totpSecret && typedCode < 2) {
      await code.fill(await getFreshTotp(account.totpSecret, { source: totpSource, minRemainingSec: 6 }));
      await pause(stepDelayMs);
      await (await visible(page, "#totpNext button, #totpNext"))?.click().catch(() => {});
      typedCode++;
      await pause(stepDelayMs * 2);
      continue;
    }
    // Google asks which second step: the authenticator app
    const authenticator = await visible(page, '[data-challengetype="6"]');
    if (authenticator && account.totpSecret) {
      await authenticator.click().catch(() => {});
      await pause(stepDelayMs * 2);
      continue;
    }
    // after the sign-in: "add a recovery phone", "use a passkey"… are skipped
    const later = await visible(page, 'button:has-text("Not now"), button:has-text("Skip"), button:has-text("Để sau"), button:has-text("Bỏ qua"), button:has-text("Lúc khác")');
    if (later) {
      await later.click().catch(() => {});
      await pause(stepDelayMs);
      continue;
    }
    const wrong = await visible(page, 'text=/wrong password|sai mật khẩu|couldn.t find your google account|không tìm thấy tài khoản/i');
    if (wrong) return { browser, status: "failed", reason: "Google refused the e-mail or password" };
    await sleep(1_000);
  }
  return { browser, status: "failed", reason: `not signed in after 90 s (${page.url().split("?")[0]})` };
}

/**
 * Hand the GPM browser over to Deti: Google Flow runs `accountId` in it from now on. Answers Deti's verdict once Flow has checked
 * the account (Deti waits up to 2 minutes): { ok: true, accountId } or { ok: false, reason, error }.
 */
export async function attachToDeti({ base, cdpUrl, accountId, label, fetchImpl = fetch }) {
  const r = await fetchImpl(`${base}/api/bridge/browser`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "google-flow", cdpUrl, accountId, ...(label ? { label } : {}) }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await r.json().catch(() => ({}));
  return r.ok && body.ok ? { ok: true, accountId: body.accountId } : { ok: false, reason: body.reason || `http_${r.status}`, error: body.error };
}
