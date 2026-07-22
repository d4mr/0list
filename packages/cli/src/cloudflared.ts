/**
 * Cloudflare Access (interactive SSO via cloudflared).
 *
 * The admin API sits behind a CF Access app. `cloudflared access login` does a
 * browser SSO and caches a short-lived token; `cloudflared access token`
 * returns it. We send that token as the `cf-access-token` header. (Headless/CI
 * uses a static service token instead — see auth.ts.)
 *
 * Point cloudflared at a path the Access app actually guards. The app matches
 * /api/admin/* sub-paths (not the bare /api/admin), so we use /api/admin/auth,
 * which reliably returns the Access redirect cloudflared needs to discover the
 * app. The cached token is per-app, so it's valid for all /api/admin/* calls.
 */
import { Effect } from "effect";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const accessAppUrl = (api: string) => `${api}/api/admin/auth`;

/** Interactive browser SSO. Resolves true on success, false if it failed or
 * cloudflared isn't installed. Inherits stdio so the user sees cloudflared. */
export const cloudflaredLogin = (api: string): Effect.Effect<boolean> =>
  Effect.async<boolean>((resume) => {
    const p = spawn("cloudflared", ["access", "login", accessAppUrl(api)], { stdio: "inherit" });
    p.on("error", () => resume(Effect.succeed(false))); // cloudflared not installed
    p.on("close", (code) => resume(Effect.succeed(code === 0)));
  });

/** Read the cached SSO token. Returns null if not installed / not logged in /
 * not a valid JWT. */
export const cloudflaredToken = (api: string): Effect.Effect<string | null> =>
  Effect.tryPromise(() =>
    execFileP("cloudflared", ["access", "token", `--app=${accessAppUrl(api)}`], {
      timeout: 10_000,
    })
  ).pipe(
    Effect.map(({ stdout }) => {
      const t = stdout.trim();
      // cloudflared prints the JWT on success, or a "please login" notice if not.
      return t && t.split(".").length === 3 ? t : null;
    }),
    Effect.orElseSucceed(() => null) // not installed, or no cached login
  );
