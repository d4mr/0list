import { hmac, safeEqual, b64urlEncode, b64urlDecode } from "./tracking";

// One signed, opaque, scope-namespaced token primitive for every no-auth
// capability URL (unsubscribe, …). Shape: base64url("scope:a:b").sig
//
//  - Unguessable without TRACKING_SECRET, so endpoints can't be enumerated.
//  - The scope prevents a token minted for one purpose being replayed as
//    another (a token minted for one scope can't be replayed as another).
//  - Parts are arbitrary ASCII fields (we only ever pass UUIDs).
//
// (Click tracking signs a URL target into a query param instead — a different
// shape — so it stays in tracking.ts; everything that embeds an id uses this.)
export async function signToken(
  secret: string,
  scope: string,
  ...parts: string[]
): Promise<string> {
  const data = [scope, ...parts].join(":");
  return `${b64urlEncode(data)}.${await hmac(secret, data)}`;
}

/** Returns the parts after the scope if valid (and the scope matches), else null. */
export async function verifyToken(
  secret: string,
  scope: string,
  token: string
): Promise<string[] | null> {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  let data: string;
  try {
    data = b64urlDecode(token.slice(0, dot));
  } catch {
    return null;
  }
  if (!safeEqual(await hmac(secret, data), token.slice(dot + 1))) return null;
  const [s, ...rest] = data.split(":");
  return s === scope ? rest : null;
}
