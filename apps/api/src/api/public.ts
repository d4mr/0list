import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { eq, and, sql } from "drizzle-orm";
import type { Env } from "../bindings";
import { createDb, waitlists, signups } from "../db";
import type { Waitlist, Signup } from "../db/schema";
import { Errors } from "../lib/errors";
import {
  generateToken,
  isValidEmail,
  normalizeEmail,
  getClientIp,
  getBaseUrl,
} from "../lib/utils";
import { hasValidTld, suggestEmail } from "../lib/email-typo";
import { signupRateLimit, lookupRateLimit } from "../middleware/rate-limit";
import { sendConfirmationEmail, isEmailConfigured } from "../emails/send";
import {
  ensureCampaignRow,
  sendCampaignToSignup,
  listJoinCampaignsFor,
  type MailerContext,
} from "../emails/mailer";
import { notifyNewSignup } from "../notify";
import type { Context, Next } from "hono";

// Build a mailer context bound to this request. `defer` routes deferred
// work (analytics, etc.) through waitUntil so it survives past the response.
function mailerCtx(c: Context<{ Bindings: Env }>, db: ReturnType<typeof createDb>): MailerContext {
  return {
    env: c.env,
    db,
    baseUrl: getBaseUrl(c),
    defer: (p) => c.executionCtx.waitUntil(p.catch(() => {})),
  };
}

// Fire the welcome campaign to a fresh signup without blocking the
// response. ensureWelcomeCampaign + sendCampaignToSignup are idempotent
// (UNIQUE(signup, campaign)), so a double-submit can never double-send.
function deferWelcome(
  c: Context<{ Bindings: Env }>,
  db: ReturnType<typeof createDb>,
  waitlist: Waitlist,
  signup: Signup
): void {
  c.executionCtx.waitUntil(
    (async () => {
      try {
        const ctx = mailerCtx(c, db);
        // Every code campaign that auto-sends on join to THIS list (welcome is
        // one). Each is idempotent (UNIQUE(signup, campaign)) → never double.
        for (const campaign of listJoinCampaignsFor(waitlist.slug)) {
          const dbRow = await ensureCampaignRow(db, waitlist, campaign);
          await sendCampaignToSignup(ctx, waitlist, campaign, dbRow, signup);
        }
      } catch (err) {
        console.error("[Signup] list-join campaigns failed:", err);
      }
    })()
  );
}

// Fire operator notifications (admin email + Discord) for a new signup,
// off the response path. Config-driven (config/waitlists.json) and fail-soft.
function deferNotify(
  c: Context<{ Bindings: Env }>,
  waitlist: Waitlist,
  signup: Signup
): void {
  c.executionCtx.waitUntil(
    notifyNewSignup({ env: c.env, baseUrl: getBaseUrl(c) }, waitlist, signup).catch((err) =>
      console.error("[Signup] notifications failed:", err)
    )
  );
}

// Schema for signup
const signupSchema = z.object({
  email: z.string().email(),
  customData: z.record(z.string(), z.string()).optional(),
  referralSource: z.string().optional(),
});

// Schema for position lookup (a returning user retrieves their spot). Body-only
// so the email never lands in URL/referer/access logs.
const lookupSchema = z.object({
  email: z.string().email(),
});

// Check if origin matches allowed patterns
function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  // If no origins configured, allow all (open access)
  if (!allowedOrigins || allowedOrigins.length === 0) {
    return true;
  }

  try {
    const originUrl = new URL(origin);
    const originHost = originUrl.host.toLowerCase();

    return allowedOrigins.some((pattern) => {
      const normalizedPattern = pattern.toLowerCase().trim();

      // Wildcard: *.example.com matches sub.example.com
      if (normalizedPattern.startsWith("*.")) {
        const domain = normalizedPattern.slice(2);
        return originHost === domain || originHost.endsWith("." + domain);
      }

      // Exact match (with or without protocol)
      if (normalizedPattern.includes("://")) {
        try {
          const patternUrl = new URL(normalizedPattern);
          return originUrl.origin === patternUrl.origin;
        } catch {
          return false;
        }
      }

      // Host-only match
      return originHost === normalizedPattern;
    });
  } catch {
    return false;
  }
}

// Dynamic CORS middleware that checks waitlist's allowed origins
async function dynamicCors(c: Context<{ Bindings: Env }>, next: Next) {
  const slug = c.req.param("slug");
  const origin = c.req.header("origin");

  // If no origin header (non-browser request), skip CORS
  if (!origin) {
    await next();
    return;
  }

  const db = createDb(c.env.DB);
  const waitlist = await db.query.waitlists.findFirst({
    where: eq(waitlists.slug, slug),
    columns: { allowedOrigins: true },
  });

  const allowedOrigins = waitlist?.allowedOrigins || [];
  const isAllowed = isOriginAllowed(origin, allowedOrigins);

  // Handle preflight
  if (c.req.method === "OPTIONS") {
    if (isAllowed) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        },
      });
    } else {
      return new Response(null, { status: 403 });
    }
  }

  // For actual requests, check and set CORS headers
  if (!isAllowed) {
    throw Errors.Forbidden("This domain is not authorized to submit to this waitlist");
  }

  // Set CORS headers for response
  await next();

  c.res.headers.set("Access-Control-Allow-Origin", origin);
  c.res.headers.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
}

// Create routes with chaining for type inference
const publicRoutes = new Hono<{ Bindings: Env }>()
  // Handle CORS preflight for all routes
  .options("/:slug/*", dynamicCors)
  .options("/:slug", dynamicCors)

  .post("/:slug/signup", dynamicCors, signupRateLimit, zValidator("json", signupSchema), async (c) => {
    const { slug } = c.req.param();
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    // Find waitlist
    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.slug, slug),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    // Normalize and validate email
    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      throw Errors.InvalidEmail();
    }
    // Refuse an impossible TLD outright — an address like "name@gmail.con" can
    // never receive mail, so accepting it only books a permanent bounce that
    // erodes our sending reputation. Surface the likely fix so the client can
    // prompt a correction.
    if (!hasValidTld(email)) {
      const suggestion = suggestEmail(email);
      throw Errors.ValidationError(
        suggestion
          ? `That email address doesn't look deliverable. Did you mean ${suggestion}?`
          : "That email address doesn't look deliverable — please check the domain."
      );
    }

    // Validate custom fields
    const customFields = waitlist.customFields || [];
    const customData: Record<string, string> = {};

    for (const field of customFields) {
      const value = body.customData?.[field.key];

      if (field.required && (!value || value.trim() === "")) {
        throw Errors.ValidationError(`${field.label} is required`);
      }

      if (value) {
        customData[field.key] = value.trim();
      }
    }

    // Check for existing signup
    const existingSignup = await db.query.signups.findFirst({
      where: and(eq(signups.waitlistId, waitlist.id), eq(signups.email, email)),
    });

    if (existingSignup) {
      if (existingSignup.status === "confirmed" || existingSignup.status === "invited") {
        throw Errors.AlreadySignedUp();
      }

      // Still pending - resend confirmation if double opt-in and email is configured
      if (waitlist.doubleOptIn && existingSignup.status === "pending" && isEmailConfigured(c.env)) {
        const confirmationToken = generateToken();

        await db
          .update(signups)
          .set({ confirmationToken })
          .where(eq(signups.id, existingSignup.id));

        const updatedSignup = { ...existingSignup, confirmationToken };

        // Let it throw if email fails - user needs the confirmation email
        await sendConfirmationEmail(
          { env: c.env, baseUrl: getBaseUrl(c) },
          waitlist,
          updatedSignup
        );

        return c.json({
          success: true,
          message: "Confirmation email resent. Please check your inbox.",
          position: existingSignup.position,
          requiresConfirmation: true,
        });
      }

      throw Errors.AlreadySignedUp();
    }

    // Check if double opt-in is possible
    const emailConfigured = isEmailConfigured(c.env);
    const useDoubleOptIn = waitlist.doubleOptIn && emailConfigured;
    
    // If waitlist wants double opt-in but email isn't configured, fall back to direct confirm
    if (waitlist.doubleOptIn && !emailConfigured) {
      console.warn("[Signup] Double opt-in enabled but email not configured, falling back to direct confirmation");
    }

    // Get next position
    const positionResult = await db
      .select({ maxPosition: sql<number>`COALESCE(MAX(${signups.position}), 0)` })
      .from(signups)
      .where(eq(signups.waitlistId, waitlist.id));

    // Public signups are floored at the waitlist's `reservedPositions`
    // (default 0). Reserves let an operator hold positions 0..N-1 for
    // friends-and-family seeded manually via the admin or direct DB
    // write. Once a public signup lands, position is permanent — the
    // schema's UNIQUE(waitlistId, position) prevents drift.
    const reserved = waitlist.reservedPositions ?? 0;
    const maxPos = positionResult[0]?.maxPosition || 0;
    const position = Math.max(maxPos, reserved - 1) + 1;

    // Create signup
    const confirmationToken = useDoubleOptIn ? generateToken() : null;
    const status = useDoubleOptIn ? "pending" : "confirmed";
    const confirmedAt = useDoubleOptIn ? null : new Date();

    const [newSignup] = await db
      .insert(signups)
      .values({
        waitlistId: waitlist.id,
        email,
        position,
        status,
        customData,
        referralSource: body.referralSource || null,
        ipAddress: getClientIp(c),
        userAgent: c.req.header("user-agent") || null,
        confirmationToken,
        confirmedAt,
      })
      .returning();

    // Send emails
    const emailCtx = { env: c.env, baseUrl: getBaseUrl(c) };

    if (useDoubleOptIn) {
      // Confirmation email is required for double opt-in - let it throw if it fails
      await sendConfirmationEmail(emailCtx, waitlist, newSignup);
    } else {
      // No double opt-in: the signup IS confirmed. Welcome them (if email is
      // configured) and notify the operator. Both non-blocking; notifications
      // for double opt-in fire on confirm instead, once the signup is real.
      if (emailConfigured) deferWelcome(c, db, waitlist, newSignup);
      deferNotify(c, waitlist, newSignup);
    }

    // Trigger webhook if configured
    if (waitlist.webhookUrl) {
      triggerWebhook(waitlist.webhookUrl, {
        event: "signup.created",
        waitlist: { id: waitlist.id, name: waitlist.name, slug: waitlist.slug },
        signup: {
          email: newSignup.email,
          position: newSignup.position,
          status: newSignup.status,
          customData: newSignup.customData,
          referralSource: newSignup.referralSource,
          createdAt: newSignup.createdAt,
        },
      }).catch((err) => console.error("[Webhook] Failed:", err));
    }

    return c.json({
      success: true,
      message: useDoubleOptIn
        ? "Please check your email to confirm your spot."
        : "You're on the list!",
      position,
      // Server timestamps (anchored to the DB, not the client clock) so a
      // returning user looking up their spot and a fresh signup agree.
      createdAt: newSignup.createdAt,
      confirmedAt: newSignup.confirmedAt,
      requiresConfirmation: useDoubleOptIn,
      redirectUrl: waitlist.redirectUrl || null,
    });
  })

  // Position lookup — a returning member re-enters their email and gets their
  // record back (position + custom fields) without an account system. Returns
  // the same shape as a signup success so the client can reuse that code path.
  .post("/:slug/lookup", dynamicCors, lookupRateLimit, zValidator("json", lookupSchema), async (c) => {
    const { slug } = c.req.param();
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.slug, slug),
    });
    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) {
      throw Errors.InvalidEmail();
    }

    const signup = await db.query.signups.findFirst({
      where: and(eq(signups.waitlistId, waitlist.id), eq(signups.email, email)),
    });

    if (!signup || signup.status === "pending") {
      throw Errors.SignupNotFound();
    }

    return c.json({
      success: true,
      position: signup.position,
      email: signup.email,
      customData: signup.customData || {},
      createdAt: signup.createdAt,
      confirmedAt: signup.confirmedAt,
    });
  })

  .get("/:slug/confirm/:token", async (c) => {
    const { slug, token } = c.req.param();
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.slug, slug),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    const signup = await db.query.signups.findFirst({
      where: and(eq(signups.waitlistId, waitlist.id), eq(signups.confirmationToken, token)),
    });

    if (!signup) {
      throw Errors.NotFound("Confirmation link");
    }

    if (signup.status === "confirmed" || signup.status === "invited") {
      if (waitlist.redirectUrl) {
        return c.redirect(waitlist.redirectUrl);
      }
      return c.json({
        success: true,
        message: "Your email is already confirmed.",
        position: signup.position,
      });
    }

    await db
      .update(signups)
      .set({
        status: "confirmed",
        confirmedAt: new Date(),
        confirmationToken: null,
      })
      .where(eq(signups.id, signup.id));

    const confirmedSignup = { ...signup, status: "confirmed" as const, confirmedAt: new Date() };

    // Now that they've confirmed, send the welcome (idempotent campaign) and
    // notify the operator — both deferred so the redirect/response is instant.
    deferWelcome(c, db, waitlist, confirmedSignup);
    deferNotify(c, waitlist, confirmedSignup);

    if (waitlist.webhookUrl) {
      triggerWebhook(waitlist.webhookUrl, {
        event: "signup.confirmed",
        waitlist: { id: waitlist.id, name: waitlist.name, slug: waitlist.slug },
        signup: {
          email: confirmedSignup.email,
          position: confirmedSignup.position,
          status: confirmedSignup.status,
          customData: confirmedSignup.customData,
          referralSource: confirmedSignup.referralSource,
          confirmedAt: confirmedSignup.confirmedAt,
        },
      }).catch((err) => console.error("[Webhook] Failed:", err));
    }

    if (waitlist.redirectUrl) {
      return c.redirect(waitlist.redirectUrl);
    }

    return c.json({
      success: true,
      message: "Your email has been confirmed!",
      position: signup.position,
    });
  })

  .get("/:slug/status", async (c) => {
    const { slug } = c.req.param();
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.slug, slug),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    const countResult = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(signups)
      .where(and(eq(signups.waitlistId, waitlist.id), eq(signups.status, "confirmed")));

    return c.json({
      name: waitlist.name,
      slug: waitlist.slug,
      logoUrl: waitlist.logoUrl,
      primaryColor: waitlist.primaryColor,
      customFields: waitlist.customFields,
      signupCount: countResult[0]?.count || 0,
    });
  });

async function triggerWebhook(url: string, payload: unknown): Promise<void> {
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export default publicRoutes;
export type PublicRoutes = typeof publicRoutes;
