export const KDF_ALGORITHM = "pbkdf2-sha256" as const;
export const KDF_ITERATIONS = 100_000;
export const KDF_KEY_BYTES = 32;
export const KDF_SALT_BYTES = 16;

const MIN_CREDENTIALS_KEY_LENGTH = 32;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunkSize = 32768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    for (let i = 0; i < slice.length; i += 1) {
      bin += String.fromCharCode(slice[i] ?? 0);
    }
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function generateRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

/**
 * Constant-time string comparison using fixed-length SHA-256 digests
 * so neither content nor length differences leak through timing.
 */
export async function timingSafeEqualStrings(
  a: string,
  b: string,
): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return constantTimeEqualBytes(hashA, hashB);
}

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 10) return "****";
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

/**
 * Sanitize error strings so bot tokens, bearer secrets, or raw credentials never enter logs/DB.
 */
export function sanitizeSensitiveMessage(
  message: string,
  extraSecrets: Array<string | null | undefined> = [],
): string {
  let cleaned = message;
  for (const secret of extraSecrets) {
    if (secret && secret.trim().length > 0) {
      cleaned = cleaned.replaceAll(secret.trim(), "[REDACTED]");
    }
  }
  cleaned = cleaned.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]");
  cleaned = cleaned.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  return cleaned.slice(0, 300);
}

async function deriveAesGcmKey(credentialsKey: string | undefined): Promise<CryptoKey> {
  const seed = credentialsKey?.trim();
  if (!seed || seed.length < MIN_CREDENTIALS_KEY_LENGTH) {
    throw new Error(
      `NEXBOT_CREDENTIALS_KEY 未配置或长度不足 ${MIN_CREDENTIALS_KEY_LENGTH} 字符，拒绝明文或弱密钥存储凭据。`,
    );
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`nexbot-credentials-key-v1:${seed}`),
  );
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptCredential(
  credentialsKey: string | undefined,
  plaintext: string,
): Promise<string> {
  const key = await deriveAesGcmKey(credentialsKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return `v2:${bytesToBase64(iv)}:${bytesToBase64(cipher)}`;
}

export async function decryptCredential(
  credentialsKey: string | undefined,
  encoded: string | null | undefined,
): Promise<string | null> {
  if (!encoded || !encoded.startsWith("v2:")) return null;
  const parts = encoded.split(":");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  try {
    const key = await deriveAesGcmKey(credentialsKey);
    const iv = base64ToBytes(parts[1]);
    const cipher = base64ToBytes(parts[2]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipher as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  return base64ToBytes(b64);
}

export async function signHmacSha256Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyHmacSha256Hex(
  secret: string,
  payload: string,
  expectedHex: string,
): Promise<boolean> {
  const computed = await signHmacSha256Hex(secret, payload);
  return timingSafeEqualStrings(computed, expectedHex.trim().toLowerCase());
}
