const TEMPMAIL_API_BASE = "https://tempmail.plus/api";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTempMailPlusAccount(account) {
  const inbox = String(account?.emailInboxUrl || "").toLowerCase();
  if (inbox.includes("tempmail.plus")) return true;
  const email = String(account?.email || "").toLowerCase();
  return /@(?:mailto\.plus|fexpost\.com|fexbox\.org|fexbox\.ru|fextemp\.com|any\.pink|mailbox\.in\.ua|rover\.info|inpwa\.com|intopwa\.com|tofeat\.com|chitthi\.in|merepost\.com)$/i.test(
    email,
  );
}

/**
 * List recent messages from tempmail.plus for `email`.
 */
export async function listTempMailPlus(email, { limit = 10, epin = "" } = {}) {
  const url = `${TEMPMAIL_API_BASE}/mails?email=${encodeURIComponent(email)}&limit=${limit}&epin=${encodeURIComponent(epin)}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`tempmail.plus HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.mail_list) ? data.mail_list : [];
}

/**
 * Read a specific message body from tempmail.plus.
 */
export async function readTempMailPlusMessage(email, mailId, { epin = "" } = {}) {
  const url = `${TEMPMAIL_API_BASE}/mails/${encodeURIComponent(String(mailId))}?email=${encodeURIComponent(email)}&epin=${encodeURIComponent(epin)}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`tempmail.plus message HTTP ${res.status}`);
  return await res.json();
}

/**
 * Extract a 6-digit (or 8-digit) verification code from a Meta/Muse email subject + body.
 */
export function extractVerificationCodeFromEmail(subject, text, html = "") {
  const combined = [subject, text, html.replace(/<[^>]+>/g, " ")].filter(Boolean).join("\n");
  // Priority 1: explicit 6-digit code in subject (e.g. "123456 is your Meta code" / "Mã của bạn là 123456")
  const subjMatch = String(subject || "").match(/\b(\d{6})\b/);
  if (subjMatch) return subjMatch[1];

  // Priority 2: code near "code"/"mã"/"verification"/"confirmation"
  const contextual = combined.match(/(?:code|mã|verification|confirm(?:ation)?|login|sign[- ]?in|otp)[^\d]{0,40}\b(\d{6,8})\b/i);
  if (contextual) return contextual[1];

  // Priority 3: standalone 6-digit line in plain text
  const lineMatch = String(text || "").match(/^\s*(\d{6})\s*$/m);
  if (lineMatch) return lineMatch[1];

  // Fallback: any 6-digit token in text
  const anySix = String(text || combined).match(/\b(\d{6})\b/);
  return anySix ? anySix[1] : null;
}

/**
 * Poll tempmail.plus until a new verification email arrives (ignoring `seenMailIds`) and return its code.
 */
export async function waitForTempMailPlusCode(
  email,
  { seenMailIds = new Set(), timeoutMs = 45_000, pollIntervalMs = 2_500, log = console.log } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const mails = await listTempMailPlus(email, { limit: 10 });
      // Newest first (highest mail_id first)
      const sorted = [...mails].sort((a, b) => Number(b.mail_id || 0) - Number(a.mail_id || 0));
      for (const item of sorted) {
        const idKey = String(item.mail_id ?? "");
        if (!idKey || seenMailIds.has(idKey)) continue;
        const from = String(item.from_mail || item.from_name || "");
        const subj = String(item.subject || "");
        // Accept Meta / Muse / Facebook / security / verification emails (or any brand-new mail arriving right after login submit)
        const quickCode = extractVerificationCodeFromEmail(subj, "");
        if (quickCode) {
          seenMailIds.add(idKey);
          log(`  [tempmail] Got code ${quickCode} from subject "${subj.slice(0, 60)}" (mail_id=${idKey}).`);
          return { code: quickCode, mailId: idKey, subject: subj, from };
        }
        const detail = await readTempMailPlusMessage(email, idKey);
        const code = extractVerificationCodeFromEmail(detail?.subject || subj, detail?.text || "", detail?.html || "");
        seenMailIds.add(idKey);
        if (code) {
          log(`  [tempmail] Got code ${code} from email "${(detail?.subject || subj).slice(0, 60)}" (mail_id=${idKey}).`);
          return { code, mailId: idKey, subject: detail?.subject || subj, from };
        }
      }
    } catch (err) {
      log(`  [tempmail] Poll warning for ${email}: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(pollIntervalMs);
  }
  return null;
}
