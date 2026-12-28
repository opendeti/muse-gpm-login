import fs from "node:fs";

/**
 * Derive a valid muse-ai-mcp accountId (^[a-z0-9][a-z0-9_-]{0,47}$) from an email.
 * @param {string} email
 * @returns {string}
 */
export function deriveAccountId(email) {
  const localPart = String(email || "").split("@")[0] || "account";
  const normalized = localPart
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);

  return normalized || "muse-account";
}

/**
 * Check whether a field looks like a proxy string (`ip:port`, `ip:port:user:pass`, `http://...`, `socks5://...`).
 * Non-proxy tokens (e.g. 6-char batch/recovery tags like `TAG001`) are preserved as `tag` instead of `proxy`.
 * @param {string} value
 */
export function isProxyLike(value) {
  const v = String(value || "").trim();
  if (!v) return false;
  if (/^(?:https?|socks5?):\/\//i.test(v)) return true;
  return /^[^:\s]+:\d{2,5}(?::|$)/.test(v);
}

export function isEmailInboxUrl(value) {
  const v = String(value || "").trim();
  return /^https?:\/\/[^\s]+$/i.test(v);
}

/**
 * Parse lines of `email|password|totpSecretOrInboxUrl|[proxy|tag]|[accountId]`.
 * @param {string} text
 */
export function parseAccountsText(text) {
  const results = [];
  const usedIds = new Set();

  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;

    const parts = raw.split("|").map((p) => p.trim());
    const [email, col2 = "", col3 = "", col4 = "", col5 = ""] = parts;
    if (!email) {
      throw new Error(`Invalid account format on line ${i + 1}: expected email|password|2fa_or_inbox_url| or email|inbox_url`);
    }

    const col2IsInboxUrl = isEmailInboxUrl(col2);
    const password = col2IsInboxUrl ? "" : col2;
    const rest = col2IsInboxUrl ? [col3, col4, col5] : [col3, col4, col5];
    const [r1 = "", r2 = "", r3 = ""] = rest;

    if (!password && !col2IsInboxUrl && !isEmailInboxUrl(r1)) {
      throw new Error(`Invalid account format on line ${i + 1}: expected password or inbox URL`);
    }

    const r1IsInboxUrl = !col2IsInboxUrl && isEmailInboxUrl(r1);
    const r2IsInboxUrl = !col2IsInboxUrl && isEmailInboxUrl(r2) && !isProxyLike(r2);
    const emailInboxUrl = col2IsInboxUrl ? col2 : r1IsInboxUrl ? r1 : r2IsInboxUrl ? r2 : "";
    const totpSecret = col2IsInboxUrl || r1IsInboxUrl ? "" : r1.replace(/[\s-]+/g, "").toUpperCase();

    const proxy = col2IsInboxUrl
      ? isProxyLike(r1)
        ? r1
        : isProxyLike(r2)
          ? r2
          : ""
      : isProxyLike(r2)
        ? r2
        : isProxyLike(r3)
          ? r3
          : "";
    const tag = !col2IsInboxUrl && r2 && !isProxyLike(r2) && !r2IsInboxUrl ? r2 : "";
    const optionalAccountId = col2IsInboxUrl
      ? r2 && !isProxyLike(r2)
        ? r2
        : ""
      : r3 && !isProxyLike(r3)
        ? r3
        : "";

    let accountId = (optionalAccountId || deriveAccountId(email)).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(accountId)) {
      accountId = deriveAccountId(email);
    }
    if (usedIds.has(accountId)) {
      let suffix = 2;
      while (usedIds.has(`${accountId.slice(0, 44)}-${suffix}`)) suffix += 1;
      accountId = `${accountId.slice(0, 44)}-${suffix}`;
    }
    usedIds.add(accountId);

    results.push({
      line: i + 1,
      email,
      password,
      totpSecret,
      ...(emailInboxUrl ? { emailInboxUrl } : {}),
      proxy,
      ...(tag ? { tag } : {}),
      accountId,
      profileName: `muse-${accountId}`,
    });
  }

  return results;
}

/**
 * Load accounts from a text file.
 * @param {string} filePath
 */
export function loadAccountsFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Accounts file not found: ${filePath}`);
  }
  return parseAccountsText(fs.readFileSync(filePath, "utf8"));
}

/**
 * Return a safe log representation without password, TOTP secret, or proxy credentials.
 * @param {{ email: string, accountId: string, profileName: string, totpSecret?: string, proxy?: string }} account
 */
export function maskAccount(account) {
  let maskedProxy = "";
  if (account.proxy) {
    const parts = account.proxy.split(":");
    maskedProxy = parts.length >= 4 ? `${parts[0]}:${parts[1]}:***` : account.proxy.replace(/:\/\/[^@]+@/, "://***@");
  }
  return {
    accountId: account.accountId,
    profileName: account.profileName,
    email: account.email,
    has2fa: Boolean(account.totpSecret),
    ...(account.emailInboxUrl ? { hasEmailInbox: true } : {}),
    proxy: maskedProxy || undefined,
  };
}
