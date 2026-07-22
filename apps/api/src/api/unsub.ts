import { Hono } from "hono";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import type { Env } from "../bindings";
import { createDb, signups, waitlists, emailEvents } from "../db";
import type { Signup, Waitlist } from "../db/schema";
import { getClientIp } from "../lib/utils";
import { verifyToken } from "../lib/signed-token";
import { trackingSecret } from "../lib/tracking";
import { captureEvent } from "../lib/posthog";

type Ctx = Context<{ Bindings: Env }>;

// Public unsubscribe endpoint, mounted at /api/u (outside auth + demo guard).
//
// SCANNER SAFETY: state changes happen ONLY on POST. A GET just renders a
// confirmation page. Mailbox providers and security gateways prefetch links in
// emails — a GET-mutating unsubscribe would opt people out who never clicked.
// The RFC 8058 one-click header (List-Unsubscribe-Post) POSTs directly; the
// visible footer link is GET → confirm → POST.
const unsubRoutes = new Hono<{ Bindings: Env }>()
  .post("/:token", async (c) => {
    const token = c.req.param("token");
    // Resubscribe is requested via a form field; default action is unsubscribe.
    let resubscribe = false;
    try {
      resubscribe = (await c.req.parseBody())["action"] === "resubscribe";
    } catch {
      /* one-click bodies (List-Unsubscribe=One-Click) have no fields */
    }

    const resolved = resubscribe
      ? await applyResubscribe(c, token)
      : await applyUnsubscribe(c, token);

    // Browsers (form submit) get HTML; one-click bots get a plain 200.
    if (!(c.req.header("accept") || "").includes("text/html")) {
      return c.json({ success: !!resolved });
    }
    return htmlPage(
      c,
      resolved ? (resubscribe ? "resubscribed" : "unsubscribed") : "error",
      token,
      resolved?.waitlist
    );
  })

  // Human click from the footer → confirmation page. NO state change.
  .get("/:token", async (c) => {
    const token = c.req.param("token");
    const resolved = await resolveSignup(c, token);
    return htmlPage(c, resolved ? "confirm" : "error", token, resolved?.waitlist);
  });

// Verify the token and load the referenced signup + its waitlist. Returns null
// on any invalid/forged/expired token or missing signup — callers treat all of
// these identically (the "error" page / a no-op).
async function resolveSignup(
  c: Ctx,
  token: string
): Promise<{ signup: Signup; waitlist?: Waitlist; messageId?: string } | null> {
  const parts = await verifyToken(trackingSecret(c.env), "unsub", token);
  if (!parts) return null;
  const [signupId, messageId] = parts;
  if (!signupId) return null;
  const db = createDb(c.env.DB);
  const signup = await db.query.signups.findFirst({ where: eq(signups.id, signupId) });
  if (!signup) return null;
  const waitlist = await db.query.waitlists.findFirst({
    where: eq(waitlists.id, signup.waitlistId),
  });
  return { signup, waitlist, messageId: messageId || undefined };
}

async function applyUnsubscribe(
  c: Ctx,
  token: string
): Promise<{ waitlist?: Waitlist } | null> {
  const resolved = await resolveSignup(c, token);
  if (!resolved) return null;
  const { signup, waitlist, messageId } = resolved;
  const db = createDb(c.env.DB);

  if (!signup.unsubscribedAt) {
    await db.update(signups).set({ unsubscribedAt: new Date() }).where(eq(signups.id, signup.id));
  }

  c.executionCtx.waitUntil(
    (async () => {
      try {
        if (messageId) {
          await db.insert(emailEvents).values({
            messageId,
            type: "unsubscribe",
            ipAddress: getClientIp(c),
            userAgent: c.req.header("user-agent") || null,
          });
        }
        await captureEvent(c.env, "email_unsubscribed", signup.email, {
          signup_id: signup.id,
          message_id: messageId,
        });
      } catch (err) {
        console.error("[unsub] audit failed:", err);
      }
    })()
  );
  return { waitlist };
}

async function applyResubscribe(
  c: Ctx,
  token: string
): Promise<{ waitlist?: Waitlist } | null> {
  const resolved = await resolveSignup(c, token);
  if (!resolved) return null;
  const db = createDb(c.env.DB);
  await db.update(signups).set({ unsubscribedAt: null }).where(eq(signups.id, resolved.signup.id));
  c.executionCtx.waitUntil(
    captureEvent(c.env, "email_resubscribed", resolved.signup.email, {
      signup_id: resolved.signup.id,
    })
  );
  return { waitlist: resolved.waitlist };
}

function htmlPage(
  c: Ctx,
  state: "confirm" | "unsubscribed" | "resubscribed" | "error",
  token: string,
  waitlist?: Waitlist
) {
  const action = `/api/u/${encodeURIComponent(token)}`;
  const listName = waitlist?.name || "this list";
  const accent = waitlist?.primaryColor || "#6366f1";
  const body =
    state === "confirm"
      ? `<h1>Unsubscribe?</h1>
         <p>Stop receiving emails from ${escapeHtml(listName)}.</p>
         <form method="post" action="${action}"><button type="submit" class="btn">Unsubscribe</button></form>`
      : state === "unsubscribed"
        ? `<h1>You're unsubscribed</h1>
           <p>You won't receive any more emails from ${escapeHtml(listName)}. Sorry to see you go.</p>
           <form method="post" action="${action}" class="sub">
             <input type="hidden" name="action" value="resubscribe" />
             Changed your mind? <button type="submit" class="link">Resubscribe</button>
           </form>`
        : state === "resubscribed"
          ? `<h1>You're back in</h1><p>You'll receive emails from ${escapeHtml(listName)} again.</p>`
          : `<h1>Link expired</h1>
             <p>This unsubscribe link is invalid or has expired. Reply to any email
             we sent you and we'll take care of it.</p>`;

  const html = `<!doctype html><html><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(listName)}</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;background:#f6f7f9;color:#18181b;
       font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,system-ui,sans-serif;
       display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
  .card{max-width:440px;padding:40px 32px;background:#fff;border:1px solid #e4e4e7;border-radius:16px;
        text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.06)}
  .mark{font-weight:700;color:${accent};font-size:15px;margin-bottom:20px}
  h1{font-size:22px;margin:0 0 12px;color:#18181b}
  p{color:#52525b;line-height:1.6;margin:0 0 16px;font-size:15px}
  .btn{background:${accent};color:#fff;border:0;border-radius:10px;padding:12px 24px;font-size:15px;font-weight:600;cursor:pointer}
  .sub{color:#71717a;font-size:13px;margin-top:16px}
  .link{background:none;border:0;color:${accent};text-decoration:underline;cursor:pointer;font-size:13px;padding:0}
  @media (prefers-color-scheme: dark){
    body{background:#0b0b0d;color:#f4f4f5}
    .card{background:#161618;border-color:#27272a;box-shadow:none}
    h1{color:#f4f4f5} p{color:#a1a1aa}
  }
</style></head>
<body><div class="card"><div class="mark">${escapeHtml(listName)}</div>${body}</div></body></html>`;
  return c.html(html, state === "error" ? 400 : 200);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export default unsubRoutes;
export type UnsubRoutes = typeof unsubRoutes;
