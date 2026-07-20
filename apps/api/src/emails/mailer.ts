import { render } from "@react-email/render";
import * as React from "react";
import { and, eq } from "drizzle-orm";
import { resolveIdentity } from "@d4mr/0list-config";
import type { Database } from "../db";
import { emailCampaigns, emailMessages, signups } from "../db";
import type { Env } from "../bindings";
import type { EmailCampaign, Signup, Waitlist } from "../db/schema";
import type { CampaignDefinition, CampaignTemplateProps } from "../campaigns/types";
import { listCampaigns, WELCOME_CAMPAIGN_KEY } from "../campaigns";
import { waitlistConfig } from "../config";
import { clickUrl, pixelUrl, trackingSecret } from "../lib/tracking";
import { signToken } from "../lib/signed-token";
import { customFieldName } from "../lib/utils";
import { captureEvent } from "../lib/posthog";
import { sendMail, isEmailConfigured } from "./transport";

export { WELCOME_CAMPAIGN_KEY };
// Re-exported so existing importers (./send.ts, routes) keep getting it from
// here; the canonical definition now lives in ./transport.ts.
export { isEmailConfigured };

// A 1×1 transparent GIF data URI. Used as the pixel for TRANSACTIONAL campaigns
// (no open tracking, no network hit) so a shared layout's <Img> is a harmless
// no-op without special-casing the template.
const BLANK_PIXEL =
  "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

export interface MailerContext {
  env: Env;
  db: Database;
  baseUrl: string; // origin of THIS worker, for tracking + unsubscribe URLs
  // For waitUntil(...) — analytics/DB writes that outlive the response.
  defer: (p: Promise<unknown>) => void;
}

/** Code campaigns auto-sent to each new confirmed member of a given list. */
export function listJoinCampaignsFor(slug: string): CampaignDefinition[] {
  return listCampaigns().filter(
    (c) => c.trigger?.type === "list-join" && c.audience.lists.includes(slug)
  );
}

/**
 * Find-or-create the DB *state* row for a code campaign on a given list. The
 * row exists only to anchor email_messages (FK + idempotency) and cache the
 * display name/subject; the campaign's content/identity live in code. Lazy +
 * race-safe, like the old per-waitlist welcome materialization.
 */
export async function ensureCampaignRow(
  db: Database,
  waitlist: Waitlist,
  campaign: CampaignDefinition
): Promise<EmailCampaign> {
  const existing = await db.query.emailCampaigns.findFirst({
    where: and(eq(emailCampaigns.waitlistId, waitlist.id), eq(emailCampaigns.key, campaign.key)),
  });
  if (existing) return existing;

  const [created] = await db
    .insert(emailCampaigns)
    .values({
      waitlistId: waitlist.id,
      key: campaign.key,
      name: campaign.name,
      subject: campaign.subject,
      preheader: campaign.preheader ?? null,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const winner = await db.query.emailCampaigns.findFirst({
    where: and(eq(emailCampaigns.waitlistId, waitlist.id), eq(emailCampaigns.key, campaign.key)),
  });
  if (!winner) throw new Error(`Failed to materialize campaign row for "${campaign.key}"`);
  return winner;
}

interface ResolvedIdentity {
  from?: string;
  fromName?: string;
  replyTo?: string;
  pageUrl?: string;
  postalAddress?: string;
  unsubMailto?: string;
}

function envIdentityDefaults(env: Env): ResolvedIdentity {
  return {
    from: env.EMAIL_FROM,
    fromName: env.EMAIL_FROM_NAME,
    replyTo: env.EMAIL_REPLY_TO,
    pageUrl: env.WAITLIST_PAGE_URL,
    postalAddress: env.EMAIL_POSTAL_ADDRESS,
    unsubMailto: env.EMAIL_UNSUB_MAILTO,
  };
}

interface RenderResult {
  html: string;
  text: string;
  unsubscribeUrl: string;
}

async function renderCampaign(
  ctx: MailerContext,
  waitlist: Waitlist,
  campaign: CampaignDefinition,
  identity: ResolvedIdentity,
  signup: Signup,
  messageId: string
): Promise<RenderResult> {
  const { env, baseUrl } = ctx;
  const secret = trackingSecret(env);
  const bulk = campaign.kind === "bulk";

  if (!identity.postalAddress) {
    console.warn(
      "[mailer] no postal address (list identity / EMAIL_POSTAL_ADDRESS) — footer omits the legally-required address."
    );
  }

  // Per-recipient signed values. Transactional campaigns get no real open
  // pixel and a direct (un-wrapped) CTA, so they read as 1:1 mail.
  const unsubscribeUrl = `${baseUrl}/api/u/${await signToken(secret, "unsub", signup.id, messageId)}`;
  const pixel = bulk ? pixelUrl(baseUrl, messageId) : BLANK_PIXEL;

  let ctaUrl: string | undefined;
  if (campaign.ctaTarget) {
    // Campaign-owned CTA destination — used verbatim. Click-wrapped for bulk so
    // the click is tracked; direct for transactional.
    ctaUrl = bulk
      ? await clickUrl(baseUrl, secret, messageId, campaign.ctaTarget)
      : campaign.ctaTarget;
  } else if (identity.pageUrl) {
    // Default CTA → the list's landing page, tagged with the campaign key.
    const target = `${identity.pageUrl}?ref=email&c=${encodeURIComponent(campaign.key)}`;
    ctaUrl = bulk ? await clickUrl(baseUrl, secret, messageId, target) : target;
  }

  const props: CampaignTemplateProps = {
    email: signup.email,
    firstName: customFieldName(signup.customData, true) ?? undefined,
    position: signup.position,
    listName: waitlist.name,
    listSlug: waitlist.slug,
    primaryColor: waitlist.primaryColor || "#6366f1",
    logoUrl: waitlist.logoUrl || undefined,
    unsubscribeUrl,
    pixelUrl: pixel,
    ctaUrl,
    postalAddress: identity.postalAddress,
    preheader: campaign.preheader,
  };

  const html = await render(React.createElement(campaign.template, props));
  const text = campaign.text ? campaign.text(props) : defaultText(props);
  return { html, text, unsubscribeUrl };
}

function defaultText(props: CampaignTemplateProps): string {
  return (
    (props.preheader ? `${props.preheader}\n\n` : "") +
    (props.ctaUrl ? `${props.ctaUrl}\n\n` : "") +
    `Unsubscribe: ${props.unsubscribeUrl}${props.postalAddress ? `\n${props.postalAddress}` : ""}`
  );
}

// Interpolate per-recipient fields into a campaign subject. Placeholders:
//   {firstName}  recipient's first name ("" if unknown — tidied away)
//   {number}     zero-padded position (e.g. 0042)
//   {position}   raw position
//   {listName}   the waitlist's display name
// Absent {firstName} is cleaned up so there are no dangling commas / double
// spaces / leading punctuation, then the first letter is capitalized.
function fillSubject(
  template: string,
  opts: { firstName?: string; position?: number; listName?: string }
): string {
  const pos = opts.position ?? 0;
  const s = template
    .replace(/\{number\}/g, String(pos).padStart(4, "0"))
    .replace(/\{position\}/g, String(pos))
    .replace(/\{listName\}/g, opts.listName ?? "")
    .replace(/\{firstName\}/g, opts.firstName ?? "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/,\s*,/g, ",")
    .replace(/^[\s,;:–—-]+|[\s,;:]+$/g, "")
    .trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type SendOutcome =
  | { status: "sent"; messageId: string }
  | { status: "skipped"; reason: "already_sent" | "unsubscribed" | "in_progress" }
  // `code` is the Cloudflare error code (E_*) when the provider supplied one,
  // so callers (the batch loop) can decide whether to abort vs. continue.
  | { status: "failed"; error: string; code?: string };

// Recipient is the problem (not in allow-list, suppressed, or the address/
// domain doesn't exist) → mark "undeliverable" (terminal). Everything else is
// "failed" (retryable, our fix).
//
// E_DELIVERY_FAILED is a delivery-time SMTP failure — for us that's almost
// always a dead recipient (a domain/mailbox that doesn't exist, e.g. a
// "gmail.con" typo). It MUST be terminal: retrying never reaches a dead
// address, and every retry is another hard bounce that erodes our sender
// reputation. Cloudflare already retries genuinely-transient (soft) bounces
// internally with backoff before ever surfacing a failure to us, and a
// hard-bounced address it has suppressed comes back as E_RECIPIENT_SUPPRESSED
// on the next attempt — so treating a surfaced E_DELIVERY_FAILED as retryable
// here only re-bounces dead addresses. (A truly transient failure that slips
// through can be re-queued by an operator; that's far cheaper than the
// retry-forever-to-a-dead-address loop this prevents.)
const TERMINAL_RECIPIENT_ERROR_CODES = new Set([
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_SUPPRESSED",
  "E_DELIVERY_FAILED",
]);

/**
 * Idempotently send a code `campaign` to one `signup` on `waitlist`, using the
 * DB state row `dbCampaign` (FK + idempotency anchor). AT-MOST-ONCE delivery —
 * the atomic-claim state machine is unchanged from before; only the render
 * (code template) and identity (campaign→list→env) are new.
 */
export async function sendCampaignToSignup(
  ctx: MailerContext,
  waitlist: Waitlist,
  campaign: CampaignDefinition,
  dbCampaign: EmailCampaign,
  signup: Signup
): Promise<SendOutcome> {
  const { env, db } = ctx;
  if (!isEmailConfigured(env)) {
    return { status: "failed", error: "no email transport configured (EMAIL binding + EMAIL_FROM)" };
  }

  // Effective sender identity: campaign override → list config → env default.
  const listCfg = await waitlistConfig(env, waitlist.slug);
  const identity = resolveIdentity(campaign.identity, listCfg.identity, envIdentityDefaults(env));
  if (!identity.from) {
    return { status: "failed", error: "no sender address configured (list identity / EMAIL_FROM)" };
  }

  // Re-read the signup fresh (TOCTOU: honor an unsubscribe in the batch gap).
  const live = await db.query.signups.findFirst({ where: eq(signups.id, signup.id) });
  if (!live) return { status: "failed", error: "signup not found" };
  if (live.unsubscribedAt) return { status: "skipped", reason: "unsubscribed" };
  signup = live;

  const subject = fillSubject(campaign.subject, {
    firstName: customFieldName(signup.customData, true) ?? undefined,
    position: signup.position,
    listName: waitlist.name,
  });

  const existing = await db.query.emailMessages.findFirst({
    where: and(eq(emailMessages.signupId, signup.id), eq(emailMessages.campaignId, dbCampaign.id)),
  });
  if (existing?.status === "sent") return { status: "skipped", reason: "already_sent" };

  // --- Atomic claim. Exactly one caller proceeds to deliver. ---
  let messageId: string;
  if (!existing) {
    const [claim] = await db
      .insert(emailMessages)
      .values({
        id: crypto.randomUUID(),
        waitlistId: waitlist.id,
        campaignId: dbCampaign.id,
        signupId: signup.id,
        toEmail: signup.email,
        subject,
        status: "pending",
      })
      .onConflictDoNothing()
      .returning();
    if (!claim) return { status: "skipped", reason: "in_progress" };
    messageId = claim.id;
  } else if (existing.status === "failed") {
    const [claim] = await db
      .update(emailMessages)
      .set({ status: "pending", error: null })
      .where(and(eq(emailMessages.id, existing.id), eq(emailMessages.status, "failed")))
      .returning();
    if (!claim) return { status: "skipped", reason: "in_progress" };
    messageId = existing.id;
  } else {
    // "pending" (in flight / stranded) or "undeliverable" (terminal): hands off.
    return { status: "skipped", reason: "in_progress" };
  }

  // --- Deliver. Render + provider call. On failure the email was NOT sent. ---
  let res: { messageId?: string } | undefined;
  try {
    const { html, text, unsubscribeUrl } = await renderCampaign(
      ctx,
      waitlist,
      campaign,
      identity,
      signup,
      messageId
    );

    // List-Unsubscribe is a bulk/marketing signal — only on bulk campaigns.
    // Transactional campaigns omit it (and the pixel) to read as 1:1 mail.
    const headers: Record<string, string> =
      campaign.kind === "bulk"
        ? {
            "List-Unsubscribe":
              `<${unsubscribeUrl}>` +
              (identity.unsubMailto ? `, <mailto:${identity.unsubMailto}?subject=unsubscribe>` : ""),
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : {};

    res = await sendMail(env, listCfg.transport, {
      to: signup.email,
      from: { email: identity.from, name: identity.fromName || waitlist.name },
      ...(identity.replyTo ? { replyTo: identity.replyTo } : {}),
      subject,
      html,
      text,
      ...(Object.keys(headers).length ? { headers } : {}),
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const raw = err instanceof Error ? err.message : String(err);
    const message = code ? `${code}: ${raw}` : raw;
    const terminal = isTerminalRecipientError(code);
    await db
      .update(emailMessages)
      .set({ status: terminal ? "undeliverable" : "failed", error: message })
      .where(eq(emailMessages.id, messageId))
      .catch(() => {});
    // A hard suppression / spam complaint stops mail to this person on EVERY
    // campaign — set the global opt-out, not just this campaign's terminal row.
    if (code === "E_RECIPIENT_SUPPRESSED") {
      await db
        .update(signups)
        .set({ unsubscribedAt: new Date() })
        .where(eq(signups.id, signup.id))
        .catch(() => {});
    }
    console.error(
      `[mailer] send ${terminal ? "undeliverable" : "failed"} for ${signup.email}:`,
      message
    );
    return { status: "failed", error: message, code };
  }

  // Delivered. Record it. If THIS write fails we must NOT mark failed (would
  // re-send a delivered email) — leave "pending" (backfill never reselects it).
  try {
    await db
      .update(emailMessages)
      .set({
        status: "sent",
        sentAt: new Date(),
        providerMessageId: res?.messageId ?? null,
        error: null,
        toEmail: signup.email,
        subject,
      })
      .where(eq(emailMessages.id, messageId));
  } catch (dbErr) {
    console.error(
      `[mailer] delivered to ${signup.email} but failed to record 'sent' (left pending; will NOT resend):`,
      dbErr
    );
  }

  ctx.defer(
    captureEvent(env, "email_sent", signup.email, {
      campaign: campaign.key,
      waitlist: waitlist.slug,
      position: signup.position,
      message_id: messageId,
    })
  );

  return { status: "sent", messageId };
}

/**
 * Operator TEST send: render + deliver a campaign to ONE already-existing
 * signup WITHOUT touching the email_messages idempotency state — no dedup, no
 * row writes, nothing recorded. So it can be fired repeatedly at the same
 * person while iterating on a template, and an already-sent recipient is NOT
 * skipped (the whole point: the audience sender refuses to re-send).
 *
 * The signup must already exist — the caller looks it up and fails if absent;
 * we deliberately do NOT create one. The email is byte-for-byte what production
 * sends; only the ephemeral message id differs, and unsub/open/click tokens,
 * while validly signed, anchor to no row (an unsub click no-ops; opens/clicks
 * aren't persisted). Opt-out is still honoured.
 *
 * NOT for the audience path — that's `sendCampaignToSignup` (at-most-once).
 */
export async function sendCampaignTest(
  ctx: MailerContext,
  waitlist: Waitlist,
  campaign: CampaignDefinition,
  signup: Signup
): Promise<SendOutcome> {
  const { env } = ctx;
  if (!isEmailConfigured(env)) {
    return { status: "failed", error: "no email transport configured (EMAIL binding + EMAIL_FROM)" };
  }
  if (signup.unsubscribedAt) return { status: "skipped", reason: "unsubscribed" };

  const listCfg = await waitlistConfig(env, waitlist.slug);
  const identity = resolveIdentity(campaign.identity, listCfg.identity, envIdentityDefaults(env));
  if (!identity.from) {
    return { status: "failed", error: "no sender address configured (list identity / EMAIL_FROM)" };
  }

  // Ephemeral id: unsub/pixel/click tokens sign against it and stay valid, but
  // it anchors to NO row, so nothing is recorded.
  const messageId = crypto.randomUUID();
  const subject = fillSubject(campaign.subject, {
    firstName: customFieldName(signup.customData, true) ?? undefined,
    position: signup.position,
    listName: waitlist.name,
  });

  try {
    const { html, text, unsubscribeUrl } = await renderCampaign(
      ctx,
      waitlist,
      campaign,
      identity,
      signup,
      messageId
    );
    const headers: Record<string, string> =
      campaign.kind === "bulk"
        ? {
            "List-Unsubscribe":
              `<${unsubscribeUrl}>` +
              (identity.unsubMailto ? `, <mailto:${identity.unsubMailto}?subject=unsubscribe>` : ""),
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : {};
    const res = await sendMail(env, listCfg.transport, {
      to: signup.email,
      from: { email: identity.from, name: identity.fromName || waitlist.name },
      ...(identity.replyTo ? { replyTo: identity.replyTo } : {}),
      subject,
      html,
      text,
      ...(Object.keys(headers).length ? { headers } : {}),
    });
    return { status: "sent", messageId: res?.messageId ?? messageId };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const raw = err instanceof Error ? err.message : String(err);
    return { status: "failed", error: code ? `${code}: ${raw}` : raw, code };
  }
}

export function isTerminalRecipientError(code?: string): boolean {
  return !!code && TERMINAL_RECIPIENT_ERROR_CODES.has(code);
}
