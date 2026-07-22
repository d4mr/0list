// Email transport layer.
//
// Both send paths (transactional in ./send.ts and campaigns in ./mailer.ts)
// funnel through `sendMail()`, which sends over a per-list failover CHAIN:
//
//   • "cloudflare" — the native `send_email` binding (env.EMAIL). Warmed,
//     reputable IPs, DKIM-aligned for your domain, best error/bounce visibility.
//     The workhorse. Only rate/daily limited — which is what failover is for.
//   • "smtp"       — Google Workspace SMTP relay (worker-mailer). Separate 10k/
//     day quota; authenticate as a DEDICATED mailbox, never a person's account.
//   • "gmail"      — Gmail REST API (OAuth refresh token). Last resort; counts
//     against the sender mailbox's personal limit, so keep it last.
//
// The chain + credentials come from the SCOPED, ENCRYPTED config
// (waitlists.json → transport, sealed with CONFIG_SECRET_KEY) — NOT from global
// env vars. The Cloudflare `EMAIL` binding is the one exception (it's a Worker
// binding, not a secret, so it stays in wrangler). Each transport maps its
// provider errors onto the same `E_*` vocabulary the Cloudflare binding uses,
// so the batch-control logic in api/admin.ts (THROTTLE → back off and resume;
// FATAL → stop; recipient → skip one) works regardless of which one sent.
//
// FAILOVER (transport.failover, default on): when a transport fails with an
// error that proves the message was NOT accepted — throttle, daily quota, 5xx,
// or auth/sender — sendMail() retries the SAME message on the next configured
// transport in the chain. It deliberately does NOT fail over on ambiguous
// errors (no code) or payload/recipient errors: the former risks a double-send,
// the latter would just fail identically. A short in-isolate cooldown
// deprioritizes a throttled transport so a whole batch doesn't re-hammer it.

import type { Transport } from "@d4mr/0list-config";
import type { Env, EmailAddress } from "../bindings";
import { sendViaGmailApi } from "./gmail-api";
import { sendViaSmtp } from "./smtp";

export type EmailChannel = "cloudflare" | "smtp" | "gmail";

// Shape shared by every transport. Mirrors EmailSendBinding.send()'s argument
// so the Cloudflare path is a straight pass-through.
export interface OutboundMessage {
  to: string | string[];
  from: string | EmailAddress;
  subject: string;
  html: string;
  text: string;
  replyTo?: string | EmailAddress;
  headers?: Record<string, string>;
}

/**
 * Baseline "can we send at all" check for the dashboard flag and pre-send
 * guards. The Cloudflare binding + a From address is the universal floor; the
 * SMTP/Gmail failover transports are additive (configured per-list in
 * transport config). A list could in principle run smtp/gmail-only, but for
 * most deployments the CF binding is always present, so this is the right cheap gate.
 */
export function isEmailConfigured(env: Env): boolean {
  return !!(env.EMAIL && env.EMAIL_FROM);
}

// Errors that mean "the provider did not accept this message" AND that a
// different transport could plausibly get past. Failing over on these is safe
// (no double-send) and useful. Everything else — E_VALIDATION_ERROR (the next
// transport rejects the same payload), recipient errors (bad/suppressed
// address), or an ambiguous error with no code (might have sent) — is NOT
// failed over.
const FAILOVER_ELIGIBLE_CODES = new Set([
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_SENDER_NOT_VERIFIED",
]);

// A transport is attempted only when its credentials exist: cloudflare needs
// the EMAIL Worker binding; smtp/gmail need their config blocks.
function channelAvailable(env: Env, transport: Transport, c: EmailChannel): boolean {
  if (c === "cloudflare") return !!env.EMAIL;
  if (c === "smtp") return !!transport.smtp;
  if (c === "gmail") return !!transport.gmail;
  return false;
}

async function sendViaChannel(
  env: Env,
  transport: Transport,
  c: EmailChannel,
  msg: OutboundMessage
): Promise<{ messageId?: string }> {
  if (c === "cloudflare") {
    if (!env.EMAIL) {
      const err = new Error("EMAIL binding not configured");
      (err as { code?: string }).code = "E_VALIDATION_ERROR";
      throw err;
    }
    return env.EMAIL.send(msg);
  }
  if (c === "smtp") return sendViaSmtp(transport.smtp!, msg);
  return sendViaGmailApi(transport.gmail!, msg);
}

// In-isolate cooldown: when a transport throttles, deprioritize it for a while
// so a 300-message batch doesn't retry the known-throttled primary 300 times.
// Workers reuse an isolate across requests, so this persists batch-to-batch
// within an instance; it's a best-effort optimization, not correctness.
const cooldownUntil = new Map<EmailChannel, number>();

/** Test-only: clear the in-isolate throttle cooldowns so unit tests stay isolated. */
export function _resetCooldownsForTest(): void {
  cooldownUntil.clear();
}

function isCooling(c: EmailChannel): boolean {
  const until = cooldownUntil.get(c);
  return until !== undefined && until > Date.now();
}

function markCooldown(c: EmailChannel, code: string): void {
  // Daily quota won't clear for a long time; rate/transient/auth re-probe sooner.
  const ms = code === "E_DAILY_LIMIT_EXCEEDED" ? 30 * 60_000 : 60_000;
  cooldownUntil.set(c, Date.now() + ms);
}

/**
 * Send one message over the list's transport chain, with automatic failover.
 * `env` carries the Cloudflare EMAIL binding; `transport` is the resolved
 * (decrypted) per-list transport config. Returns the provider message id when
 * available. Throws on failure — with a `.code` set to an `E_*` string when we
 * can infer one, so the caller's classification logic is transport-agnostic.
 *
 * The error surfaced is always the LAST attempt's, so the batch loop sees a
 * real terminal state (e.g. every transport throttled → it backs off + resumes).
 */
export async function sendMail(
  env: Env,
  transport: Transport,
  msg: OutboundMessage
): Promise<{ messageId?: string }> {
  // The chain: configured order, filtered to transports with credentials.
  let chain = transport.order.filter((c) => channelAvailable(env, transport, c));
  // Implicit safety net: if nothing in `order` is usable but the CF binding
  // exists, fall back to it rather than hard-failing.
  if (chain.length === 0 && env.EMAIL) chain = ["cloudflare"];
  if (chain.length === 0) {
    const err = new Error("no email transport configured");
    (err as { code?: string }).code = "E_VALIDATION_ERROR";
    throw err;
  }
  // failover off → only the primary is tried.
  if (transport.failover === false) chain = chain.slice(0, 1);
  // Deprioritize cooling transports (stable: preserves configured order otherwise).
  chain = [...chain].sort((a, b) => Number(isCooling(a)) - Number(isCooling(b)));

  let lastErr: unknown;
  for (let i = 0; i < chain.length; i++) {
    const c = chain[i]!;
    try {
      const res = await sendViaChannel(env, transport, c, msg);
      if (i > 0) console.warn(`[mailer] delivered via failover transport "${c}"`);
      return res;
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string })?.code;
      if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") {
        markCooldown(c, code);
      }
      const isLast = i === chain.length - 1;
      const eligible = !!code && FAILOVER_ELIGIBLE_CODES.has(code);
      if (isLast || !eligible) throw err;
      console.warn(`[mailer] transport "${c}" failed (${code}); failing over to "${chain[i + 1]}"`);
    }
  }
  // Unreachable (the loop throws on the last attempt), but satisfies the type.
  throw lastErr;
}
