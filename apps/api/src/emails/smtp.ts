// SMTP transport (failover backup), via worker-mailer over Cloudflare sockets
// (needs the `nodejs_compat` flag — already set in wrangler.toml).
//
// Intended for the Google Workspace SMTP relay (smtp-relay.gmail.com), which
// has a SEPARATE 10k/day quota from a user's personal Gmail limit. Authenticate
// as a DEDICATED mailbox (e.g. mailer@yourdomain.com), never a person's account, so
// relay throttling can never lock a human's mailbox.
//
// Credentials come from the scoped, encrypted transport config (SMTP block),
// NOT env vars. SMTP errors are mapped onto the same `E_*` vocabulary the
// Cloudflare binding uses so the batch/failover logic stays transport-agnostic.

import type { Smtp } from "@d4mr/0list-config";
import type { OutboundMessage } from "./transport";

export async function sendViaSmtp(
  smtp: Smtp,
  msg: OutboundMessage
): Promise<{ messageId?: string }> {
  const port = smtp.port || 587;
  // Implicit TLS on 465; STARTTLS upgrade on 587. `secure` overrides.
  const secure = smtp.secure ?? port === 465;

  try {
    // Dynamic import keeps `cloudflare:sockets` (pulled in by worker-mailer) off
    // the module graph unless SMTP is actually used. Inside the try so a load
    // failure normalizes to a transient error and fails over (not an uncaught throw).
    const { WorkerMailer } = await import("worker-mailer");
    await WorkerMailer.send(
      {
        host: smtp.host,
        port,
        secure,
        startTls: !secure, // upgrade plaintext 587 to TLS; no-op when already secure
        credentials: { username: smtp.username, password: smtp.password },
        // Workspace relay advertises AUTH LOGIN and PLAIN; offer both.
        authType: ["plain", "login"],
      },
      {
        from: msg.from,
        to: msg.to,
        ...(msg.replyTo ? { reply: msg.replyTo } : {}),
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.headers ? { headers: msg.headers } : {}),
      }
    );
  } catch (err) {
    throw normalizeSmtpError(err);
  }

  // worker-mailer resolves void on a server-accepted send (no provider id).
  return {};
}

/**
 * Translate an SMTP failure into the `E_*` vocabulary. Parses the SMTP reply
 * code (421/535/550…) and text out of the error message.
 *   4xx / rate / try again / limit  → E_RATE_LIMIT_EXCEEDED  (throttle)
 *   daily … limit                    → E_DAILY_LIMIT_EXCEEDED (throttle)
 *   connection/socket/timeout        → E_INTERNAL_SERVER_ERROR (transient outage)
 *   535/530/534 / auth text          → E_SENDER_NOT_VERIFIED  (fatal: bad creds)
 *   550/551/553                      → E_RECIPIENT_NOT_ALLOWED (terminal recipient)
 *   anything else                    → no code (retryable "failed")
 */
export function normalizeSmtpError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const existing = (err as { code?: string })?.code;

  const out = new Error(raw);
  if (existing && existing.startsWith("E_")) {
    (out as { code?: string }).code = existing;
    return out;
  }

  const lower = raw.toLowerCase();
  const m = raw.match(/\b([245]\d\d)\b/);
  const status = m ? Number(m[1]) : undefined;

  let code: string | undefined;
  if (/daily/.test(lower) && /(limit|quota|exceed)/.test(lower)) {
    code = "E_DAILY_LIMIT_EXCEEDED";
  } else if (
    /(rate.?limit|too many|try again|temporar|throttl|limit exceeded|quota|4\.7\.0|4\.4\.2)/.test(
      lower
    ) ||
    (status !== undefined && status >= 420 && status < 500)
  ) {
    code = "E_RATE_LIMIT_EXCEEDED";
  } else if (
    status === 535 ||
    status === 530 ||
    status === 534 ||
    /(authenticat|username and password|invalid credential|not accepted|5\.7\.8)/.test(lower)
  ) {
    code = "E_SENDER_NOT_VERIFIED";
  } else if (status === 550 || status === 551 || status === 553) {
    code = "E_RECIPIENT_NOT_ALLOWED";
  } else if (status === undefined && /(connect|socket|timeout|econn|network|closed)/.test(lower)) {
    code = "E_INTERNAL_SERVER_ERROR";
  }

  if (code) (out as { code?: string }).code = code;
  return out;
}
