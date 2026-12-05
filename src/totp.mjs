import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Decode an RFC 4648 Base32 secret (spaces, hyphens, and padding are ignored).
 * @param {string} secret
 * @returns {Buffer}
 */
export function decodeBase32(secret) {
  const cleaned = String(secret || "")
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "");

  if (!cleaned) {
    throw new Error("TOTP secret is empty.");
  }

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character '${ch}' in TOTP secret.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generate a 6-digit RFC 6238 TOTP code locally using HMAC-SHA1.
 * Produces the exact same code as 2fa.live without sending the secret over the network.
 * @param {string} secret Base32 secret
 * @param {{ nowMs?: number, period?: number, digits?: number }} [opts]
 * @returns {{ code: string, remainingSeconds: number, source: "local" }}
 */
export function generateLocalTotp(secret, opts = {}) {
  const period = opts.period ?? 30;
  const digits = opts.digits ?? 6;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const counter = Math.floor(nowSec / period);
  const remainingSeconds = period - (nowSec % period);

  const key = decodeBase32(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const code = String(binary % 10 ** digits).padStart(digits, "0");
  return { code, remainingSeconds, source: "local" };
}

/**
 * Fetch a 6-digit TOTP token directly from https://2fa.live/tok/<secret>.
 * @param {string} secret
 * @returns {Promise<{ code: string, remainingSeconds: number, source: "2fa-live" }>}
 */
export async function fetchTotpFrom2faLive(secret) {
  const cleaned = String(secret || "").replace(/[\s-]+/g, "").toUpperCase();
  if (!cleaned) {
    throw new Error("TOTP secret is empty.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://2fa.live/tok/${encodeURIComponent(cleaned)}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`2fa.live HTTP ${res.status}`);
    }
    const body = await res.json();
    const token = String(body?.token ?? "").trim();
    if (!/^\d{6,8}$/.test(token)) {
      throw new Error("2fa.live returned an unexpected token payload.");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      code: token,
      remainingSeconds: 30 - (nowSec % 30),
      source: "2fa-live",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Obtain a fresh TOTP code, waiting for the next 30s window if fewer than `minRemainingSec` remain.
 * @param {string} secret
 * @param {{ source?: "local" | "2fa-live", minRemainingSec?: number }} [opts]
 */
export async function getFreshTotp(secret, opts = {}) {
  const source = opts.source ?? "local";
  const minRemainingSec = opts.minRemainingSec ?? 5;

  const nowSec = Math.floor(Date.now() / 1000);
  const remaining = 30 - (nowSec % 30);
  if (remaining < minRemainingSec) {
    await new Promise((resolve) => setTimeout(resolve, (remaining + 1) * 1000));
  }

  if (source === "2fa-live") {
    try {
      return await fetchTotpFrom2faLive(secret);
    } catch {
      return generateLocalTotp(secret);
    }
  }
  return generateLocalTotp(secret);
}
