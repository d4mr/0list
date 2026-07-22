/**
 * Sealing (CLI side): encrypt plaintext secret values in place, idempotently.
 *
 * "Smart" by design: the caller hands us the parsed config object; we discover
 * what's secret from the schema (SECRET_PATHS) and what's already encrypted
 * from the `enc:v1:` prefix. So the workflow is purely: edit plaintext → seal.
 */
import { encryptValue, importKey, isEncrypted } from "./crypto.js";
import { walkSecrets } from "./paths.js";

export interface SealResult {
  /** Newly encrypted this run. */
  sealed: string[];
  /** Already encrypted, left untouched. */
  alreadySealed: string[];
}

/** Mutates `config` in place, encrypting any plaintext value at a secret path. */
export async function sealConfig(config: unknown, keyEncoded: string): Promise<SealResult> {
  const key = await importKey(keyEncoded);
  const sealed: string[] = [];
  const alreadySealed: string[] = [];
  await walkSecrets(config, async (path, value, set) => {
    const dotted = path.join(".");
    if (isEncrypted(value)) {
      alreadySealed.push(dotted);
      return;
    }
    set(await encryptValue(key, value));
    sealed.push(dotted);
  });
  return { sealed, alreadySealed };
}

/** Secret paths still holding plaintext (would leak if committed). For `check`. */
export async function findUnsealed(config: unknown): Promise<string[]> {
  const out: string[] = [];
  await walkSecrets(config, (path, value) => {
    if (!isEncrypted(value)) out.push(path.join("."));
  });
  return out;
}
