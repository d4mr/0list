import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { eq, and, or, like, desc, asc, sql, count, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { render } from "@react-email/render";
import * as React from "react";
import type { Env, Variables } from "../bindings";
import { createDb, waitlists, signups, emailCampaigns, emailMessages, emailEvents } from "../db";
import { Errors } from "../lib/errors";
import { slugify, getBaseUrl, normalizeEmail, isValidEmail, generateToken } from "../lib/utils";
import type { Waitlist, EmailCampaign } from "../db/schema";
import { requireAuth, checkAuth } from "../middleware/auth";
import { renderEmailPreview } from "../emails/send";
import {
  ensureCampaignRow,
  sendCampaignToSignup,
  sendCampaignTest,
  listJoinCampaignsFor,
  type MailerContext,
} from "../emails/mailer";
import { isEmailConfigured } from "../emails/transport";
import { notifyNewSignup } from "../notify";
import { getCampaign, listCampaigns, sampleProps, type CampaignDefinition } from "../campaigns";

// ============ Schemas ============

const customFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(["text", "textarea", "select"]),
  required: z.boolean(),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
});

const createWaitlistSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(50).optional(),
  logoUrl: z.string().url().nullish(),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullish(),
  doubleOptIn: z.boolean().nullish(),
  redirectUrl: z.string().url().nullish(),
  customFields: z.array(customFieldSchema).nullish(),
  webhookUrl: z.string().url().nullish(),
  emailFromName: z.string().nullish(),
  emailSubjectConfirmation: z.string().nullish(),
  allowedOrigins: z.array(z.string()).nullish(),
});

const updateWaitlistSchema = createWaitlistSchema.partial();

const updateSignupSchema = z.object({
  status: z.enum(["pending", "confirmed", "invited"]).optional(),
});

// Manually assign a specific (usually reserved) position to an email. Mirrors a
// public join so the same hooks fire (welcome campaign + operator notify + webhook).
const assignReservedSchema = z.object({
  email: z.string().email(),
  position: z.number().int().min(0),
  status: z.enum(["pending", "confirmed", "invited"]).optional(),
  customData: z.record(z.string(), z.string()).optional(),
  referralSource: z.string().optional(),
  // Default true: a hand-assigned member is a real, confirmed member and
  // should be welcomed + announced exactly like an organic signup.
  sendWelcome: z.boolean().optional(),
  notify: z.boolean().optional(),
});

const signupsQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().optional(),
  status: z.enum(["pending", "confirmed", "invited"]).optional(),
  sort: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

const statsQuerySchema = z.object({
  from: z.string().optional(), // ISO date string
  to: z.string().optional(),   // ISO date string
  compare: z.enum(["true", "false"]).optional(), // Compare to previous period
});

const sendCampaignSchema = z.object({
  // Per-call batch cap. Each recipient costs ~1 provider call + 1 PostHog
  // capture + a few D1 ops, all of which count toward the Workers subrequest
  // limit (~50 free / 1000 paid). 50 keeps a batch safely under the paid cap
  // and the CPU budget for N React-email renders; the CLI loops until drained.
  // On the free plan, pass a smaller --batch (≤15).
  limit: z.number().int().min(1).max(50).optional(),
  dryRun: z.boolean().optional(),
  // Optionally target a single recipient (e.g. resend / test). Mutually
  // exclusive with batch selection — when set, only this recipient is (re)sent.
  signupId: z.string().optional(),
  email: z.string().email().optional(),
  // Test send: deliver to the single recipient WITHOUT the at-most-once guard
  // (no dedup, nothing recorded) so it can be re-fired while iterating. Requires
  // signupId/email and an EXISTING signup (we never create one). Ignored for
  // batch sends.
  test: z.boolean().optional(),
});

const messagesQuerySchema = z.object({
  campaign: z.string().optional(), // campaign key filter
  page: z.string().optional(),
  limit: z.string().optional(),
});

// ============ Helpers ============

// Batch-control classification of Cloudflare email error codes.
//  - THROTTLE: transient/quota → stop the batch and let the CLL back off and
//    resume later (the rest are still deliverable).
//  - FATAL: a global config/payload problem (unverified domain, broken
//    template, oversized content) → every remaining send fails identically, so
//    stop and surface it; an operator must fix it, then re-run.
// Anything not listed (E_RECIPIENT_*, E_DELIVERY_FAILED, unknown) is
// recipient-specific → the batch continues past it.
const THROTTLE_ERROR_CODES = new Set([
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
]);
const FATAL_BATCH_ERROR_CODES = new Set([
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_CONTENT_TOO_LARGE",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

// Eligibility predicate for a campaign send: signups in this waitlist that
// are reachable (confirmed/invited), not opted out, and whose message for this
// campaign is absent or "failed" (transient). A "pending" row (in flight /
// stranded) or "undeliverable"/"sent" row is excluded — so a crashed mid-send
// never loops and a dead address isn't retried forever. The per-recipient
// atomic claim in the mailer is the real guard; this just avoids selecting
// rows we know we'll skip.
function eligibleFor(waitlistId: string, campaignId: string) {
  return and(
    eq(signups.waitlistId, waitlistId),
    inArray(signups.status, ["confirmed", "invited"]),
    sql`${signups.unsubscribedAt} IS NULL`,
    sql`NOT EXISTS (SELECT 1 FROM email_messages m WHERE m.signup_id = ${signups.id} AND m.campaign_id = ${campaignId} AND m.status IN ('sent', 'pending', 'undeliverable'))`
  );
}

function adminMailerCtx(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  db: ReturnType<typeof createDb>
): MailerContext {
  return {
    env: c.env,
    db,
    baseUrl: getBaseUrl(c),
    defer: (p) => c.executionCtx.waitUntil(p.catch(() => {})),
  };
}

// Resolve a code campaign's `audience.lists` to concrete (waitlist, DB-row)
// targets, materializing the per-list state row on demand. `missing` lists a
// slug that has no waitlist (a config typo) so the caller can surface it.
async function resolveCampaignTargets(
  db: ReturnType<typeof createDb>,
  campaign: CampaignDefinition
): Promise<{ targets: { waitlist: Waitlist; dbCampaign: EmailCampaign }[]; missing: string[] }> {
  const targets: { waitlist: Waitlist; dbCampaign: EmailCampaign }[] = [];
  const missing: string[] = [];
  for (const slug of campaign.audience.lists) {
    const wl = await db.query.waitlists.findFirst({ where: eq(waitlists.slug, slug) });
    if (!wl) {
      missing.push(slug);
      continue;
    }
    const dbCampaign = await ensureCampaignRow(db, wl, campaign);
    targets.push({ waitlist: wl, dbCampaign });
  }
  return { targets, missing };
}

// Sum eligible-recipient count across a campaign's targets.
async function remainingFor(
  db: ReturnType<typeof createDb>,
  targets: { waitlist: Waitlist; dbCampaign: EmailCampaign }[]
): Promise<number> {
  let n = 0;
  for (const t of targets) {
    const [r] = await db
      .select({ count: count() })
      .from(signups)
      .where(eligibleFor(t.waitlist.id, t.dbCampaign.id));
    n += r?.count ?? 0;
  }
  return n;
}

// ============ Create Routes ============

const adminRoutes = new Hono<{ Bindings: Env; Variables: Variables }>()
  // Auth check endpoint (unprotected - checks if user is authenticated)
  .get("/auth", checkAuth)

  // All routes below require Cloudflare Access authentication
  .use("/*", requireAuth)

  // Waitlists
  .get("/waitlists", async (c) => {
    const db = createDb(c.env.DB);

    const allWaitlists = await db
      .select({
        id: waitlists.id,
        name: waitlists.name,
        slug: waitlists.slug,
        logoUrl: waitlists.logoUrl,
        primaryColor: waitlists.primaryColor,
        createdAt: waitlists.createdAt,
        signupCount: sql<number>`COUNT(${signups.id})`,
        confirmedCount: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(waitlists)
      .leftJoin(signups, eq(signups.waitlistId, waitlists.id))
      .groupBy(waitlists.id)
      .orderBy(desc(waitlists.createdAt));

    return c.json({ waitlists: allWaitlists });
  })

  // Dashboard aggregate stats
  .get("/stats", zValidator("query", statsQuerySchema), async (c) => {
    const query = c.req.valid("query");
    const db = createDb(c.env.DB);

    // Parse date range (default to last 30 days)
    // Use UTC consistently to avoid timezone issues
    const now = new Date();
    const toDateStr = query.to || now.toISOString().split('T')[0];
    const fromDateStr = query.from || new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Parse as UTC dates (add T00:00:00Z to ensure UTC parsing)
    const fromDate = new Date(fromDateStr + 'T00:00:00Z');
    const toDate = new Date(toDateStr + 'T23:59:59.999Z');

    // Convert to seconds (SQLite stores timestamps as seconds, not milliseconds)
    const fromTimestamp = Math.floor(fromDate.getTime() / 1000);
    const toTimestamp = Math.floor(toDate.getTime() / 1000);
    const periodLength = toTimestamp - fromTimestamp;
    const prevFromTimestamp = fromTimestamp - periodLength;
    const prevToTimestamp = fromTimestamp - 1;

    // Current period signups
    const currentConditions = [
      sql`${signups.createdAt} >= ${fromTimestamp}`,
      sql`${signups.createdAt} <= ${toTimestamp}`,
    ];

    const [currentTotals] = await db
      .select({
        total: count(),
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(signups)
      .where(and(...currentConditions));

    // Previous period for comparison
    let previousTotals = { total: 0, confirmed: 0 };
    if (query.compare === "true") {
      const [prev] = await db
        .select({
          total: count(),
          confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
        })
        .from(signups)
        .where(and(
          sql`${signups.createdAt} >= ${prevFromTimestamp}`,
          sql`${signups.createdAt} <= ${prevToTimestamp}`,
        ));
      previousTotals = { total: prev?.total || 0, confirmed: prev?.confirmed || 0 };
    }

    // All-time totals
    const [allTimeTotals] = await db
      .select({
        total: count(),
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(signups);

    // Waitlist count
    const [waitlistCount] = await db.select({ count: count() }).from(waitlists);

    // Daily signups across all waitlists
    // Note: createdAt is stored in seconds (not milliseconds)
    const dailySignups = await db
      .select({
        date: sql<string>`DATE(${signups.createdAt}, 'unixepoch')`,
        count: count(),
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(sql`DATE(${signups.createdAt}, 'unixepoch')`)
      .orderBy(asc(sql`DATE(${signups.createdAt}, 'unixepoch')`));

    // Fill in missing dates (use UTC to avoid timezone issues)
    const filledDailySignups: { date: string; count: number; confirmed: number }[] = [];
    const dateMap = new Map(dailySignups.map(d => [d.date, { count: d.count, confirmed: d.confirmed }]));

    // Create a new date at UTC midnight for the start date
    const startDate = new Date(fromDateStr + 'T00:00:00Z');
    const endDate = new Date(toDateStr + 'T00:00:00Z');

    for (let d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      const data = dateMap.get(dateStr);
      filledDailySignups.push({
        date: dateStr,
        count: data?.count ?? 0,
        confirmed: data?.confirmed ?? 0,
      });
    }

    // Top performing waitlists in period
    const topWaitlists = await db
      .select({
        id: waitlists.id,
        name: waitlists.name,
        slug: waitlists.slug,
        primaryColor: waitlists.primaryColor,
        signups: sql<number>`COUNT(${signups.id})`,
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(waitlists)
      .leftJoin(signups, and(
        eq(signups.waitlistId, waitlists.id),
        sql`${signups.createdAt} >= ${fromTimestamp}`,
        sql`${signups.createdAt} <= ${toTimestamp}`,
      ))
      .groupBy(waitlists.id)
      .orderBy(desc(sql`COUNT(${signups.id})`))
      .limit(5);

    // Source breakdown across all waitlists
    const sources = await db
      .select({
        source: signups.referralSource,
        count: count(),
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(signups.referralSource)
      .orderBy(desc(count()))
      .limit(10);

    const calculateChange = (current: number, previous: number) => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - previous) / previous) * 100);
    };

    const currentRate = currentTotals?.total
      ? Math.round((currentTotals.confirmed / currentTotals.total) * 100)
      : 0;
    const previousRate = previousTotals.total
      ? Math.round((previousTotals.confirmed / previousTotals.total) * 100)
      : 0;

    return c.json({
      period: {
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      overview: {
        waitlists: waitlistCount?.count || 0,
        signups: {
          current: currentTotals?.total || 0,
          previous: previousTotals.total,
          allTime: allTimeTotals?.total || 0,
          change: calculateChange(currentTotals?.total || 0, previousTotals.total),
        },
        confirmed: {
          current: currentTotals?.confirmed || 0,
          previous: previousTotals.confirmed,
          allTime: allTimeTotals?.confirmed || 0,
          change: calculateChange(currentTotals?.confirmed || 0, previousTotals.confirmed),
        },
        confirmationRate: {
          current: currentRate,
          previous: previousRate,
          change: currentRate - previousRate,
        },
      },
      dailySignups: filledDailySignups,
      topWaitlists: topWaitlists.map(w => ({
        id: w.id,
        name: w.name,
        slug: w.slug,
        primaryColor: w.primaryColor,
        signups: w.signups || 0,
        confirmed: w.confirmed || 0,
        rate: w.signups ? Math.round((w.confirmed / w.signups) * 100) : 0,
      })),
      sources: sources.map(s => ({
        source: s.source || "direct",
        count: s.count,
      })),
    });
  })

  .post("/waitlists", zValidator("json", createWaitlistSchema), async (c) => {
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    const slug = body.slug || slugify(body.name);

    const existing = await db.query.waitlists.findFirst({
      where: eq(waitlists.slug, slug),
    });

    if (existing) {
      throw Errors.AlreadyExists("Waitlist with this slug");
    }

    const [newWaitlist] = await db
      .insert(waitlists)
      .values({
        name: body.name,
        slug,
        logoUrl: body.logoUrl ?? null,
        primaryColor: body.primaryColor || "#6366f1",
        doubleOptIn: body.doubleOptIn ?? true,
        redirectUrl: body.redirectUrl ?? null,
        customFields: body.customFields || [],
        webhookUrl: body.webhookUrl ?? null,
        emailFromName: body.emailFromName ?? null,
        emailSubjectConfirmation: body.emailSubjectConfirmation ?? null,
      })
      .returning();

    return c.json({ waitlist: newWaitlist }, 201);
  })

  .get("/waitlists/:id", async (c) => {
    const { id } = c.req.param();
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    return c.json({ waitlist });
  })

  .patch("/waitlists/:id", zValidator("json", updateWaitlistSchema), async (c) => {
    const { id } = c.req.param();
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    const existing = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!existing) {
      throw Errors.WaitlistNotFound();
    }

    if (body.slug && body.slug !== existing.slug) {
      const slugExists = await db.query.waitlists.findFirst({
        where: eq(waitlists.slug, body.slug),
      });
      if (slugExists) {
        throw Errors.AlreadyExists("Waitlist with this slug");
      }
    }

    const [updated] = await db
      .update(waitlists)
      .set({
        ...body,
        updatedAt: new Date(),
      })
      .where(eq(waitlists.id, id))
      .returning();

    return c.json({ waitlist: updated });
  })

  .delete("/waitlists/:id", async (c) => {
    const { id } = c.req.param();
    const db = createDb(c.env.DB);

    const existing = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!existing) {
      throw Errors.WaitlistNotFound();
    }

    await db.delete(waitlists).where(eq(waitlists.id, id));

    return c.json({ success: true });
  })

  // Signups
  .get("/waitlists/:id/signups", zValidator("query", signupsQuerySchema), async (c) => {
    const { id } = c.req.param();
    const query = c.req.valid("query");
    const db = createDb(c.env.DB);

    const page = Math.max(1, parseInt(query.page || "1"));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || "50")));
    const search = query.search?.trim();
    const status = query.status;
    const sort = query.sort || "position";
    const order = query.order === "asc" ? "asc" : "desc";

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    const conditions = [eq(signups.waitlistId, id)];

    if (search) {
      conditions.push(like(signups.email, `%${search}%`));
    }

    if (status) {
      conditions.push(eq(signups.status, status));
    }

    const [{ total }] = await db
      .select({ total: count() })
      .from(signups)
      .where(and(...conditions));

    const orderFn = order === "asc" ? asc : desc;
    const orderColumn =
      sort === "email" ? signups.email :
      sort === "status" ? signups.status :
      sort === "createdAt" ? signups.createdAt :
      signups.position;

    const results = await db
      .select()
      .from(signups)
      .where(and(...conditions))
      .orderBy(orderFn(orderColumn))
      .limit(limit)
      .offset((page - 1) * limit);

    return c.json({
      signups: results,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  })

  .get("/waitlists/:id/signups/export", async (c) => {
    const { id } = c.req.param();
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    const allSignups = await db
      .select()
      .from(signups)
      .where(eq(signups.waitlistId, id))
      .orderBy(asc(signups.position));

    const customFieldKeys = (waitlist.customFields || []).map((f) => f.key);
    const headers = ["position", "email", "status", "referral_source", ...customFieldKeys, "confirmed_at", "created_at"];

    const rows = allSignups.map((s) => {
      const customData = (s.customData || {}) as Record<string, string>;
      return [
        s.position.toString(),
        s.email,
        s.status,
        s.referralSource || "",
        ...customFieldKeys.map((k) => customData[k] || ""),
        s.confirmedAt?.toISOString() || "",
        s.createdAt.toISOString(),
      ];
    });

    const csv = [
      headers.join(","),
      ...rows.map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(",")),
    ].join("\n");

    c.header("Content-Type", "text/csv");
    c.header("Content-Disposition", `attachment; filename="${waitlist.slug}-signups.csv"`);

    return c.body(csv);
  })

  .patch("/waitlists/:id/signups/:signupId", zValidator("json", updateSignupSchema), async (c) => {
    const { id, signupId } = c.req.param();
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    const signup = await db.query.signups.findFirst({
      where: and(eq(signups.id, signupId), eq(signups.waitlistId, id)),
    });

    if (!signup) {
      throw Errors.SignupNotFound();
    }

    const updates: Record<string, unknown> = {};

    if (body.status) {
      updates.status = body.status;
      if (body.status === "confirmed" && !signup.confirmedAt) {
        updates.confirmedAt = new Date();
      }
    }

    if (Object.keys(updates).length === 0) {
      return c.json({ signup });
    }

    const [updated] = await db
      .update(signups)
      .set(updates)
      .where(eq(signups.id, signupId))
      .returning();

    return c.json({ signup: updated });
  })

  // Manually assign a specific (usually reserved) position to an email. This
  // is the proper path for friends-and-family / early access / numbered drops:
  // the signup is inserted through the SAME machinery as a public join, so the
  // welcome campaign, operator notification, and webhook all fire. `position` is
  // immutable + UNIQUE per waitlist, so collisions are rejected (never a silent
  // reassignment). :id accepts a waitlist slug or id for CLI ergonomics.
  .post("/waitlists/:id/reserved", zValidator("json", assignReservedSchema), async (c) => {
    const { id } = c.req.param();
    const body = c.req.valid("json");
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: or(eq(waitlists.id, id), eq(waitlists.slug, id)),
    });
    if (!waitlist) throw Errors.WaitlistNotFound();

    const email = normalizeEmail(body.email);
    if (!isValidEmail(email)) throw Errors.InvalidEmail();

    const status = body.status ?? "confirmed";

    // Validate custom fields against the waitlist's schema, exactly as a public
    // signup does — required fields must be present, and only defined keys are
    // stored. Keeps the welcome campaign + emails whole.
    const customFields = waitlist.customFields || [];
    const customData: Record<string, string> = {};
    for (const field of customFields) {
      const value = body.customData?.[field.key];
      if (field.required && (!value || value.trim() === "")) {
        throw Errors.ValidationError(`${field.label} is required`);
      }
      if (value) customData[field.key] = value.trim();
    }

    // Email is unique per waitlist and a position is immutable — so we never
    // silently move an existing member. Surface their current number instead.
    const existingEmail = await db.query.signups.findFirst({
      where: and(eq(signups.waitlistId, waitlist.id), eq(signups.email, email)),
    });
    if (existingEmail) {
      throw Errors.ValidationError(
        `${email} is already on "${waitlist.slug}" at #${existingEmail.position} (${existingEmail.status}).`
      );
    }

    // Position is unique per waitlist (positions can't collide).
    const existingPos = await db.query.signups.findFirst({
      where: and(eq(signups.waitlistId, waitlist.id), eq(signups.position, body.position)),
    });
    if (existingPos) {
      throw Errors.ValidationError(
        `#${body.position} on "${waitlist.slug}" is already taken by ${existingPos.email}.`
      );
    }

    const reserved = waitlist.reservedPositions ?? 0;
    const withinReserved = body.position < reserved;

    // confirmed/invited members are "real" now; pending keeps a token so they
    // could still confirm (and gets no welcome — mirrors double-opt-in).
    const isConfirmed = status === "confirmed" || status === "invited";
    const confirmedAt = isConfirmed ? new Date() : null;
    const confirmationToken = isConfirmed ? null : generateToken();

    let newSignup;
    try {
      [newSignup] = await db
        .insert(signups)
        .values({
          waitlistId: waitlist.id,
          email,
          position: body.position,
          status,
          customData,
          referralSource: body.referralSource ?? "manual",
          ipAddress: null,
          userAgent: null,
          confirmationToken,
          confirmedAt,
        })
        .returning();
    } catch (err) {
      // UNIQUE(email)/UNIQUE(position) race between the checks above and insert.
      throw Errors.ValidationError(
        `Could not assign #${body.position} to ${email}: ${err instanceof Error ? err.message : "conflict"}`
      );
    }

    // Fire the same post-join hooks as a public, confirmed signup. All deferred
    // off the response path and fail-soft.
    const emailConfigured = isEmailConfigured(c.env);
    const wantWelcome = body.sendWelcome ?? true;
    const wantNotify = body.notify ?? true;
    const didWelcome = isConfirmed && wantWelcome && emailConfigured;
    const didNotify = isConfirmed && wantNotify;

    if (didWelcome) {
      const mctx = adminMailerCtx(c, db);
      c.executionCtx.waitUntil(
        (async () => {
          try {
            for (const campaign of listJoinCampaignsFor(waitlist.slug)) {
              const dbRow = await ensureCampaignRow(db, waitlist, campaign);
              await sendCampaignToSignup(mctx, waitlist, campaign, dbRow, newSignup);
            }
          } catch (e) {
            console.error("[Reserved] welcome campaign failed:", e);
          }
        })()
      );
    }

    if (didNotify) {
      c.executionCtx.waitUntil(
        notifyNewSignup({ env: c.env, baseUrl: getBaseUrl(c) }, waitlist, newSignup).catch((e) =>
          console.error("[Reserved] notification failed:", e)
        )
      );
    }

    if (waitlist.webhookUrl) {
      const url = waitlist.webhookUrl;
      c.executionCtx.waitUntil(
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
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
          }),
        })
          .then(() => undefined)
          .catch((e) => console.error("[Reserved] webhook failed:", e))
      );
    }

    return c.json({
      signup: newSignup,
      withinReserved,
      hooks: { welcome: didWelcome, notify: didNotify, webhook: !!waitlist.webhookUrl },
    });
  })

  // Stats
  .get("/waitlists/:id/stats", zValidator("query", statsQuerySchema), async (c) => {
    const { id } = c.req.param();
    const query = c.req.valid("query");
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    // Parse date range (default to last 30 days)
    // Use UTC consistently to avoid timezone issues
    const now = new Date();
    const toDateStr = query.to || now.toISOString().split('T')[0];
    const fromDateStr = query.from || new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Parse as UTC dates (add T00:00:00Z to ensure UTC parsing)
    const fromDate = new Date(fromDateStr + 'T00:00:00Z');
    const toDate = new Date(toDateStr + 'T23:59:59.999Z');

    // Convert to seconds (SQLite stores timestamps as seconds, not milliseconds)
    const fromTimestamp = Math.floor(fromDate.getTime() / 1000);
    const toTimestamp = Math.floor(toDate.getTime() / 1000);
    const periodLength = toTimestamp - fromTimestamp;

    // Previous period for comparison
    const prevFromTimestamp = fromTimestamp - periodLength;
    const prevToTimestamp = fromTimestamp - 1;

    // Get counts for current period
    const currentConditions = [
      eq(signups.waitlistId, id),
      sql`${signups.createdAt} >= ${fromTimestamp}`,
      sql`${signups.createdAt} <= ${toTimestamp}`,
    ];

    const currentStatusCounts = await db
      .select({
        status: signups.status,
        count: count(),
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(signups.status);

    const currentCounts = { total: 0, pending: 0, confirmed: 0, invited: 0 };
    for (const row of currentStatusCounts) {
      currentCounts[row.status as keyof typeof currentCounts] = row.count;
      currentCounts.total += row.count;
    }

    // Get counts for previous period (for comparison)
    let previousCounts = { total: 0, pending: 0, confirmed: 0, invited: 0 };
    if (query.compare === "true") {
      const prevConditions = [
        eq(signups.waitlistId, id),
        sql`${signups.createdAt} >= ${prevFromTimestamp}`,
        sql`${signups.createdAt} <= ${prevToTimestamp}`,
      ];

      const prevStatusCounts = await db
        .select({
          status: signups.status,
          count: count(),
        })
        .from(signups)
        .where(and(...prevConditions))
        .groupBy(signups.status);

      for (const row of prevStatusCounts) {
        previousCounts[row.status as keyof typeof previousCounts] = row.count;
        previousCounts.total += row.count;
      }
    }

    // Get all-time counts
    const allTimeStatusCounts = await db
      .select({
        status: signups.status,
        count: count(),
      })
      .from(signups)
      .where(eq(signups.waitlistId, id))
      .groupBy(signups.status);

    const allTimeCounts = { total: 0, pending: 0, confirmed: 0, invited: 0 };
    for (const row of allTimeStatusCounts) {
      allTimeCounts[row.status as keyof typeof allTimeCounts] = row.count;
      allTimeCounts.total += row.count;
    }

    // Daily signups for the period
    // Note: createdAt is stored in seconds (not milliseconds)
    const dailySignups = await db
      .select({
        date: sql<string>`DATE(${signups.createdAt}, 'unixepoch')`,
        count: count(),
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(sql`DATE(${signups.createdAt}, 'unixepoch')`)
      .orderBy(asc(sql`DATE(${signups.createdAt}, 'unixepoch')`));

    // Fill in missing dates with zeros (use UTC to avoid timezone issues)
    const filledDailySignups: { date: string; count: number; confirmed: number }[] = [];
    const dateMap = new Map(dailySignups.map(d => [d.date, { count: d.count, confirmed: d.confirmed }]));

    // Create a new date at UTC midnight for the start date
    const startDate = new Date(fromDateStr + 'T00:00:00Z');
    const endDate = new Date(toDateStr + 'T00:00:00Z');

    for (let d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      const data = dateMap.get(dateStr);
      filledDailySignups.push({
        date: dateStr,
        count: data?.count ?? 0,
        confirmed: data?.confirmed ?? 0,
      });
    }

    // Hourly distribution (what hours do signups happen)
    const hourlyDistribution = await db
      .select({
        hour: sql<number>`CAST(strftime('%H', ${signups.createdAt}, 'unixepoch') AS INTEGER)`,
        count: count(),
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(sql`strftime('%H', ${signups.createdAt}, 'unixepoch')`)
      .orderBy(asc(sql`strftime('%H', ${signups.createdAt}, 'unixepoch')`));

    // Source breakdown
    const sourceCounts = await db
      .select({
        source: signups.referralSource,
        count: count(),
        confirmed: sql<number>`SUM(CASE WHEN ${signups.status} IN ('confirmed', 'invited') THEN 1 ELSE 0 END)`,
      })
      .from(signups)
      .where(and(...currentConditions))
      .groupBy(signups.referralSource)
      .orderBy(desc(count()));

    // Today's signups
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayTimestamp = Math.floor(today.getTime() / 1000);
    const [todayResult] = await db
      .select({ count: count() })
      .from(signups)
      .where(and(eq(signups.waitlistId, id), sql`${signups.createdAt} >= ${todayTimestamp}`));

    // Calculate rates and changes
    const currentConfirmationRate = currentCounts.total > 0
      ? Math.round(((currentCounts.confirmed + currentCounts.invited) / currentCounts.total) * 100)
      : 0;

    const previousConfirmationRate = previousCounts.total > 0
      ? Math.round(((previousCounts.confirmed + previousCounts.invited) / previousCounts.total) * 100)
      : 0;

    const calculateChange = (current: number, previous: number) => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - previous) / previous) * 100);
    };

    return c.json({
      period: {
        from: fromDate.toISOString(),
        to: toDate.toISOString(),
      },
      counts: {
        current: currentCounts,
        previous: previousCounts,
        allTime: allTimeCounts,
        change: {
          total: calculateChange(currentCounts.total, previousCounts.total),
          confirmed: calculateChange(currentCounts.confirmed + currentCounts.invited, previousCounts.confirmed + previousCounts.invited),
        },
      },
      todaySignups: todayResult?.count || 0,
      confirmationRate: {
        current: currentConfirmationRate,
        previous: previousConfirmationRate,
        change: currentConfirmationRate - previousConfirmationRate,
      },
      dailySignups: filledDailySignups,
      hourlyDistribution: hourlyDistribution.map(h => ({ hour: h.hour, count: h.count })),
      sources: sourceCounts.map((s) => ({
        source: s.source || "direct",
        count: s.count,
        confirmed: s.confirmed,
        rate: s.count > 0 ? Math.round((s.confirmed / s.count) * 100) : 0,
      })),
    });
  })

  // ============ Campaigns (code-defined, top-level) ============
  // Campaigns live in code (src/campaigns); the DB only holds delivery state.
  // These endpoints read the code registry and join it to that state.

  // List campaigns with aggregated delivery/engagement stats (across lists).
  .get("/campaigns", async (c) => {
    const db = createDb(c.env.DB);
    const out = [];
    for (const def of listCampaigns()) {
      const [s] = await db
        .select({
          sent: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'sent' THEN 1 ELSE 0 END)`,
          failed: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'failed' THEN 1 ELSE 0 END)`,
          undeliverable: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'undeliverable' THEN 1 ELSE 0 END)`,
          opened: sql<number>`SUM(CASE WHEN ${emailMessages.firstOpenedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
          clicked: sql<number>`SUM(CASE WHEN ${emailMessages.firstClickedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        })
        .from(emailMessages)
        .innerJoin(emailCampaigns, eq(emailMessages.campaignId, emailCampaigns.id))
        .where(eq(emailCampaigns.key, def.key));
      out.push({
        key: def.key,
        name: def.name,
        kind: def.kind,
        subject: def.subject,
        lists: def.audience.lists,
        trigger: def.trigger?.type ?? "manual",
        sent: s?.sent ?? 0,
        failed: s?.failed ?? 0,
        undeliverable: s?.undeliverable ?? 0,
        opened: s?.opened ?? 0,
        clicked: s?.clicked ?? 0,
      });
    }
    return c.json({ campaigns: out });
  })

  // One campaign: definition + audience preview (remaining) + stats.
  .get("/campaigns/:key", async (c) => {
    const { key } = c.req.param();
    const db = createDb(c.env.DB);
    const def = getCampaign(key);
    if (!def) throw Errors.NotFound("Campaign");

    const { targets, missing } = await resolveCampaignTargets(db, def);
    const remaining = await remainingFor(db, targets);

    const [stats] = await db
      .select({
        sent: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'sent' THEN 1 ELSE 0 END)`,
        failed: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'failed' THEN 1 ELSE 0 END)`,
        undeliverable: sql<number>`SUM(CASE WHEN ${emailMessages.status} = 'undeliverable' THEN 1 ELSE 0 END)`,
        opened: sql<number>`SUM(CASE WHEN ${emailMessages.firstOpenedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        clicked: sql<number>`SUM(CASE WHEN ${emailMessages.firstClickedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
      })
      .from(emailMessages)
      .innerJoin(emailCampaigns, eq(emailMessages.campaignId, emailCampaigns.id))
      .where(eq(emailCampaigns.key, key));

    // Unsubscribes attributed to this campaign: distinct messages of this
    // campaign that have an "unsubscribe" event (from email_events).
    const [unsubRow] = await db
      .select({
        unsubscribed: sql<number>`COUNT(DISTINCT ${emailEvents.messageId})`,
      })
      .from(emailEvents)
      .innerJoin(emailMessages, eq(emailEvents.messageId, emailMessages.id))
      .innerJoin(emailCampaigns, eq(emailMessages.campaignId, emailCampaigns.id))
      .where(and(eq(emailCampaigns.key, key), eq(emailEvents.type, "unsubscribe")));

    return c.json({
      campaign: {
        key: def.key,
        name: def.name,
        kind: def.kind,
        subject: def.subject,
        preheader: def.preheader ?? null,
        lists: def.audience.lists,
        trigger: def.trigger?.type ?? "manual",
      },
      remaining,
      missingLists: missing,
      stats: {
        sent: stats?.sent ?? 0,
        failed: stats?.failed ?? 0,
        undeliverable: stats?.undeliverable ?? 0,
        opened: stats?.opened ?? 0,
        clicked: stats?.clicked ?? 0,
        unsubscribed: unsubRow?.unsubscribed ?? 0,
      },
    });
  })

  // Render a campaign to HTML for the dashboard live-preview (an iframe src).
  // Reuses the exact mailer render path (the campaign's own React Email
  // template + the shared Layout) with synthetic per-recipient props, themed by
  // a real waitlist (?waitlist=<slug|id>) so the preview matches production.
  .get("/campaigns/:key/preview", async (c) => {
    const { key } = c.req.param();
    const def = getCampaign(key);
    if (!def) throw Errors.NotFound("Campaign");
    const db = createDb(c.env.DB);

    // Prefer an explicit ?waitlist=, else the campaign's first audience list,
    // else a synthetic stand-in so the preview always renders.
    const wlParam = c.req.query("waitlist") || def.audience.lists[0] || "";
    let waitlist = wlParam
      ? await db.query.waitlists.findFirst({
          where: or(eq(waitlists.slug, wlParam), eq(waitlists.id, wlParam)),
        })
      : undefined;
    if (!waitlist) {
      waitlist = {
        id: "preview",
        name: def.name || "Your list",
        slug: wlParam || "your-list",
        logoUrl: null,
        primaryColor: "#6366f1",
      } as Waitlist;
    }

    const props = sampleProps(waitlist, getBaseUrl(c));
    const html = await render(React.createElement(def.template, props));
    return c.html(html);
  })

  // Send / backfill a campaign to its audience (one batch). Idempotent +
  // re-runnable: resolves audience.lists → eligible recipients (minus opted-out,
  // minus already-sent), so a CLI can loop this until `remaining` is 0.
  .post("/campaigns/:key/send", zValidator("json", sendCampaignSchema), async (c) => {
    const { key } = c.req.param();
    const { limit = 20, dryRun = false, signupId, email, test = false } = c.req.valid("json");
    const db = createDb(c.env.DB);

    const def = getCampaign(key);
    if (!def) throw Errors.NotFound("Campaign");

    // A test send re-fires past the already-sent guard, so it only makes sense
    // for a single, explicitly-named recipient — never the whole audience.
    if (test && !signupId && !email) {
      throw Errors.ValidationError("A test send requires a single recipient (email or signupId).");
    }

    const mctx = adminMailerCtx(c, db);
    const { targets, missing } = await resolveCampaignTargets(db, def);

    // Single recipient (resend/test), located across the campaign's lists.
    if (signupId || email) {
      const needle = email ? normalizeEmail(email) : null;
      for (const t of targets) {
        const where = signupId
          ? and(eq(signups.id, signupId), eq(signups.waitlistId, t.waitlist.id))
          : and(eq(signups.email, needle!), eq(signups.waitlistId, t.waitlist.id));
        const s = await db.query.signups.findFirst({ where });
        if (!s) continue;
        if (dryRun) {
          return c.json({
            campaign: key,
            dryRun: true,
            target: { position: s.position, email: s.email, list: t.waitlist.slug },
          });
        }
        const outcome = test
          ? await sendCampaignTest(mctx, t.waitlist, def, s)
          : await sendCampaignToSignup(mctx, t.waitlist, def, t.dbCampaign, s);
        return c.json({
          campaign: key,
          test: test || undefined,
          processed: 1,
          sent: outcome.status === "sent" ? 1 : 0,
          skipped: outcome.status === "skipped" ? 1 : 0,
          failed: outcome.status === "failed" ? 1 : 0,
          outcome,
        });
      }
      throw Errors.SignupNotFound();
    }

    const remainingBefore = await remainingFor(db, targets);

    if (dryRun) {
      const sample: { position: number; email: string; list: string }[] = [];
      for (const t of targets) {
        if (sample.length >= 10) break;
        const rows = await db
          .select({ position: signups.position, email: signups.email })
          .from(signups)
          .where(eligibleFor(t.waitlist.id, t.dbCampaign.id))
          .orderBy(asc(signups.position))
          .limit(10 - sample.length);
        sample.push(...rows.map((r) => ({ ...r, list: t.waitlist.slug })));
      }
      return c.json({
        campaign: key,
        dryRun: true,
        remaining: remainingBefore,
        batchLimit: limit,
        missingLists: missing,
        sample,
      });
    }

    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let rateLimited = false;
    let fatal: string | undefined; // a global config/payload error → stop, needs operator
    let budget = limit;
    const errors: { position: number; error: string }[] = [];

    // Drain each target list in turn, up to the shared batch budget. Throttle /
    // global-config errors abort the whole batch (every remaining send fails
    // identically); recipient-specific errors just continue.
    outer: for (const t of targets) {
      if (budget <= 0) break;
      const batch = await db
        .select()
        .from(signups)
        .where(eligibleFor(t.waitlist.id, t.dbCampaign.id))
        .orderBy(asc(signups.position))
        .limit(budget);
      for (const s of batch) {
        const outcome = await sendCampaignToSignup(mctx, t.waitlist, def, t.dbCampaign, s);
        budget--;
        if (outcome.status === "sent") sent++;
        else if (outcome.status === "skipped") skipped++;
        else {
          failed++;
          errors.push({ position: s.position, error: outcome.error });
          const code = outcome.code;
          if (code && THROTTLE_ERROR_CODES.has(code)) {
            rateLimited = true;
            break outer;
          }
          if (code && FATAL_BATCH_ERROR_CODES.has(code)) {
            fatal = outcome.error;
            break outer;
          }
        }
      }
    }

    const remaining = await remainingFor(db, targets);
    return c.json({
      campaign: key,
      eligibleBefore: remainingBefore,
      processed: sent + failed + skipped,
      sent,
      failed,
      skipped,
      rateLimited,
      ...(fatal ? { fatal } : {}),
      remaining,
      missingLists: missing,
      errors: errors.slice(0, 10),
    });
  })

  // Per-recipient delivery log for a campaign (across its lists).
  .get("/campaigns/:key/messages", zValidator("query", messagesQuerySchema), async (c) => {
    const { key } = c.req.param();
    const query = c.req.valid("query");
    const db = createDb(c.env.DB);

    const page = Math.max(1, parseInt(query.page || "1"));
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || "50")));

    const [{ total }] = await db
      .select({ total: count() })
      .from(emailMessages)
      .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailMessages.campaignId))
      .where(eq(emailCampaigns.key, key));

    const rows = await db
      .select({
        id: emailMessages.id,
        toEmail: emailMessages.toEmail,
        position: signups.position,
        list: waitlists.slug,
        subject: emailMessages.subject,
        status: emailMessages.status,
        error: emailMessages.error,
        sentAt: emailMessages.sentAt,
        firstOpenedAt: emailMessages.firstOpenedAt,
        openCount: emailMessages.openCount,
        firstClickedAt: emailMessages.firstClickedAt,
        clickCount: emailMessages.clickCount,
      })
      .from(emailMessages)
      .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailMessages.campaignId))
      .leftJoin(signups, eq(signups.id, emailMessages.signupId))
      .leftJoin(waitlists, eq(waitlists.id, emailMessages.waitlistId))
      .where(eq(emailCampaigns.key, key))
      // id tiebreaks createdAt — a bulk send stamps many rows in the same
      // second, and without a stable secondary key offset paging would skip or
      // repeat rows across pages.
      .orderBy(desc(emailMessages.createdAt), desc(emailMessages.id))
      .limit(limit)
      .offset((page - 1) * limit);

    return c.json({
      messages: rows,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })

  // Per-recipient message log (who got what, opens/clicks). Powers the
  // "what emails have we sent this person" view.
  .get("/waitlists/:id/messages", zValidator("query", messagesQuerySchema), async (c) => {
    const { id } = c.req.param();
    const query = c.req.valid("query");
    const db = createDb(c.env.DB);

    const page = Math.max(1, parseInt(query.page || "1"));
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || "50")));

    const conditions = [eq(emailMessages.waitlistId, id)];
    if (query.campaign) {
      const campaign = await db.query.emailCampaigns.findFirst({
        where: and(eq(emailCampaigns.waitlistId, id), eq(emailCampaigns.key, query.campaign)),
      });
      if (!campaign) throw Errors.NotFound("Campaign");
      conditions.push(eq(emailMessages.campaignId, campaign.id));
    }

    const [{ total }] = await db
      .select({ total: count() })
      .from(emailMessages)
      .where(and(...conditions));

    const rows = await db
      .select({
        id: emailMessages.id,
        toEmail: emailMessages.toEmail,
        position: signups.position,
        campaignKey: emailCampaigns.key,
        subject: emailMessages.subject,
        status: emailMessages.status,
        error: emailMessages.error,
        sentAt: emailMessages.sentAt,
        firstOpenedAt: emailMessages.firstOpenedAt,
        openCount: emailMessages.openCount,
        firstClickedAt: emailMessages.firstClickedAt,
        clickCount: emailMessages.clickCount,
      })
      .from(emailMessages)
      .leftJoin(signups, eq(signups.id, emailMessages.signupId))
      .leftJoin(emailCampaigns, eq(emailCampaigns.id, emailMessages.campaignId))
      .where(and(...conditions))
      .orderBy(desc(emailMessages.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);

    return c.json({
      messages: rows,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })

  // Email Preview
  .get("/waitlists/:id/emails/:template/preview", async (c) => {
    const { id, template } = c.req.param();
    const db = createDb(c.env.DB);

    const waitlist = await db.query.waitlists.findFirst({
      where: eq(waitlists.id, id),
    });

    if (!waitlist) {
      throw Errors.WaitlistNotFound();
    }

    // Transactional templates only. Marketing/announcement campaigns preview
    // via GET /api/admin/campaigns/:key/preview (their own React Email render).
    const validTemplates = ["confirmation", "admin-notification"];
    if (!validTemplates.includes(template)) {
      throw Errors.NotFound("Email template");
    }

    const email = c.req.query("email") || "test@example.com";
    const position = parseInt(c.req.query("position") || "47");

    const html = await renderEmailPreview(
      template as "confirmation" | "admin-notification",
      waitlist,
      { email, position },
      getBaseUrl(c)
    );

    c.header("Content-Type", "text/html");
    return c.body(html);
  });

export default adminRoutes;
export type AdminRoutes = typeof adminRoutes;
