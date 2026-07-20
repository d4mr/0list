/**
 * Symmetric value encryption for git-committed config (SOPS-style).
 *
 * A single 256-bit key (the "config key") encrypts individual secret VALUES
 * — never the whole file — so the config stays human-readable in git: keys
 * and structure are plaintext, only secret values are ciphertext. The runtime
 * (Worker) decrypts on load; the CLI (`0list config seal`) encrypts.
 *
 * AES-256-GCM via WebCrypto only — identical in workerd and Bun, no Node-only
 * APIs — so the exact same code runs in the Worker and the CLI.
 *
 * Wire format:  enc:v1:<base64url( iv(12) || ciphertext+gcmTag )>
 * Bump the version tag if the scheme ever changes (decrypt can then branch).
 */

const PREFIX = "enc:v1:";
const IV_LEN = 12; // 96-bit nonce, the GCM standard
const AAD = new TextEncoder().encode("0list-config-v1"); // domain separation

/** True if `v` is one of our encrypted values (cheap prefix check). */
export function isEncrypted(v: unknown): v is string {
  return typeof v === "string" && v.startsWith(PREFIX);
}

// ---- base64url (portable: btoa/atob exist in workerd + Bun) ----
function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generate a fresh config key, base64url-encoded (store this; back it up). */
export function generateKey(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

/** Import a base64url (or base64) 32-byte key into a non-extractable CryptoKey. */
export async function importKey(keyEncoded: string): Promise<CryptoKey> {
  const raw = b64urlDecode(keyEncoded.trim());
  if (raw.length !== 32) {
    throw new Error(`config key must decode to 32 bytes (got ${raw.length})`);
  }
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Encrypt a plaintext string → `enc:v1:...`. */
export async function encryptValue(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: AAD },
    key,
    new TextEncoder().encode(plaintext)
  );
  const ct = new Uint8Array(ctBuf);
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return PREFIX + b64urlEncode(out);
}

/** Decrypt an `enc:v1:...` value back to plaintext. Pass-through if not encrypted. */
export async function decryptValue(key: CryptoKey, value: string): Promise<string> {
  if (!isEncrypted(value)) return value;
  const raw = b64urlDecode(value.slice(PREFIX.length));
  const iv = raw.slice(0, IV_LEN);
  const ct = raw.slice(IV_LEN);
  const ptBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: AAD },
    key,
    ct as BufferSource
  );
  return new TextDecoder().decode(ptBuf);
}
