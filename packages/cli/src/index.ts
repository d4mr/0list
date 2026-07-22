#!/usr/bin/env bun
/**
 * 0list — a gh-style CLI for driving the waitlist admin API, built on @effect/cli.
 *
 * The admin API is behind a Cloudflare Access app. `login` does a browser SSO
 * (via cloudflared) — same identity as the dashboard — and the cached token is
 * used automatically. For CI/headless, a static Access service token works too
 * (--access-id/--access-secret or CF_ACCESS_CLIENT_ID/SECRET env). The headline
 * command is `send`: an idempotent, re-runnable campaign blast that loops
 * batches until every eligible recipient has been emailed, backing off on
 * rate/daily limits.
 *
 * <waitlist> is a slug (e.g. "acme") or a waitlist id.
 */
import { Args, Command, Options, Prompt } from "@effect/cli";
import { BunContext, BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Option } from "effect";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { generateKey, sealText, findUnsealed, parseJsonc } from "@d4mr/0list-config";

import { api, CliError, fail, resetAccessHeaders } from "./api.js";
import { cloudflaredLogin } from "./cloudflared.js";
import {
  CONFIG_PATH,
  DEFAULT_API,
  loadConfig,
  readConfigFile,
  readDevVarsKey,
  saveConfig,
} from "./config.js";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------- tiny ansi ----------
const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

const readStdin = (): Effect.Effect<string, CliError> =>
  Effect.tryPromise({
    try: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    catch: (e) => new CliError(`Failed to read stdin: ${e instanceof Error ? e.message : String(e)}`),
  });

const readBodyFile = (path: string): Effect.Effect<string, CliError> =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (e) => new CliError(`Failed to read ${path}: ${e instanceof Error ? e.message : String(e)}`),
  });

// ---------- shared args / options ----------
const apiOption = Options.text("api").pipe(
  Options.withDescription("Admin API base URL (default http://localhost:8787)"),
  Options.optional
);

// =========================================================================
// login
// =========================================================================
const loginAccessId = Options.text("access-id").pipe(
  Options.withDescription("Cloudflare Access service-token Client Id (CI/headless)"),
  Options.optional
);
const loginAccessSecret = Options.text("access-secret").pipe(
  Options.withDescription("Cloudflare Access service-token Client Secret (CI/headless)"),
  Options.optional
);

const loginCommand = Command.make(
  "login",
  { api: apiOption, accessId: loginAccessId, accessSecret: loginAccessSecret },
  ({ api: apiOpt, accessId, accessSecret }) =>
    Effect.gen(function* () {
      const cfg = yield* loadConfig;
      const apiUrl = Option.getOrElse(apiOpt, () => cfg.api || DEFAULT_API);
      const accessClientId = Option.getOrElse(accessId, () => cfg.accessClientId);
      const accessClientSecret = Option.getOrElse(accessSecret, () => cfg.accessClientSecret);

      let next: { api: string; accessClientId?: string; accessClientSecret?: string };
      if (accessClientId && accessClientSecret) {
        // Headless / CI: a static Cloudflare Access service token.
        next = { api: apiUrl, accessClientId, accessClientSecret };
      } else {
        // Interactive: browser SSO via cloudflared (same identity as the
        // dashboard). cloudflared caches the token; we read it per request.
        yield* Console.log(c.dim("Opening your browser to sign in via Cloudflare Access…"));
        const ok = yield* cloudflaredLogin(apiUrl);
        if (!ok) {
          return yield* fail(
            "cloudflared sign-in failed.\n" +
              "  Install it:  brew install cloudflared   (or https://github.com/cloudflare/cloudflared)\n" +
              "  Or use a service token:  login --access-id <id> --access-secret <secret>"
          );
        }
        next = { api: apiUrl };
      }

      yield* saveConfig(next).pipe(Effect.mapError((e) => new CliError(e.message)));
      resetAccessHeaders(); // re-resolve with the fresh login
      const me = yield* api<{ authenticated: boolean; user?: { email: string | null } }>(
        { api: apiUrl, accessClientId, accessClientSecret },
        "GET",
        "/api/admin/auth"
      );
      if (!me.authenticated) return yield* fail("Signed in, but the API did not authorize you.");
      yield* Console.log(
        c.green("✔ ") + `Signed in as ${c.bold(me.user?.email || "service token")} → ${c.dim(apiUrl)}`
      );
      yield* Console.log(c.dim(`  saved to ${CONFIG_PATH}`));
    })
).pipe(
  Command.withDescription(
    "Sign in via browser SSO (Cloudflare Access, through cloudflared). For " +
      "CI/headless, pass --access-id and --access-secret (a Zero Trust service token)."
  )
);

// =========================================================================
// whoami
// =========================================================================
const whoamiCommand = Command.make("whoami", {}, () =>
  Effect.gen(function* () {
    const cfg = yield* loadConfig;
    const me = yield* api<any>(cfg, "GET", "/api/admin/auth");
    yield* Console.log(JSON.stringify(me, null, 2));
  })
).pipe(Command.withDescription("Show the authenticated identity (GET /api/admin/auth)"));

// =========================================================================
// waitlists
// =========================================================================
const waitlistsCommand = Command.make("waitlists", {}, () =>
  Effect.gen(function* () {
    const cfg = yield* loadConfig;
    const { waitlists } = yield* api<{ waitlists: any[] }>(cfg, "GET", "/api/admin/waitlists");
    for (const w of waitlists) {
      yield* Console.log(
        `${c.bold(String(w.slug).padEnd(16))} ${c.dim(w.id)}  ${w.signupCount ?? "?"} signups`
      );
    }
  })
).pipe(Command.withDescription("List waitlists (slug, id, signup count)"));

// =========================================================================
// campaigns <waitlist>
// =========================================================================
const campaignsCommand = Command.make("campaigns", {}, () =>
  Effect.gen(function* () {
    const cfg = yield* loadConfig;
    const { campaigns } = yield* api<{ campaigns: any[] }>(cfg, "GET", "/api/admin/campaigns");
    if (!campaigns.length) {
      yield* Console.log(c.dim("(no campaigns yet — create one in the dashboard Campaigns section)"));
      return;
    }
    for (const cm of campaigns) {
      const meta = `${cm.kind} · ${cm.trigger} · → ${(cm.lists || []).join(", ")}`;
      yield* Console.log(`  ${c.cyan(String(cm.key).padEnd(18))} ${c.dim("[" + meta + "]")}`);
      yield* Console.log(
        c.dim(
          `    ${cm.name} — sent ${cm.sent ?? 0} · opened ${cm.opened ?? 0} · clicked ${cm.clicked ?? 0}`
        ) + (cm.failed ? c.red(` · failed ${cm.failed}`) : "")
      );
    }
  })
).pipe(Command.withDescription("List campaigns with engagement stats"));

// =========================================================================
// send <campaignKey> [...]
// =========================================================================
const campaignKeyArg = Args.text({ name: "campaignKey" }).pipe(
  Args.withDescription("The campaign key to send")
);
const sendEmail = Options.text("email").pipe(
  Options.withDescription("Single recipient: send only to this email address"),
  Options.optional
);
const sendSignupId = Options.text("signup-id").pipe(
  Options.withDescription("Single recipient: send only to this signup id"),
  Options.optional
);
const sendBatch = Options.integer("batch").pipe(
  Options.withDescription("Batch size for backfill, clamped 1–50 (default 20)"),
  Options.withDefault(20)
);
const sendDryRun = Options.boolean("dry-run").pipe(
  Options.withDescription("Preview only — send nothing")
);
const sendYes = Options.boolean("yes").pipe(
  Options.withDescription("Skip the confirmation prompt")
);
const sendTest = Options.boolean("test").pipe(
  Options.withDescription(
    "Test send: deliver to ONE recipient repeatedly, bypassing the already-sent " +
      "guard (nothing recorded). Requires --email or --signup-id and an existing signup."
  )
);

const sendCommand = Command.make(
  "send",
  {
    campaignKey: campaignKeyArg,
    email: sendEmail,
    signupId: sendSignupId,
    batch: sendBatch,
    dryRun: sendDryRun,
    yes: sendYes,
    test: sendTest,
  },
  ({ campaignKey: key, email, signupId, batch: batchRaw, dryRun, yes, test }) =>
    Effect.gen(function* () {
      const cfg = yield* loadConfig;
      const batch = Math.max(1, Math.min(50, batchRaw));
      const base = `/api/admin/campaigns/${encodeURIComponent(key)}/send`;

      // --- Single recipient: --email <addr> or --signup-id <id>. The server
      // locates them across the campaign's lists; idempotent (a no-op if they
      // already got this campaign). ---
      const emailFlag = Option.getOrUndefined(email);
      const signupIdFlag = Option.getOrUndefined(signupId);
      if (test && !emailFlag && !signupIdFlag) {
        yield* Console.log(
          c.red("✖ ") + "--test needs a single recipient. Pass --email <addr> or --signup-id <id>."
        );
        return;
      }
      if (emailFlag || signupIdFlag) {
        const target = emailFlag ? { email: emailFlag } : { signupId: signupIdFlag };
        const label = emailFlag || `signup ${signupIdFlag}`;
        const verb = test ? "Test-sent" : "Sent";
        if (dryRun) {
          const r = yield* api<any>(cfg, "POST", base, { ...target, dryRun: true });
          if (r.target)
            yield* Console.log(
              `Would ${test ? "test-send" : "send"} ${c.bold(key)} to ${c.bold(`#${r.target.position} ${r.target.email}`)} ${c.dim("(dry run)")}`
            );
          else yield* Console.log(c.yellow(`No matching recipient for ${label}.`));
          return;
        }
        const r = yield* api<any>(cfg, "POST", base, test ? { ...target, test: true } : target);
        const o = r.outcome || {};
        if (r.sent)
          yield* Console.log(
            c.green("✔ ") +
              `${verb} ${c.bold(key)} to ${label}.` +
              (test ? c.dim(" (nothing recorded — re-run freely)") : "")
          );
        else if (r.skipped)
          yield* Console.log(
            c.yellow("• ") + `Skipped ${label} — ${o.reason || "already sent / opted out"}.`
          );
        else yield* Console.log(c.red("✖ ") + `Failed ${label}: ${o.error || "unknown error"}`);
        return;
      }

      // Always preview first.
      const preview = yield* api<any>(cfg, "POST", base, { limit: batch, dryRun: true });
      const remaining = preview.remaining ?? 0;
      if (preview.missingLists?.length) {
        yield* Console.log(
          c.yellow(`  ⚠ unknown list(s): ${preview.missingLists.join(", ")} (no such waitlist)`)
        );
      }
      yield* Console.log(`${c.bold(key)}: ${c.yellow(String(remaining))} recipient(s) pending.`);
      if (preview.sample?.length) {
        yield* Console.log(
          c.dim(
            "  e.g. " +
              preview.sample
                .map((s: any) => `#${s.position} ${s.email}`)
                .slice(0, 5)
                .join(", ")
          )
        );
      }

      if (dryRun) {
        yield* Console.log(c.dim("(dry run — nothing sent)"));
        return;
      }
      if (remaining === 0) {
        yield* Console.log(c.green("✔ Nothing to send. Everyone's covered."));
        return;
      }
      if (!yes) {
        const ok = yield* Prompt.run(
          Prompt.confirm({
            message: `Send to ${remaining} recipient(s) in batches of ${batch}?`,
            initial: false,
          })
        );
        if (!ok) {
          yield* Console.log(c.dim("Aborted."));
          return;
        }
      }

      let totalSent = 0;
      let totalFailed = 0;
      let totalSkipped = 0;
      let backoffs = 0;
      const errorsSeen: any[] = [];

      // Loop until drained. Safe to interrupt + re-run: idempotent server-side.
      for (;;) {
        const r = yield* api<any>(cfg, "POST", base, { limit: batch });
        totalSent += r.sent;
        totalFailed += r.failed;
        totalSkipped += r.skipped;
        if (r.errors?.length) errorsSeen.push(...r.errors);

        process.stdout.write(
          `\r  sent ${c.green(String(totalSent))} · skipped ${totalSkipped} · ` +
            `failed ${totalFailed} · ${c.dim(r.remaining + " left")}      `
        );

        // Global config/payload error (unverified domain, broken template, …):
        // every remaining send fails identically. Stop and tell the operator —
        // backing off won't help; they must fix it, then re-run (idempotent).
        if (r.fatal) {
          yield* Console.log("\n" + c.red(`Stopped: ${r.fatal}`));
          yield* Console.log(
            c.dim(
              "  Fix the above (e.g. verify the sending domain) and re-run — already-sent recipients are skipped."
            )
          );
          break;
        }

        if (r.rateLimited) {
          backoffs++;
          if (backoffs > 10) {
            yield* Console.log(
              "\n" + c.red("Hit the rate/daily limit repeatedly — stopping. Re-run later to resume.")
            );
            break;
          }
          const wait = Math.min(60, 10 * backoffs);
          process.stdout.write(c.yellow(`\n  rate/quota limit — backing off ${wait}s…\n`));
          yield* sleep(wait * 1000);
          continue;
        }

        if (r.remaining <= 0) break;
        // No forward progress (all hard failures) — stop to avoid spinning.
        if (r.sent === 0 && r.skipped === 0) {
          yield* Console.log("\n" + c.red("No progress this batch — stopping."));
          break;
        }
        yield* sleep(400); // gentle pacing between batches
      }

      yield* Console.log(
        "\n" + c.green("✔ ") + `Done. sent ${totalSent}, skipped ${totalSkipped}, failed ${totalFailed}.`
      );
      if (errorsSeen.length) {
        yield* Console.log(c.red("  errors (sample):"));
        for (const e of errorsSeen.slice(0, 10))
          yield* Console.log(c.dim(`    #${e.position}: ${e.error}`));
      }
    })
).pipe(
  Command.withDescription(
    "Send/backfill a campaign (idempotent, re-runnable). With --email or " +
      "--signup-id, sends to a single recipient; otherwise loops batches until drained."
  )
);

// =========================================================================
// messages <campaignKey> [--limit <n>]
// =========================================================================
const messagesKeyArg = Args.text({ name: "campaignKey" }).pipe(
  Args.withDescription("Campaign key to show the delivery log for")
);
const messagesLimit = Options.integer("limit").pipe(
  Options.withDescription("Max rows to fetch (default 30)"),
  Options.withDefault(30)
);

const messagesCommand = Command.make(
  "messages",
  { campaignKey: messagesKeyArg, limit: messagesLimit },
  ({ campaignKey: key, limit }) =>
    Effect.gen(function* () {
      const cfg = yield* loadConfig;
      const { messages } = yield* api<{ messages: any[] }>(
        cfg,
        "GET",
        `/api/admin/campaigns/${encodeURIComponent(key)}/messages?limit=${limit}`
      );
      if (!messages.length) {
        yield* Console.log(c.dim("(no sends yet for this campaign)"));
        return;
      }
      for (const m of messages) {
        const flags = [
          m.status === "sent"
            ? c.green("sent")
            : m.status === "failed"
              ? c.red("failed")
              : c.dim(m.status),
          m.firstOpenedAt ? c.cyan("opened") : "",
          m.firstClickedAt ? c.cyan("clicked") : "",
        ]
          .filter(Boolean)
          .join(" ");
        yield* Console.log(
          `${c.dim("#" + (m.position ?? "?"))} ${(m.toEmail || "").padEnd(28)} ${
            (m.list || "").padEnd(10)
          } ${flags}`
        );
      }
    })
).pipe(Command.withDescription("Per-recipient delivery log for a campaign (opens/clicks)"));

// =========================================================================
// config <keygen|seal|check> — encrypted per-waitlist config (SOPS-style)
// =========================================================================
const configFileOption = Options.text("file").pipe(
  Options.withDescription("Config file path (default apps/api/src/config/waitlists.jsonc)"),
  Options.withDefault("apps/api/src/config/waitlists.jsonc")
);

const readJsonConfig = (file: string) =>
  Effect.gen(function* () {
    const path = resolve(process.cwd(), file);
    const text = yield* Effect.tryPromise({
      try: () => readFile(path, "utf8"),
      catch: (e) => new CliError(`Failed to read ${path}: ${errMsg(e)}`),
    });
    // Tolerant JSONC parse (comments + trailing commas).
    const obj = yield* Effect.try({
      try: () => parseJsonc(text),
      catch: (e) => new CliError(`${path} is not valid JSONC: ${errMsg(e)}`),
    });
    return { path, text, obj };
  });

const configKeygenForce = Options.boolean("force").pipe(
  Options.withDescription("Overwrite an existing key (DANGER: orphans every existing enc:v1: value)")
);
const configKeygenCommand = Command.make("keygen", { force: configKeygenForce }, ({ force }) =>
  Effect.gen(function* () {
    const file = yield* readConfigFile;
    if (file.configKey && !force) {
      return yield* fail(
        "A config key already exists in ~/.0list/config.json.\n" +
          "  Regenerating makes every existing enc:v1: value undecryptable. Use --force only if you mean it."
      );
    }
    const key = generateKey();
    yield* saveConfig({ ...file, configKey: key }).pipe(Effect.mapError((e) => new CliError(e.message)));
    yield* Console.log(c.green("✔ ") + "Generated a config key, saved to " + c.dim(CONFIG_PATH));
    yield* Console.log("");
    yield* Console.log("  " + c.bold("CONFIG_SECRET_KEY=") + key);
    yield* Console.log("");
    yield* Console.log(
      c.yellow("  Back this up in your password manager. ") +
        c.dim("Cloudflare secrets are write-only — lose this key and you can't decrypt or re-seal config.")
    );
    yield* Console.log(c.dim("  Local dev:  add the line above to apps/api/.dev.vars"));
    yield* Console.log(c.dim("  Production: npx wrangler secret put CONFIG_SECRET_KEY   (paste the value)"));
  })
).pipe(
  Command.withDescription(
    "Generate the config encryption key (stored locally; set the same value as the Worker's CONFIG_SECRET_KEY)"
  )
);

const configSealCommand = Command.make("seal", { file: configFileOption }, ({ file }) =>
  Effect.gen(function* () {
    const cfg = yield* loadConfig;
    const { path, text } = yield* readJsonConfig(file);
    // Key precedence: OLIST_CONFIG_KEY / ~/.0list config (both via loadConfig),
    // then CONFIG_SECRET_KEY from the app's .dev.vars (the Worker's own key).
    const key = cfg.configKey ?? (yield* readDevVarsKey(dirname(path)));
    if (!key) {
      return yield* fail(
        "No config key found. Run `0list config keygen`, set OLIST_CONFIG_KEY, " +
          "or put CONFIG_SECRET_KEY in apps/api/.dev.vars."
      );
    }
    const { text: sealedText, result } = yield* Effect.tryPromise({
      try: () => sealText(text, key),
      catch: (e) => new CliError(`Sealing failed: ${errMsg(e)}`),
    });
    if (result.sealed.length === 0) {
      yield* Console.log(
        c.green("✔ ") + `Nothing to seal — ${result.alreadySealed.length} secret(s) already encrypted.`
      );
      return;
    }
    // Comment-preserving write: only the secret VALUES changed; comments,
    // ordering, and formatting are byte-identical otherwise.
    yield* Effect.tryPromise({
      try: () => writeFile(path, sealedText),
      catch: (e) => new CliError(`Failed to write ${path}: ${errMsg(e)}`),
    });
    yield* Console.log(c.green("✔ ") + `Sealed ${result.sealed.length} secret(s):`);
    for (const p of result.sealed) yield* Console.log(c.dim("    " + p));
    if (result.alreadySealed.length > 0) {
      yield* Console.log(c.dim(`  (${result.alreadySealed.length} already sealed)`));
    }
  })
).pipe(
  Command.withDescription("Encrypt any plaintext secrets in the config file, in place (idempotent)")
);

const configCheckCommand = Command.make("check", { file: configFileOption }, ({ file }) =>
  Effect.gen(function* () {
    const { obj } = yield* readJsonConfig(file);
    const unsealed = yield* Effect.promise(() => findUnsealed(obj));
    if (unsealed.length === 0) {
      yield* Console.log(c.green("✔ ") + "All secrets are encrypted.");
      return;
    }
    yield* Console.log(
      c.red("✖ ") + `${unsealed.length} secret(s) still in plaintext — run \`0list config seal\`:`
    );
    for (const p of unsealed) yield* Console.log(c.red("    " + p));
    yield* Effect.sync(() => {
      process.exitCode = 1;
    });
  })
).pipe(
  Command.withDescription("Fail if any secret-path value is still plaintext (good as a pre-commit guard)")
);

const configCommand = Command.make("config", {}, () =>
  fail("Usage: config <keygen|seal|check>. See `0list config --help`.")
).pipe(
  Command.withDescription("Manage encrypted per-waitlist config (config/waitlists.json)"),
  Command.withSubcommands([configKeygenCommand, configSealCommand, configCheckCommand])
);

// =========================================================================
// reserve — manually assign a reserved position to an email
// =========================================================================
// Waitlists can hold back the first N positions (waitlist.reservedPositions) for
// hand-assignment — early access, numbered drops, friends & family. This claims
// one of those slots for a specific email (fires the welcome campaign + notifications).
const reserveWaitlistArg = Args.text({ name: "waitlist" }).pipe(
  Args.withDescription("Waitlist slug (e.g. acme) or id")
);
const reserveEmailArg = Args.text({ name: "email" }).pipe(
  Args.withDescription("Email to assign the reserved position to")
);
const reservePosition = Options.integer("position").pipe(
  Options.withDescription("Position to assign (e.g. 7 for #007) — should be within the reserved band")
);
const reserveStatus = Options.text("status").pipe(
  Options.withDescription("Status: confirmed | invited | pending (default confirmed)"),
  Options.withDefault("confirmed")
);
const reserveField = Options.text("field").pipe(
  Options.withDescription(
    'Custom field as key=value (repeatable), e.g. --field name="Ada Lovelace" --field company="Analytical"'
  ),
  Options.repeated
);
const reserveSkipWelcome = Options.boolean("skip-welcome").pipe(
  Options.withDescription("Do not send the welcome campaign")
);
const reserveSkipNotify = Options.boolean("skip-notify").pipe(
  Options.withDescription("Do not fire the operator (Discord/admin) notification")
);
const reserveYes = Options.boolean("yes").pipe(
  Options.withDescription("Skip the confirmation prompt")
);

const reserveAssignCommand = Command.make(
  "assign",
  {
    waitlist: reserveWaitlistArg,
    email: reserveEmailArg,
    position: reservePosition,
    status: reserveStatus,
    field: reserveField,
    skipWelcome: reserveSkipWelcome,
    skipNotify: reserveSkipNotify,
    yes: reserveYes,
  },
  ({ waitlist, email, position, status, field, skipWelcome, skipNotify, yes }) =>
    Effect.gen(function* () {
      const cfg = yield* loadConfig;
      const pnum = `#${String(position).padStart(3, "0")}`;

      // Parse repeated --field key=value into customData (e.g. name, company).
      const customData: Record<string, string> = {};
      for (const entry of field) {
        const i = entry.indexOf("=");
        if (i < 0) return yield* fail(`Bad --field "${entry}" (expected key=value).`);
        customData[entry.slice(0, i).trim()] = entry.slice(i + 1).trim();
      }
      const fieldSummary = Object.entries(customData)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");

      if (!yes) {
        const ok = yield* Prompt.confirm({
          message: `Assign position ${pnum} to ${email}${
            fieldSummary ? ` (${fieldSummary})` : ""
          } on "${waitlist}"${skipWelcome ? "" : ", sending the welcome campaign"}?`,
        });
        if (!ok) {
          yield* Console.log(c.yellow("Aborted."));
          return;
        }
      }

      const path = `/api/admin/waitlists/${encodeURIComponent(waitlist)}/reserved`;
      const r = yield* api<any>(cfg, "POST", path, {
        email,
        position,
        status,
        customData,
        sendWelcome: !skipWelcome,
        notify: !skipNotify,
      });

      const s = r.signup;
      yield* Console.log(
        c.green("✔ ") +
          `Position #${String(s.position).padStart(3, "0")} → ${c.bold(s.email)} ${c.dim(
            `(${s.status})`
          )}`
      );
      const fired = Object.entries(r.hooks || {})
        .filter(([, v]) => v)
        .map(([k]) => k);
      yield* Console.log(c.dim(`  fired: ${fired.length ? fired.join(", ") : "none"}`));
      if (r.withinReserved === false)
        yield* Console.log(
          c.yellow(`  note: #${s.position} is outside the reserved band ("${waitlist}").`)
        );
    })
).pipe(
  Command.withDescription(
    "Assign a reserved position to an email — fires the welcome campaign + notifications"
  )
);

const reserveCommand = Command.make("reserve", {}, () =>
  fail("Usage: reserve assign <waitlist> <email> --position N. See `0list reserve assign --help`.")
).pipe(
  Command.withDescription("Assign reserved positions to specific emails"),
  Command.withSubcommands([reserveAssignCommand])
);

// =========================================================================
// root
// =========================================================================
const command = Command.make("0list", {}, () =>
  Console.log("0list — waitlist admin CLI. Run `0list --help` for commands.")
).pipe(
  Command.withDescription(
    "0list — waitlist admin CLI.\n\n" +
      "The admin API is behind Cloudflare Access; run `0list login` first.\n" +
      "Env: OLIST_API, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET override config."
  ),
  Command.withSubcommands([
    loginCommand,
    whoamiCommand,
    waitlistsCommand,
    campaignsCommand,
    sendCommand,
    messagesCommand,
    reserveCommand,
    configCommand,
  ])
);

const cli = Command.run(command, {
  name: "0list",
  version: "0.1.0",
});

// Render CliError messages plainly (no Effect failure stack), exit non-zero.
const program = cli(process.argv).pipe(
  Effect.catchIf(
    (e): e is CliError => e instanceof CliError,
    (e) =>
      Effect.sync(() => {
        console.error(c.red("✖ ") + e.message);
        process.exitCode = 1;
      })
  )
);

program.pipe(Effect.provide(BunContext.layer), BunRuntime.runMain);
