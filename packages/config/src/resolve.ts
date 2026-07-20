/**
 * Resolving (Worker side): decrypt all `enc:v1:` values, then validate against
 * the schema. Fail-closed: if the config carries encrypted values but no key is
 * available, we throw rather than silently handing back ciphertext.
 */
import { ConfigFileSchema, type ConfigFile } from "./schema.js";
import { decryptValue, importKey, isEncrypted } from "./crypto.js";

export async function resolveConfig(
  raw: unknown,
  keyEncoded: string | undefined
): Promise<ConfigFile> {
  const clone = structuredClone(raw);
  const key = keyEncoded ? await importKey(keyEncoded) : null;

  async function recur(node: unknown): Promise<void> {
    if (Array.isArray(node)) {
      for (const item of node) await recur(item);
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (isEncrypted(v)) {
          if (!key) {
            throw new Error(
              "config contains encrypted values but CONFIG_SECRET_KEY is not set"
            );
          }
          obj[k] = await decryptValue(key, v);
        } else if (v && typeof v === "object") {
          await recur(v);
        }
      }
    }
  }

  await recur(clone);
  return ConfigFileSchema.parse(clone);
}
