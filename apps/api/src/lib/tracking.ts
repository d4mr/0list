// Email open/click tracking primitives.
//
// Cloudflare's native email send has no open/click webhooks, so we host
// our own: a 1x1 pixel for opens and a signed redirect for clicks. The
// click redirect is HMAC-signed over (messageId + target url) so this
// endpoint can never be turned into an open redirector — an attacker
// can't forge a link to an arbitrary destination without the secret.

const enc = new TextEncoder();

// Single source of truth for the HMAC secret used by every signed token
// (unsubscribe, click). Warns ONCE per isolate if it's missing, so a
// misconfigured deploy is loud rather than silently issuing forgeable tokens.
let _warnedNoSecret = false;
export function trackingSecret(env: { TRACKING_SECRET?: string }): string {
  if (env.TRACKING_SECRET) return env.TRACKING_SECRET;
  if (!_warnedNoSecret) {
    console.warn(
      "[tracking] TRACKING_SECRET is not set — using an INSECURE fallback. " +
        "Unsubscribe/click tokens are forgeable. Set it via `wrangler secret put TRACKING_SECRET`."
    );
    _warnedNoSecret = true;
  }
  return "dev-insecure-secret";
}

// UTF-8-safe base64url (via TextEncoder/TextDecoder, not the deprecated
// escape/unescape trick) so any future signed payload — not just ASCII UUIDs —
// round-trips correctly.
export function b64urlEncode(s: string): string {
  const bytes = enc.encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): string {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  // base64url, no padding — URL-safe and compact.
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Constant-time-ish string compare (avoids early-exit timing leaks).
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Absolute URL for the open-tracking pixel for a given message. */
export function pixelUrl(baseUrl: string, messageId: string): string {
  return `${baseUrl}/api/t/o/${messageId}.gif`;
}

/**
 * Absolute, signed click-tracking URL. Clicking it records the click for
 * `messageId` and 302s to `target`. Signature binds messageId+target.
 */
export async function clickUrl(
  baseUrl: string,
  secret: string,
  messageId: string,
  target: string
): Promise<string> {
  const sig = await hmac(secret, `${messageId}\n${target}`);
  const u = encodeURIComponent(target);
  return `${baseUrl}/api/t/c/${messageId}?u=${u}&s=${sig}`;
}

/** Verify a click-tracking signature. */
export async function verifyClick(
  secret: string,
  messageId: string,
  target: string,
  sig: string
): Promise<boolean> {
  const expected = await hmac(secret, `${messageId}\n${target}`);
  return safeEqual(expected, sig);
}

/**
 * Rewrite every <a href> in an HTML body to route through the click
 * tracker. Anchors with data-no-track (or mailto:/tel:/#) are left alone.
 * Used so author-written announcement bodies get click tracking for free.
 */
export async function rewriteLinks(
  html: string,
  baseUrl: string,
  secret: string,
  messageId: string
): Promise<string> {
  // Collect the distinct trackable hrefs first, sign each once, then do a
  // single pass replacing href values in-place. Replacing by anchor-tag
  // string (the old approach) corrupts duplicate identical links, so we key
  // off the href and rewrite only within <a> tags.
  // Only http(s) targets get tracked/signed. Anything else (mailto:, tel:,
  // #anchors, and crucially javascript:/data: footguns) is left untouched so
  // the signed-redirect endpoint can never be coerced into a non-http scheme.
  const skip = (tag: string, href: string) =>
    /data-no-track/i.test(tag) || !/^https?:\/\//i.test(href) || href.includes("/api/t/");

  const tagRe = /<a\b[^>]*?href="([^"]+)"[^>]*>/gi;
  const hrefs = new Set<string>();
  for (const m of html.matchAll(tagRe)) {
    if (!skip(m[0], m[1])) hrefs.add(m[1]);
  }
  if (hrefs.size === 0) return html;

  const map = new Map<string, string>();
  for (const href of hrefs) map.set(href, await clickUrl(baseUrl, secret, messageId, href));

  // Single pass: for each <a> tag, swap its href if it's in the map.
  return html.replace(tagRe, (tag, href: string) => {
    const tracked = map.get(href);
    return tracked ? tag.replace(`href="${href}"`, `href="${tracked}"`) : tag;
  });
}

// 1x1 transparent GIF.
const TRANSPARENT_GIF = Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00,
  0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02,
  0x44, 0x01, 0x00, 0x3b,
]);

export function transparentGif(): Uint8Array {
  return TRANSPARENT_GIF;
}
