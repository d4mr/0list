import { describe, expect, test } from "bun:test";
import { clickUrl, verifyClick } from "./tracking.js";

// Regression guard for the click-redirect double-decode bug: the welcome CTA
// carries `recover=<encodeURIComponent(email)>` (so an `@` becomes `%40`).
// clickUrl signs that once-encoded target; the worker must verify against the
// value Hono's c.req.query() hands back — which is decoded EXACTLY once. A
// second decodeURIComponent (the old bug) breaks the signature and strands
// every recover link on the bare fallback.
const SECRET = "test-secret";
const MSG = "msg-123";

describe("click-tracking signature with percent-encoded targets", () => {
  test("once-decoded query (as Hono yields it) verifies true", async () => {
    const target =
      "https://example.com/waitlist?ref=email&c=welcome&recover=ada%40example.com";
    const url = await clickUrl("https://w", SECRET, MSG, target);

    // URLSearchParams decodes percent-encoding once, same as Hono's c.req.query().
    const q = new URL(url).searchParams;
    const u = q.get("u")!;
    const s = q.get("s")!;

    expect(u).toBe(target); // the once-decoded query IS the signed target
    expect(await verifyClick(SECRET, MSG, u, s)).toBe(true);
  });

  test("decoding the target a SECOND time breaks verification (the old bug)", async () => {
    const target = "https://example.com/waitlist?recover=ada%40example.com";
    const url = await clickUrl("https://w", SECRET, MSG, target);
    const q = new URL(url).searchParams;
    const u = q.get("u")!;
    const s = q.get("s")!;

    expect(await verifyClick(SECRET, MSG, decodeURIComponent(u), s)).toBe(false);
  });

  test("plain targets (no encoded chars) still verify", async () => {
    const target = "https://example.com/waitlist";
    const url = await clickUrl("https://w", SECRET, MSG, target);
    const q = new URL(url).searchParams;
    expect(await verifyClick(SECRET, MSG, q.get("u")!, q.get("s")!)).toBe(true);
  });
});
