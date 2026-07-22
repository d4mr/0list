/**
 * Per-waitlist config — git-tracked, typed, not in the DB and not a UI.
 *
 * The data lives in `waitlists.jsonc` (JSONC: structure + non-secret values in
 * plaintext, with comments; secret values as `enc:v1:` ciphertext). At runtime
 * we decrypt the secrets with `CONFIG_SECRET_KEY` and validate against the
 * shared schema.
 *
 * Editing: change `waitlists.jsonc` in plaintext, run `0list config seal` to
 * (re)encrypt any secret you touched, commit, deploy. See packages/config.
 */
// Imported as raw text (wrangler Text rule for **/*.jsonc) so comments +
// trailing commas survive to runtime, where parseJsonc tolerantly parses it.
import rawConfigText from "./waitlists.jsonc";
import {
  resolveConfig,
  parseJsonc,
  WaitlistConfigSchema,
  type ConfigFile,
  type WaitlistConfig,
} from "@d4mr/0list-config";
import type { Env } from "../bindings";

// Config is static per deploy, so resolve (decrypt + validate) once and reuse.
// A rejected resolve is NOT cached, so a transient/key issue can be retried.
let cache: Promise<ConfigFile> | null = null;

function load(env: Env): Promise<ConfigFile> {
  if (!cache) {
    cache = resolveConfig(parseJsonc(rawConfigText), env.CONFIG_SECRET_KEY).catch((err) => {
      cache = null;
      throw err;
    });
  }
  return cache;
}

/** Resolved (decrypted) config for a slug. Unknown slugs get the empty default. */
export async function waitlistConfig(env: Env, slug: string): Promise<WaitlistConfig> {
  const all = await load(env);
  return all[slug] ?? WaitlistConfigSchema.parse(undefined);
}
