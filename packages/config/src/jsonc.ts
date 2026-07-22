/**
 * JSONC support: the config file (waitlists.jsonc) allows comments + trailing
 * commas so the sending setup can be documented inline. Two needs:
 *
 *   • READ (Worker + CLI): tolerant parse → plain object for schema validation.
 *   • SEAL (CLI): encrypt secret VALUES in place WITHOUT destroying the rest of
 *     the file. We can't parse→mutate→stringify (that drops every comment), so
 *     we edit the raw text surgically with jsonc-parser's modify/applyEdits,
 *     keyed by the JSON path. Everything but the sealed values is byte-identical.
 *
 * jsonc-parser is pure JS (no Node APIs) → safe in both workerd and the CLI.
 */
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { encryptValue, importKey, isEncrypted } from "./crypto.js";
import { walkSecrets } from "./paths.js";
import type { SealResult } from "./seal.js";

/** Tolerant parse (comments + trailing commas) → plain object. Throws on syntax errors. */
export function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const e = errors[0]!;
    throw new Error(`JSONC parse error (code ${e.error}) at offset ${e.offset}`);
  }
  return value;
}

// jsonc-parser JSONPaths use number segments for array indices; walkSecrets
// emits indices as numeric strings, so coerce them back.
function toJsonPath(path: readonly string[]): (string | number)[] {
  return path.map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
}

/**
 * Seal a JSONC config TEXT: encrypt every plaintext value at a secret path,
 * preserving comments, key order, and formatting. Returns the new text plus a
 * report. Idempotent — already-`enc:v1:` values are left alone.
 */
export async function sealText(
  text: string,
  keyEncoded: string
): Promise<{ text: string; result: SealResult }> {
  const key = await importKey(keyEncoded);
  const obj = parseJsonc(text);

  // Collect the secret-path leaves first (reading only); apply edits after.
  const sealed: string[] = [];
  const alreadySealed: string[] = [];
  const pending: { path: string[]; value: string }[] = [];
  await walkSecrets(obj, (path, value) => {
    const dotted = path.join(".");
    if (isEncrypted(value)) {
      alreadySealed.push(dotted);
      return;
    }
    pending.push({ path, value });
  });

  // Apply edits sequentially: each modify() is computed against the CURRENT
  // text (offsets shift as we go), so we re-thread `out` through every edit.
  let out = text;
  for (const { path, value } of pending) {
    const enc = await encryptValue(key, value);
    const edits = modify(out, toJsonPath(path), enc, {});
    out = applyEdits(out, edits);
    sealed.push(path.join("."));
  }

  return { text: out, result: { sealed, alreadySealed } };
}
