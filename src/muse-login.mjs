import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { isTempMailPlusAccount, listTempMailPlus, waitForTempMailPlusCode } from "./tempmail-plus.mjs";
import { getFreshTotp } from "./totp.mjs";

const MUSE_URL = "https://muse.ai/";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitterDelay(baseMs, spread = 0.35) {
  const safeBase = Math.max(0, Number(baseMs) || 0);
  if (safeBase === 0) return 0;
  const factor = 1 + (Math.random() * 2 - 1) * spread;
  return Math.max(200, Math.round(safeBase * factor));
}

async function humanPause(baseMs) {
  const ms = jitterDelay(baseMs);
  if (ms > 0) await sleep(ms);
}

async function readPageText(page) {
  try {
    return (await page.locator("body").innerText({ timeout: 3000 })) || "";
  } catch {
    return "";
  }
}

/**
 * Detect whether the page has reached an authenticated Muse AI workspace.
 */
export async function isMuseWorkspaceReady(page) {
  const url = page.url();
  if (!/^https:\/\/(?:[^/]+\.)?muse\.ai(?:\/|$)/i.test(url)) {
    return false;
  }
  if (/\/login|\/auth|\/signin|checkpoint/i.test(url)) {
    return false;
  }

  const composer = page.locator(
    'textarea, div[contenteditable="true"][role="textbox"], [data-testid*="composer"], [placeholder*="Ask" i], [placeholder*="Message" i], [placeholder*="Hỏi" i], [placeholder*="Nhắn" i]',
  );
  if ((await composer.count()) > 0 && (await composer.first().isVisible().catch(() => false))) {
    return true;
  }
  return false;
}

/**
 * Detect CAPTCHA, anti-bot challenge, or phone/email verification that requires human action.
 * Never attempts to solve or bypass challenges.
 */
async function detectHumanChallenge(page, { allowEmailCode = false } = {}) {
  const url = page.url();
  if (/checkpoint|challenge|recaptcha|captcha/i.test(url)) {
    return `Verification/challenge URL detected (${url})`;
  }
  if (!allowEmailCode && /verify/i.test(url)) {
    return `Verification/challenge URL detected (${url})`;
  }

  const captchaFrames = page.locator(
    'iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], iframe[src*="arkose" i], [id*="captcha" i], [class*="captcha" i]',
  );
  if ((await captchaFrames.count()) > 0) {
    return "CAPTCHA / anti-bot verification widget detected";
  }

  const text = await readPageText(page);
  if (/verify you(?:'|’)re human|i(?:'|’)m not a robot|security check|confirm your identity/i.test(text)) {
    return "Human / identity verification prompt detected";
  }
  if (/enter the code we sent to your phone/i.test(text)) {
    return "Phone verification prompt detected";
  }
  if (!allowEmailCode && /enter the code we sent to your email/i.test(text)) {
    return "Email verification prompt detected";
  }
  return null;
}

/**
 * Open https://muse.ai/ with retry when Meta returns transient AsyncSocketException.
 */
async function gotoMuseWithRetry(page, maxAttempts = 4, log = console.log) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await page.goto(MUSE_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    await sleep(2000);
    const body = await readPageText(page);
    if (!/AsyncSocketException|Connection reset by peer/i.test(body)) {
      return;
    }
    if (attempt < maxAttempts) {
      log(`  [muse] Transient AsyncSocketException (attempt ${attempt}/${maxAttempts}), retrying...`);
      await sleep(2500 * attempt);
    }
  }
}

async function collectPageElements(page) {
  return page
    .evaluate(() => {
      const isVis = (el) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
      };
      const inputs = [...document.querySelectorAll("input, textarea")].filter(isVis).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        id: el.id || "",
        placeholder: el.getAttribute("placeholder") || "",
        autocomplete: el.getAttribute("autocomplete") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        valueLen: (el.value || "").length,
        disabled: Boolean(el.disabled),
        checked: Boolean(el.checked),
      }));
      const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVis).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        text: (el.innerText || "").trim().slice(0, 80),
        ariaLabel: el.getAttribute("aria-label") || "",
        disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
      }));
      const iframes = [...document.querySelectorAll("iframe")].filter(isVis).map((el) => ({
        src: (el.getAttribute("src") || "").slice(0, 120),
        title: el.getAttribute("title") || "",
      }));
      return {
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || "").slice(0, 1000),
        inputs,
        buttons,
        iframes,
      };
    })
    .catch((err) => ({ url: page.url(), error: err.message }));
}

export async function inspectMuseViaCdp({ websocketDebuggingUrl, accountId = "inspect", diagnosticsDir }) {
  const canUseTempMail = !account.totpSecret && isTempMailPlusAccount(account);
  const seenMailIds = new Set();
  if (canUseTempMail) {
    const existingMails = await listTempMailPlus(account.email, { limit: 15 }).catch(() => []);
    for (const item of existingMails) {
      if (item?.mail_id !== undefined && item?.mail_id !== null) {
        seenMailIds.add(String(item.mail_id));
      }
    }
  }

  const browser = await chromium.connectOverCDP(websocketDebuggingUrl);
  try {
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = context.pages()[0] || (await context.newPage());
    if (!/^https:\/\/(?:[^/]+\.)?muse\.ai/i.test(page.url())) {
      await gotoMuseWithRetry(page);
    }
    const info = await collectPageElements(page);
    let screenshotPath = null;
    if (diagnosticsDir) {
      fs.mkdirSync(diagnosticsDir, { recursive: true });
      screenshotPath = path.join(diagnosticsDir, `${accountId}-inspect.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {
        screenshotPath = null;
      });
    }
    return { ...info, screenshotPath };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function findFirstActionable(page, selectors, requireEnabled = true) {
  for (const selector of selectors) {
    const group = page.locator(selector);
    const count = await group.count().catch(() => 0);
    // Check in reverse or normal order? Prefer elements inside an open dialog first if any, else first actionable.
    for (let i = 0; i < count; i += 1) {
      const loc = group.nth(i);
      const visible = await loc.isVisible().catch(() => false);
      if (!visible) continue;
      if (requireEnabled) {
        const enabled = await loc.isEnabled().catch(() => false);
        if (!enabled) continue;
      }
      return loc;
    }
  }
  return null;
}

async function clickFirstVisible(page, selectors) {
  const loc = await findFirstActionable(page, selectors, true);
  if (!loc) return false;
  await loc.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
  try {
    await loc.click({ timeout: 5_000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/outside of the viewport|intercepts pointer events|not visible/i.test(msg)) {
      await loc.evaluate((el) => {
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
      });
    } else {
      throw err;
    }
  }
  return true;
}

async function fillFirstVisible(page, selectors, value) {
  const loc = await findFirstActionable(page, selectors, true);
  if (!loc) return false;
  await loc.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
  await loc.click({ timeout: 3_000 }).catch(() => {});
  await loc.fill(value, { timeout: 8_000 });
  return true;
}

async function fillReactInput(page, loc, value) {
  await loc.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => {});
  await loc.click({ timeout: 5_000 }).catch(() => {});
  await loc.fill(value, { timeout: 8_000 });
  const current = await loc.inputValue().catch(() => "");
  if (current !== value) {
    await loc.fill("", { timeout: 3_000 }).catch(() => {});
    await loc.pressSequentially(value, { delay: 35 });
  }
}

async function waitForAnySubmitEnabled(page, selectors, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const loc = await findFirstActionable(page, selectors, true);
    if (loc) return loc;
    await sleep(250);
  }
  return null;
}

/**
 * Connect to a running GPMLogin Chromium instance via CDP and drive Muse AI sign-in.
 *
 * @param {{
 *   websocketDebuggingUrl: string,
 *   account: { email: string, password: string, totpSecret: string, accountId: string },
 *   totpSource?: "local" | "2fa-live",
 *   humanTimeoutSec?: number,
 *   diagnosticsDir?: string,
 * }} opts
 */
export async function loginMuseViaCdp(opts) {
  const {
    websocketDebuggingUrl,
    account,
    totpSource = "local",
    humanTimeoutSec = 180,
    stepDelayMs = 1500,
    diagnosticsDir,
    log = console.log,
  } = opts;

  const canUseTempMail = !account.totpSecret && isTempMailPlusAccount(account);
  const seenMailIds = new Set();
  if (canUseTempMail) {
    const existingMails = await listTempMailPlus(account.email, { limit: 15 }).catch(() => []);
    for (const item of existingMails) {
      if (item?.mail_id !== undefined && item?.mail_id !== null) {
        seenMailIds.add(String(item.mail_id));
      }
    }
  }

  const browser = await chromium.connectOverCDP(websocketDebuggingUrl);
  const context = browser.contexts()[0] || (await browser.newContext());
  const page = context.pages()[0] || (await context.newPage());

  await gotoMuseWithRetry(page, 4, log);
  await humanPause(stepDelayMs);

  if (await isMuseWorkspaceReady(page)) {
    log(`  [muse] Account '${account.accountId}' is already signed in.`);
    return { browser, context, page, status: "authenticated" };
  }

  const emailSelectors = [
    'input[type="email"]',
    'input[name="email" i]',
    'input[autocomplete*="username"]',
    'input[placeholder*="email" i]',
  ];
  const passwordSelectors = ['input[type="password"]', 'input[name="pass" i]', 'input[name="password" i]'];
  const useEmailSelectors = [
    'button:has-text("Dùng điện thoại hoặc email")',
    'a:has-text("Dùng điện thoại hoặc email")',
    '[role="button"]:has-text("Dùng điện thoại hoặc email")',
    'button:has-text("Use phone or email")',
    'a:has-text("Use phone or email")',
    '[role="button"]:has-text("Use phone or email")',
    'button:has-text("Dùng tài khoản khác")',
    'button:has-text("Use another account")',
  ];
  const usePasswordSelectors = [
    'button:has-text("Dùng mật khẩu")',
    'button:has-text("Use password")',
    'button:has-text("Sign in with password")',
    'button:has-text("Đăng nhập bằng mật khẩu")',
  ];
  const emailSubmitSelectors = [
    'form button[type="submit"]',
    'button[type="submit"]',
    'button:has-text("Continue")',
    'button:has-text("Next")',
    'button:has-text("Tiếp tục")',
    'button:has-text("Tiếp")',
  ];
  const submitSelectors = [
    'form button[type="submit"]',
    'button[type="submit"]',
    'button:has-text("Continue")',
    'button:has-text("Next")',
    'button:has-text("Tiếp tục")',
    'button:has-text("Tiếp")',
    'main button:has-text("Log in")',
    'main button:has-text("Sign in")',
    'main button:has-text("Đăng nhập")',
    '[role="dialog"] button:has-text("Log in")',
    '[role="dialog"] button:has-text("Sign in")',
    '[role="dialog"] button:has-text("Đăng nhập")',
  ];

  // Step 1: Click initial "Use phone or email" or Log in button only if no input / Use password is already visible
  const hasEmailAlready = Boolean(await findFirstActionable(page, emailSelectors, true));
  const hasPasswordAlready = Boolean(await findFirstActionable(page, passwordSelectors, true));
  const hasUsePasswordAlready = Boolean(await findFirstActionable(page, usePasswordSelectors, true));
  const hasTwoFactorMethodAlready = Boolean(
    await findFirstActionable(page, ['input[name="two-factor-method"]'], false),
  );
  if (!hasEmailAlready && !hasPasswordAlready && !hasUsePasswordAlready && !hasTwoFactorMethodAlready) {
    const clickedUseEmail = await clickFirstVisible(page, useEmailSelectors);
    if (clickedUseEmail) {
      log("  [auth] Clicked 'Use phone or email' to open email input.");
      await humanPause(stepDelayMs * 1.4);
    } else {
      await clickFirstVisible(page, [
        'button:has-text("Log in")',
        'a:has-text("Log in")',
        'button:has-text("Sign in")',
        'a:has-text("Sign in")',
        'button:has-text("Đăng nhập")',
        'button:has-text("Continue with email")',
        'button:has-text("Continue with Meta")',
        'button:has-text("Tiếp tục với email")',
      ]);
      await humanPause(stepDelayMs * 1.3);
    }
  }

  const totpSelectors = [
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
    'input[name*="otp" i]',
    'input[name*="totp" i]',
    'input[inputmode="numeric"]',
    'input[placeholder*="code" i]',
    'input[placeholder*="mã" i]',
  ];

  // Step 2 & 3: Drive multi-step Meta/Muse login state machine (email -> Use password -> password -> 2FA method -> 2FA TOTP)
  let emailSubmitted = false;
  let passwordSubmitted = false;
  let twoFactorMethodSubmitted = false;
  let totpSubmittedAt = 0;
  let emailOtpSubmittedAt = 0;
  let challenge = null;

  for (let step = 0; step < 18; step += 1) {
    if (await isMuseWorkspaceReady(page)) {
      return { browser, context, page, status: "authenticated" };
    }

    challenge = await detectHumanChallenge(page, { allowEmailCode: canUseTempMail });
    if (challenge) break;

    // 0. If Meta shows saved-account chooser ("Dùng điện thoại hoặc email"), switch to manual email entry
    if (!emailSubmitted && (await clickFirstVisible(page, useEmailSelectors))) {
      log("  [auth] Switched to phone/email input.");
      await humanPause(stepDelayMs * 1.4);
      continue;
    }

    // 1. If Muse defaulted to email-OTP ("Dùng mật khẩu"), switch to password login ONLY when we have a password
    if (account.password && (await clickFirstVisible(page, usePasswordSelectors))) {
      log("  [auth] Switched from email code prompt to password login.");
      await humanPause(stepDelayMs * 1.4);
      continue;
    }

    // 2. If Meta asks to pick 2FA method (AuthApp vs Recovery codes), prefer AuthApp/Authenticator and click Continue
    const twoFactorRadios = page.locator('input[name="two-factor-method"]');
    const radioCount = await twoFactorRadios.count().catch(() => 0);
    if (radioCount > 0 && !twoFactorMethodSubmitted) {
      let targetRadio = twoFactorRadios.first();
      for (let i = 0; i < radioCount; i += 1) {
        const candidate = twoFactorRadios.nth(i);
        const labelText = await candidate
          .evaluate((el) => {
            const box = el.closest("label, li, div[role='radio'], div");
            return (box?.textContent || "").trim();
          })
          .catch(() => "");
        if (/AuthApp|Authenticator|Ứng dụng xác thực/i.test(labelText)) {
          targetRadio = candidate;
          break;
        }
      }
      if (await targetRadio.isVisible().catch(() => false)) {
        const checked = await targetRadio.isChecked().catch(() => false);
        if (!checked) {
          await targetRadio.click({ force: true }).catch(() => {});
          await humanPause(stepDelayMs * 0.6);
        }
        if (await clickFirstVisible(page, submitSelectors)) {
          log("  [2fa] Selected AuthApp authenticator method and continuing...");
          twoFactorMethodSubmitted = true;
          await humanPause(stepDelayMs * 1.8);
          continue;
        }
      }
    }

    // 3. Password step (only when password is supplied)
    const pwLoc = account.password ? await findFirstActionable(page, passwordSelectors, true) : null;
    if (pwLoc && !passwordSubmitted) {
      await humanPause(stepDelayMs * 0.7);
      await fillReactInput(page, pwLoc, account.password);
      await humanPause(stepDelayMs * 0.6);
      const pwSubmit = await waitForAnySubmitEnabled(page, submitSelectors, 4_000);
      if (pwSubmit) {
        await clickFirstVisible(page, submitSelectors);
        passwordSubmitted = true;
        log("  [auth] Submitted password.");
        await humanPause(stepDelayMs * 2.0);
        continue;
      }
    }

    // 4. Email step
    const emailLoc = await findFirstActionable(page, emailSelectors, true);
    if (emailLoc && !emailSubmitted) {
      await humanPause(stepDelayMs * 0.7);
      await fillReactInput(page, emailLoc, account.email);
      await humanPause(stepDelayMs * 0.6);
      const pwAlso = account.password ? await findFirstActionable(page, passwordSelectors, true) : null;
      if (pwAlso) {
        await fillReactInput(page, pwAlso, account.password);
        passwordSubmitted = true;
        await humanPause(stepDelayMs * 0.5);
      }
      let emailSubmit = await waitForAnySubmitEnabled(page, emailSubmitSelectors, 3_500);
      if (!emailSubmit) {
        // React hydration or controlled input didn't register fill(); re-type gently to enable Continue
        await emailLoc.click({ timeout: 3_000 }).catch(() => {});
        await emailLoc.press("Control+A").catch(() => {});
        await emailLoc.press("Backspace").catch(() => {});
        await emailLoc.pressSequentially(account.email, { delay: 30 });
        emailSubmit = await waitForAnySubmitEnabled(page, emailSubmitSelectors, 4_000);
      }
      if (emailSubmit && (await clickFirstVisible(page, emailSubmitSelectors))) {
        emailSubmitted = true;
        log("  [auth] Submitted email.");
        await humanPause(stepDelayMs * 2.0);
        continue;
      }
    }

    // 5. 2FA TOTP step or Email OTP step (via tempmail.plus when no TOTP secret is provided)
    const totpLoc = await findFirstActionable(page, totpSelectors, true);
    if (totpLoc && account.totpSecret && Date.now() - totpSubmittedAt > 8000) {
      await humanPause(stepDelayMs * 0.7);
      const { code, remainingSeconds, source } = await getFreshTotp(account.totpSecret, {
        source: totpSource,
        minRemainingSec: 7,
      });
      log(`  [2fa] Entering 6-digit TOTP (${source}, ${remainingSeconds}s left in window)...`);
      await totpLoc.click({ timeout: 5_000 }).catch(() => {});
      await totpLoc.fill(code, { timeout: 8_000 });
      await humanPause(stepDelayMs * 0.6);
      await clickFirstVisible(page, [
        'button[type="submit"]',
        'button:has-text("Continue")',
        'button:has-text("Verify")',
        'button:has-text("Submit")',
        'button:has-text("Xác nhận")',
        'button:has-text("Tiếp tục")',
        'button:has-text("Tiếp")',
      ]);
      totpSubmittedAt = Date.now();
      await humanPause(stepDelayMs * 2.2);
      continue;
    }

    if (totpLoc && canUseTempMail && Date.now() - emailOtpSubmittedAt > 12_000) {
      log(`  [email-otp] Waiting for verification code in tempmail.plus (${account.email})...`);
      const mailCode = await waitForTempMailPlusCode(account.email, {
        seenMailIds,
        timeoutMs: 45_000,
        pollIntervalMs: 2_500,
        log,
      });
      if (mailCode?.code) {
        log(`  [email-otp] Entering email code ${mailCode.code}...`);
        // Handle both single OTP input and 6 separate single-character OTP boxes
        const otpBoxes = page.locator('input[maxlength="1"]:visible, input[inputmode="numeric"]:visible');
        const boxCount = await otpBoxes.count().catch(() => 0);
        if (boxCount >= mailCode.code.length && boxCount <= 8) {
          for (let ci = 0; ci < mailCode.code.length; ci += 1) {
            await fillReactInput(page, otpBoxes.nth(ci), mailCode.code[ci]);
          }
        } else {
          await fillReactInput(page, totpLoc, mailCode.code);
        }
        await humanPause(stepDelayMs * 0.6);
        await clickFirstVisible(page, [
          'button[type="submit"]',
          'button:has-text("Continue")',
          'button:has-text("Verify")',
          'button:has-text("Submit")',
          'button:has-text("Xác nhận")',
          'button:has-text("Tiếp tục")',
          'button:has-text("Tiếp")',
        ]);
        emailOtpSubmittedAt = Date.now();
        await humanPause(stepDelayMs * 2.2);
        continue;
      }
      log(`  [email-otp] No verification code arrived in tempmail.plus within 45s for ${account.email}.`);
    }

    await humanPause(stepDelayMs);
  }

  // Step 4: Poll until authenticated workspace appears, pausing cleanly for human if challenge/manual login needed
  const deadline = Date.now() + humanTimeoutSec * 1000;
  let notifiedHuman = false;

  while (Date.now() < deadline) {
    if (await isMuseWorkspaceReady(page)) {
      return { browser, context, page, status: "authenticated" };
    }

    const currentChallenge = await detectHumanChallenge(page, { allowEmailCode: canUseTempMail });
    if (!notifiedHuman) {
      notifiedHuman = true;
      if (diagnosticsDir) {
        fs.mkdirSync(diagnosticsDir, { recursive: true });
        await page
          .screenshot({ path: path.join(diagnosticsDir, `${account.accountId}-login-state.png`), fullPage: false })
          .catch(() => {});
      }
      log(
        `  [waiting] ${currentChallenge || "Waiting for Muse AI login to finish"} — complete any verification directly in the open GPMLogin window (timeout: ${humanTimeoutSec}s).`,
      );
      if (account.totpSecret) {
        const live = await getFreshTotp(account.totpSecret, { source: totpSource, minRemainingSec: 4 }).catch(
          () => null,
        );
        if (live) {
          log(`  [2fa-hint] Current TOTP code for '${account.accountId}': ${live.code} (${live.remainingSeconds}s left)`);
        }
      }
    }

    await sleep(2500);
  }

  return { browser, context, page, status: "timeout", currentUrl: page.url() };
}
