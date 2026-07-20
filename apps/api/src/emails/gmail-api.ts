// Gmail API transport (last-resort failover).
//
// Sends via the Gmail REST API (users.messages.send) over plain HTTPS `fetch`.
// Auth is an OAuth2 **refresh token** (keyless — works under org policies that
// block service-account keys): a one-time consent by the sender mailbox mints a
// refresh token, which we exchange for short-lived access tokens here.
//
// Credentials come from the scoped, encrypted transport config (Gmail block),
// NOT env vars. WARNING: Gmail-API sends count against the sender mailbox's
// PERSONAL sending limit and bounces arrive asynchronously in that mailbox's
// inbox — so this belongs LAST in the failover chain, behind Cloudflare + SMTP
// relay. (It is what locked a human account when used as the primary.)

import type { Gmail } from "@d4mr/0list-config";
import type { OutboundMessage } from "./transport";
import type { EmailAddress } from "../bindings";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

// ── Access token (cached per refresh token, in-isolate) ─────────────────────
interface CachedToken {
  token: string;
  expEpochMs: number;
}
const tokenCache = new Map<string, CachedToken>();

async function getAccessToken(gmail: Gmail): Promise<string> {
  const cacheKey = `${gmail.clientId}|${gmail.refreshToken.slice(-8)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expEpochMs - 60_000 > Date.now()) return cached.token;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: gmail.clientId,
      client_secret: gmail.clientSecret,
      refresh_token: gmail.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    // invalid_grant (revoked/expired refresh token), bad client, wrong scope —
    // a setup problem that affects every send → fatal for the batch.
    const detail = data.error_description || data.error || `HTTP ${res.status}`;
    const err = new Error(`gmail oauth refresh failed: ${detail}`);
    (err as { code?: string }).code = "E_SENDER_NOT_VERIFIED";
    throw err;
  }

  tokenCache.set(cacheKey, {
    token: data.access_token,
    expEpochMs: Date.now() + (data.expires_in ?? 3600) * 1000,
  });
  return data.access_token;
}

// ── Public entry ────────────────────────────────────────────────────────────
export async function sendViaGmailApi(
  gmail: Gmail,
  msg: OutboundMessage
): Promise<{ messageId?: string }> {
  const token = await getAccessToken(gmail);
  const raw = b64url(new TextEncoder().encode(buildMime(msg)));

  // The token belongs to the consented mailbox, so "me" is the robust user id.
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ raw }),
  });

  if (!res.ok) throw await gmailSendError(res);

  const data = (await res.json().catch(() => ({}))) as { id?: string };
  return { messageId: data.id };
}

// Map a Gmail API error response onto the E_* vocabulary the batch logic uses.
async function gmailSendError(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; status?: string; errors?: { reason?: string }[] };
  };
  const message = body.error?.message || `HTTP ${res.status}`;
  const reason = (body.error?.errors?.[0]?.reason || body.error?.status || "").toLowerCase();
  const lower = `${reason} ${message}`.toLowerCase();

  const err = new Error(`gmail send failed: ${message}`);
  let code: string | undefined;
  if (/daily/.test(lower) && /(limit|quota)/.test(lower)) {
    code = "E_DAILY_LIMIT_EXCEEDED";
  } else if (
    res.status === 429 ||
    /(ratelimit|userratelimit|quotaexceeded|rate limit|too many|backenderror)/.test(lower)
  ) {
    code = "E_RATE_LIMIT_EXCEEDED";
  } else if (res.status === 401 || res.status === 403) {
    code = "E_SENDER_NOT_VERIFIED";
  } else if (res.status === 400) {
    code = "E_VALIDATION_ERROR";
  } else if (res.status >= 500) {
    code = "E_INTERNAL_SERVER_ERROR";
  }
  if (code) (err as { code?: string }).code = code;
  return err;
}

// ── MIME builder (RFC 2822) ──────────────────────────────────────────────────
// Builds the raw message Gmail wants base64url'd. Bodies are base64-encoded
// (CRLF-folded at 76 cols) for UTF-8 + the 998-char line limit; non-ASCII
// headers are RFC 2047 encoded-words. The raw must NOT be SMTP dot-stuffed —
// the Gmail API handles that itself.
export function buildMime(msg: OutboundMessage): string {
  const CRLF = "\r\n";
  const lines: string[] = [];

  lines.push(`From: ${formatAddress(msg.from)}`);
  lines.push(`To: ${formatAddressList(msg.to)}`);
  if (msg.replyTo) lines.push(`Reply-To: ${formatAddress(msg.replyTo)}`);
  lines.push(`Subject: ${encodeHeaderValue(msg.subject)}`);
  lines.push("MIME-Version: 1.0");
  if (msg.headers) {
    for (const [k, v] of Object.entries(msg.headers)) lines.push(`${k}: ${v}`);
  }

  const hasText = !!msg.text;
  const hasHtml = !!msg.html;

  if (hasText && hasHtml) {
    const boundary = `=_dpth_${crypto.randomUUID()}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    lines.push("");
    lines.push(`--${boundary}`);
    lines.push(...mimePart("text/plain", msg.text));
    lines.push(`--${boundary}`);
    lines.push(...mimePart("text/html", msg.html));
    lines.push(`--${boundary}--`);
  } else if (hasHtml) {
    lines.push(...mimePart("text/html", msg.html, true));
  } else {
    lines.push(...mimePart("text/plain", msg.text || "", true));
  }

  return lines.join(CRLF);
}

function mimePart(contentType: string, body: string, inline = false): string[] {
  const out: string[] = [];
  out.push(`Content-Type: ${contentType}; charset="UTF-8"`);
  out.push("Content-Transfer-Encoding: base64");
  out.push("");
  out.push(foldBase64(b64(new TextEncoder().encode(body))));
  if (!inline) out.push("");
  return out;
}

function formatAddressList(a: string | string[] | EmailAddress | EmailAddress[]): string {
  const arr = Array.isArray(a) ? a : [a];
  return arr.map((x) => formatAddress(x)).join(", ");
}

function formatAddress(a: string | EmailAddress): string {
  if (typeof a === "string") return a;
  if (!a.name) return a.email;
  return `${formatDisplayName(a.name)} <${a.email}>`;
}

function formatDisplayName(name: string): string {
  if (/[^\x00-\x7F]/.test(name)) return encodeHeaderValue(name);
  if (/[()<>@,;:\\".[\]]/.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}"`;
  return name;
}

// RFC 2047 encoded-word for a header value; ASCII passes through. UTF-8 is
// base64'd in <=45-byte chunks split on code points (never breaks a multibyte
// char) so each encoded-word stays under the 75-char limit.
function encodeHeaderValue(s: string): string {
  if (!/[^\x00-\x7F]/.test(s)) return s;
  const enc = new TextEncoder();
  const words: string[] = [];
  let chunk: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (chunk.length) {
      words.push(`=?UTF-8?B?${b64(enc.encode(chunk.join("")))}?=`);
      chunk = [];
      bytes = 0;
    }
  };
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (bytes + n > 45) flush();
    chunk.push(ch);
    bytes += n;
  }
  flush();
  return words.join("\r\n ");
}

// ── base64 helpers ───────────────────────────────────────────────────────────
function b64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

function b64url(bytes: Uint8Array): string {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function foldBase64(s: string): string {
  return (s.match(/.{1,76}/g) || []).join("\r\n");
}
