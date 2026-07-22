import { Hono } from "hono";
import type { Context } from "hono";
import { eq, sql } from "drizzle-orm";
import type { Env } from "../bindings";
import { createDb, emailEvents, emailMessages } from "../db";
import { getClientIp } from "../lib/utils";
import { transparentGif, verifyClick, trackingSecret } from "../lib/tracking";
import { captureEvent } from "../lib/posthog";

type Ctx = Context<{ Bindings: Env }>;

// Public, unauthenticated open/click tracking. Mounted at /api/t so it sits
// outside the demo-mode write guard and the admin auth wall — these fire from
// email clients, not browsers we control. Recording is always deferred via
// waitUntil so the pixel/redirect returns instantly.
const trackRoutes = new Hono<{ Bindings: Env }>()
  // Open pixel: /api/t/o/<messageId>.gif
  .get("/o/:file", async (c) => {
    const messageId = c.req.param("file").replace(/\.gif$/i, "");
    c.executionCtx.waitUntil(recordEvent(c, messageId, "open"));
    return new Response(transparentGif(), {
      headers: {
        "Content-Type": "image/gif",
        "Cache-Control": "no-store, no-cache, must-revalidate, private",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  })

  // Click redirect: /api/t/c/<messageId>?u=<target>&s=<sig>
  .get("/c/:id", async (c) => {
    const messageId = c.req.param("id");
    // Hono's c.req.query() ALREADY percent-decodes once, so `target` is exactly
    // the URL string clickUrl() signed. Do NOT decodeURIComponent it again: a
    // second decode turns an encoded char (e.g. the `%40` in
    // `recover=user%40host`) into its literal form, so the value no longer
    // matches the signature and EVERY recover-carrying CTA fails verification and
    // falls through to the bare fallback (query stripped → no auto-recover).
    const target = c.req.query("u");
    const sig = c.req.query("s");
    const fallback = c.env.WAITLIST_PAGE_URL || c.env.BASE_URL || "/";
    if (!target || !sig) return c.redirect(fallback, 302);

    const ok = await verifyClick(trackingSecret(c.env), messageId, target, sig);
    // Bad/forged signature, or a non-http(s) scheme (belt-and-suspenders vs.
    // the rewrite-time allow-list) → don't record, send somewhere safe.
    if (!ok || !/^https?:\/\//i.test(target)) return c.redirect(fallback, 302);

    c.executionCtx.waitUntil(recordEvent(c, messageId, "click", target));
    return c.redirect(target, 302);
  });

// Record an open/click against a message: bump the count + first-touch
// timestamp, append to the event stream, mirror to PostHog. A click implies
// an open (the pixel may have been blocked). No-ops if the message is gone.
async function recordEvent(
  c: Ctx,
  messageId: string,
  type: "open" | "click",
  url?: string
): Promise<void> {
  try {
    const db = createDb(c.env.DB);
    const msg = await db.query.emailMessages.findFirst({
      where: eq(emailMessages.id, messageId),
    });
    if (!msg) return;
    const now = new Date();

    await db
      .update(emailMessages)
      .set(
        type === "open"
          ? {
              openCount: sql`${emailMessages.openCount} + 1`,
              firstOpenedAt: msg.firstOpenedAt ?? now,
            }
          : {
              clickCount: sql`${emailMessages.clickCount} + 1`,
              firstClickedAt: msg.firstClickedAt ?? now,
              firstOpenedAt: msg.firstOpenedAt ?? now,
            }
      )
      .where(eq(emailMessages.id, messageId));

    await db.insert(emailEvents).values({
      messageId,
      type,
      url: url ?? null,
      ipAddress: getClientIp(c),
      userAgent: c.req.header("user-agent") || null,
    });

    await captureEvent(c.env, type === "open" ? "email_opened" : "email_clicked", msg.toEmail, {
      message_id: messageId,
      campaign_id: msg.campaignId,
      ...(url ? { url } : {}),
      ...(type === "open" ? { first_open: !msg.firstOpenedAt } : {}),
    });
  } catch (err) {
    console.error(`[track] ${type} record failed:`, err);
  }
}

export default trackRoutes;
export type TrackRoutes = typeof trackRoutes;
