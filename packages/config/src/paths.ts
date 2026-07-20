/**
 * Secret-path matching + object walking, shared by seal (CLI) and resolve
 * (Worker). A path is the array of object keys from the root, e.g.
 * ["my-list", "notifications", "discord", "webhookUrl"].
 */
import { SECRET_PATHS } from "./schema.js";

function matchesGlob(path: readonly string[], glob: string): boolean {
  const segs = glob.split(".");
  if (segs.length !== path.length) return false;
  return segs.every((s, i) => s === "*" || s === path[i]);
}

/** Is this path declared secret by the schema's SECRET_PATHS? */
export function isSecretPath(path: readonly string[]): boolean {
  return SECRET_PATHS.some((g) => matchesGlob(path, g));
}

/**
 * Walk every plain-object leaf, calling `visit(path, value, set)` for each
 * STRING value sitting at a secret path. `set` mutates the value in place.
 * (Arrays are descended but their elements aren't treated as secret leaves —
 * no secret field is an array today; revisit if that changes.)
 */
export async function walkSecrets(
  root: unknown,
  visit: (path: string[], value: string, set: (next: string) => void) => void | Promise<void>
): Promise<void> {
  async function recur(node: unknown, path: string[]): Promise<void> {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) await recur(node[i], [...path, String(i)]);
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        const childPath = [...path, key];
        const value = obj[key];
        if (typeof value === "string" && isSecretPath(childPath)) {
          await visit(childPath, value, (next) => {
            obj[key] = next;
          });
        } else if (value && typeof value === "object") {
          await recur(value, childPath);
        }
      }
    }
  }
  await recur(root, []);
}
