/**
 * Config at ~/.0list/config.json (mode 0600):
 *   { api?, accessClientId?, accessClientSecret?, configKey? }
 *
 * Env overrides: OLIST_API, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET,
 * OLIST_CONFIG_KEY. Default api: http://localhost:8787 (wrangler dev). Point it
 * at your deployment with `0list login --api https://…` or OLIST_API.
 */
import { Effect } from "effect";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

export const CONFIG_PATH = join(homedir(), ".0list", "config.json");
export const DEFAULT_API = "http://localhost:8787";

export interface Config {
  api: string;
  // Cloudflare Access service token. The admin API is behind a Cloudflare
  // Access app; these headers authenticate the CLI at the edge. (Not needed
  // for a local worker, which has no Access in front.)
  accessClientId?: string;
  accessClientSecret?: string;
  // Symmetric key (base64url) used by `config seal`/`check` to encrypt secret
  // config values. The SAME key is set as the Worker's CONFIG_SECRET_KEY.
  configKey?: string;
}

interface ConfigFile {
  api?: string;
  accessClientId?: string;
  accessClientSecret?: string;
  configKey?: string;
}

/** Read config from disk + apply env overrides. Never fails (no file is fine). */
export const loadConfig: Effect.Effect<Config> = Effect.gen(function* () {
  const file = yield* Effect.tryPromise(() => readFile(CONFIG_PATH, "utf8")).pipe(
    Effect.flatMap((raw) => Effect.try(() => JSON.parse(raw) as ConfigFile)),
    Effect.orElseSucceed((): ConfigFile => ({}))
  );
  return {
    api: process.env.OLIST_API || file.api || DEFAULT_API,
    accessClientId: process.env.CF_ACCESS_CLIENT_ID || file.accessClientId,
    accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET || file.accessClientSecret,
    configKey: process.env.OLIST_CONFIG_KEY || file.configKey,
  };
});

/** The raw config file as currently on disk (no env overrides applied). */
export const readConfigFile: Effect.Effect<ConfigFile> = Effect.tryPromise(() =>
  readFile(CONFIG_PATH, "utf8")
).pipe(
  Effect.flatMap((raw) => Effect.try(() => JSON.parse(raw) as ConfigFile)),
  Effect.orElseSucceed((): ConfigFile => ({}))
);

/**
 * Fallback config-key source: walk UP from `startDir` looking for a `.dev.vars`
 * and read `CONFIG_SECRET_KEY` from it. `.dev.vars` always sits at the app root
 * (apps/api/.dev.vars), an ancestor of the config file (apps/api/src/config/…),
 * so this finds it regardless of cwd. Lets `seal` "just work" locally without
 * re-specifying the key the Worker already uses. Never fails (missing file is fine).
 */
export const readDevVarsKey = (startDir: string): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    let dir = startDir;
    for (let i = 0; i < 16; i++) {
      const content = yield* Effect.tryPromise(() => readFile(join(dir, ".dev.vars"), "utf8")).pipe(
        Effect.orElseSucceed(() => "")
      );
      const m = content.match(/^\s*CONFIG_SECRET_KEY\s*=\s*(.*?)\s*$/m);
      if (m) {
        let v = m[1].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (v) return v;
      }
      const parent = dirname(dir);
      if (parent === dir) break; // hit filesystem root
      dir = parent;
    }
    return undefined;
  });

/** Persist config to ~/.0list/config.json with 0600 perms. */
export const saveConfig = (cfg: ConfigFile): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(CONFIG_PATH), { recursive: true });
      await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  });
