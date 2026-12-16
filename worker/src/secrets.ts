/**
 * Encryption at rest for per-user secrets (the OpenRouter API key).
 *
 * AES-256-GCM under a key derived with HKDF from the Worker secret KEY_ENCRYPTION_KEY and the
 * user id, so a ciphertext only decrypts for the user it was stored for. `v` names the Worker
 * secret generation the record was sealed with, so the secret can be rotated by adding a new
 * generation and re-sealing records as they are read.
 */

export const SEAL_VERSION = 1;

export interface Sealed {
  v: number;
  iv: string;
  ct: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** True when the Worker secret is present and long enough to derive keys from. */
export function sealingConfigured(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.trim().length >= 32;
}

async function deriveKey(secret: string, context: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret.trim()), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("doremote/seal/v1"), info: encoder.encode(context) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** `context` binds the ciphertext to its owner and purpose, e.g. `openrouter:<user id>`. */
export async function seal(secret: string, context: string, plaintext: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(secret, context);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    key,
    encoder.encode(plaintext),
  );
  return { v: SEAL_VERSION, iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) };
}

/** Returns null when the record cannot be opened (wrong secret, wrong owner, tampered). */
export async function unseal(secret: string, context: string, sealed: Sealed): Promise<string | null> {
  if (sealed.v !== SEAL_VERSION) return null;
  try {
    const key = await deriveKey(secret, context);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encoder.encode(context) },
      key,
      fromBase64(sealed.ct),
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
