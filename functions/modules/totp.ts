/**
 * RFC 6238 TOTP (Time-based One-Time Password) & 恢复码工具模块
 * 纯 Web Crypto API 实现，兼容 Cloudflare Workers 无额外依赖
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Uint8Array {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[\s=-]/g, '');
  if (!cleaned) return new Uint8Array(0);

  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx < 0) {
      throw new Error('Invalid Base32 character in TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function generateTotpSecret(byteLength = 20): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base32Encode(bytes);
}

export async function generateTotpCode(
  secret: string,
  timestampMs = Date.now(),
  stepSec = 30,
  digits = 6,
): Promise<string> {
  const keyBytes = base32Decode(secret);
  if (keyBytes.length === 0) {
    throw new Error('Empty TOTP secret');
  }

  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const counterBytes = new Uint8Array(8);
  const view = new DataView(counterBytes.buffer);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const hmacBuffer = await crypto.subtle.sign('HMAC', cryptoKey, counterBytes);
  const hmac = new Uint8Array(hmacBuffer);
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

export async function verifyTotpCode(
  secret: string,
  code: string,
  options: { nowMs?: number; window?: number; stepSec?: number; digits?: number } = {},
): Promise<boolean> {
  const normalized = String(code || '').replace(/\s+/g, '');
  const digits = options.digits ?? 6;
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) {
    return false;
  }
  const nowMs = options.nowMs ?? Date.now();
  const window = options.window ?? 1;
  const stepSec = options.stepSec ?? 30;

  try {
    for (let delta = -window; delta <= window; delta++) {
      const candidate = await generateTotpCode(secret, nowMs + delta * stepSec * 1000, stepSec, digits);
      if (constantTimeEqual(candidate, normalized)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function buildOtpAuthUri(secret: string, issuer = 'MiSub', account = 'admin'): string {
  const cleanIssuer = encodeURIComponent(issuer);
  const cleanLabel = `${cleanIssuer}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${cleanLabel}?secret=${encodeURIComponent(secret)}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    let raw = '';
    for (let j = 0; j < 8; j++) {
      raw += RECOVERY_ALPHABET[buf[j] % RECOVERY_ALPHABET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export async function hashRecoveryCode(code: string): Promise<string> {
  const normalized = normalizeRecoveryCode(code);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`misub-2fa-rc:${normalized}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyAndConsumeRecoveryCode(
  hashes: string[] | undefined,
  input: string,
): Promise<{ matched: boolean; remainingHashes: string[] }> {
  const list = Array.isArray(hashes) ? hashes : [];
  const normalized = normalizeRecoveryCode(input);
  if (!normalized || list.length === 0) {
    return { matched: false, remainingHashes: list };
  }
  const targetHash = await hashRecoveryCode(normalized);
  let matchedIdx = -1;
  for (let i = 0; i < list.length; i++) {
    if (constantTimeEqual(String(list[i] || ''), targetHash)) {
      matchedIdx = i;
      break;
    }
  }
  if (matchedIdx < 0) {
    return { matched: false, remainingHashes: list };
  }
  const remainingHashes = list.filter((_, idx) => idx !== matchedIdx);
  return { matched: true, remainingHashes };
}
