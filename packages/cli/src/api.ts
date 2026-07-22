/**
 * Admin API client + Cloudflare Access auth-header resolution.
 *
 * HTTP via wrapped `fetch` inside Effect with `redirect: "manual"`, so the
 * Access 302 (to *.cloudflareaccess.com) is detectable — when seen we fail with
 * a CliError telling the user to run `0list login`.
 */
import { Effect } from "effect";
import type { Config } from "./config.js";
import { DEFAULT_API } from "./config.js";
import { cloudflaredToken } from "./cloudflared.js";

/** A user-facing failure: printed plainly (no stack) and exits non-zero. */
export class CliError {
  readonly _tag = "CliError";
  constructor(readonly message: string) {}
}

export const fail = (message: string): Effect.Effect<never, CliError> =>
  Effect.fail(new CliError(message));

/**
 * Resolve the auth headers once per invocation: a static service token if
 * configured, else an SSO token from cloudflared, else nothing (local worker
 * with no Access in front). Memoized per Config instance via a module cache —
 * but since each CLI invocation builds Config once, a simple per-call resolve
 * is equivalent; we cache by api+token identity to avoid re-shelling.
 */
let _accessHeaders: Record<string, string> | null | undefined;

export const accessHeaders = (cfg: Config): Effect.Effect<Record<string, string>> =>
  Effect.gen(function* () {
    if (_accessHeaders !== undefined) return _accessHeaders ?? {};
    const api = cfg.api || DEFAULT_API;
    if (cfg.accessClientId && cfg.accessClientSecret) {
      _accessHeaders = {
        "CF-Access-Client-Id": cfg.accessClientId,
        "CF-Access-Client-Secret": cfg.accessClientSecret,
      };
    } else if (/^https?:\/\/(localhost|127\.0\.0\.1)/.test(api)) {
      _accessHeaders = null; // local worker: no Access in front, no token needed
    } else {
      const tok = yield* cloudflaredToken(api);
      _accessHeaders = tok ? { "cf-access-token": tok } : null;
    }
    return _accessHeaders ?? {};
  });

/** Force the next accessHeaders() call to re-resolve (used after `login`). */
export const resetAccessHeaders = () => {
  _accessHeaders = undefined;
};

export const api = <T = any>(
  cfg: Config,
  method: string,
  path: string,
  body?: unknown
): Effect.Effect<T, CliError> =>
  Effect.gen(function* () {
    const headers = yield* accessHeaders(cfg);
    const res = yield* Effect.tryPromise({
      try: () =>
        fetch(`${cfg.api}${path}`, {
          method,
          redirect: "manual", // so an Access login redirect surfaces as a clear error, not HTML we'd mis-parse
          headers: {
            ...headers,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
      catch: (e) => new CliError(`${method} ${path} → network error: ${e instanceof Error ? e.message : String(e)}`),
    });

    // Cloudflare Access bounces unauthenticated requests with a 302 to its
    // login page before the worker runs. Detect that and explain, rather than
    // failing with an opaque "token rejected".
    const loc = res.headers.get("location") || "";
    if ((res.status === 302 || res.status === 301) && /cloudflareaccess\.com/.test(loc)) {
      return yield* fail(
        `Blocked by Cloudflare Access — not signed in.\n` +
          `  Sign in (opens your browser):  0list login\n` +
          `  Or, for CI/headless, use a service token:\n` +
          `    0list login --access-id <CF-Access-Client-Id> --access-secret <CF-Access-Client-Secret>`
      );
    }

    const text = yield* Effect.promise(() => res.text());
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const m = json?.error?.message || json?.raw || res.statusText;
      return yield* fail(`${method} ${path} → ${res.status}: ${m}`);
    }
    return json as T;
  });

export interface Waitlist {
  id: string;
  slug: string;
  name: string;
  signupCount?: number;
}

export const resolveWaitlist = (cfg: Config, ref: string): Effect.Effect<Waitlist, CliError> =>
  Effect.gen(function* () {
    const { waitlists } = yield* api<{ waitlists: Waitlist[] }>(cfg, "GET", "/api/admin/waitlists");
    const found = waitlists.find((w) => w.slug === ref || w.id === ref);
    if (!found) {
      return yield* fail(
        `No waitlist matching "${ref}". Available: ${
          waitlists.map((w) => w.slug).join(", ") || "(none)"
        }`
      );
    }
    return found;
  });
