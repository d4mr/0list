import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import type { CustomField } from "../bindings";

// Waitlists table
export const waitlists = sqliteTable("waitlists", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),

  // Branding
  logoUrl: text("logo_url"),
  primaryColor: text("primary_color").default("#6366f1"),

  // Behavior
  doubleOptIn: integer("double_opt_in", { mode: "boolean" }).default(true),
  redirectUrl: text("redirect_url"),

  // Reserve positions 0..N-1 for manual assignment (friends & family,
  // numbered drops, etc.). Public signups start at `reservedPositions`.
  // e.g. reservedPositions = 100 → public signups get #100, #101, ...
  // and #0..#99 are available for manual inserts via the admin.
  reservedPositions: integer("reserved_positions").default(0),

  // Custom fields schema (JSON)
  customFields: text("custom_fields", { mode: "json" })
    .$type<CustomField[]>()
    .default([]),

  // Notifications. Admin email + Discord notifications are now config-driven
  // (config/waitlists.jsonc → notifications); this is the generic JSON webhook
  // fired on signup/confirm (see public.ts).
  webhookUrl: text("webhook_url"),

  // Email customization (used by the confirmation + admin-notification senders;
  // campaign subjects/identity live in code now, not here).
  emailFromName: text("email_from_name"),
  emailSubjectConfirmation: text("email_subject_confirmation"),

  // Security
  allowedOrigins: text("allowed_origins", { mode: "json" })
    .$type<string[]>()
    .default([]),

  // Timestamps
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Signups table
export const signups = sqliteTable(
  "signups",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    waitlistId: text("waitlist_id")
      .notNull()
      .references(() => waitlists.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /**
     * The member's position on the list — assigned once at insert, never
     * recomputed. Pairs with a UNIQUE(waitlistId, position) constraint below
     * so a position can never change or collide within a waitlist.
     */
    position: integer("position").notNull(),
    status: text("status", { enum: ["pending", "confirmed", "invited"] })
      .notNull()
      .default("pending"),

    // Custom field values (JSON)
    customData: text("custom_data", { mode: "json" })
      .$type<Record<string, string>>()
      .default({}),

    // Tracking
    referralSource: text("referral_source"), // tag: "producthunt", "twitter"
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),

    // Confirmation
    confirmationToken: text("confirmation_token"),
    confirmedAt: integer("confirmed_at", { mode: "timestamp" }),

    // Opt-out. Set when the recipient unsubscribes (one-click List-
    // Unsubscribe or the footer link). Once set, NO campaign mail is sent
    // to this signup — honored across every campaign, promptly. Nullable;
    // null = subscribed.
    unsubscribedAt: integer("unsubscribed_at", { mode: "timestamp" }),

    // Timestamps
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("waitlist_email_unique").on(table.waitlistId, table.email),
    // Position is immutable per signup; this uniqueness guarantees a
    // position can never be duplicated within a waitlist, even under racy
    // concurrent inserts.
    uniqueIndex("waitlist_position_unique").on(table.waitlistId, table.position),
    index("status_idx").on(table.status),
    index("confirmation_token_idx").on(table.confirmationToken),
    index("created_at_idx").on(table.createdAt),
  ]
);

// Email campaigns table
//
// A campaign is ONE distinct email we send to (some of) a waitlist's
// signups. "welcome" is just the first campaign — auto-created per
// waitlist and auto-sent on signup. Every future blast is a new row,
// reusing the exact same send/backfill machinery. Idempotency lives on
// email_messages.UNIQUE(signupId, campaignId): a signup gets each
// campaign at most once, so backfilling is "send to signups with no
// message for this campaign" and is always safe to re-run.
export const emailCampaigns = sqliteTable(
  "email_campaigns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    waitlistId: text("waitlist_id")
      .notNull()
      .references(() => waitlists.id, { onDelete: "cascade" }),

    // Stable per-waitlist handle used by the CLI/API to target a
    // campaign (e.g. "welcome", "launch-2026"). UNIQUE(waitlistId, key).
    key: text("key").notNull(),
    name: text("name").notNull(),

    // The renderer + content live in code (src/campaigns); these are a cached
    // display copy of the code def, written when the row is materialized.
    subject: text("subject").notNull(),
    preheader: text("preheader"),

    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("campaign_waitlist_key_unique").on(table.waitlistId, table.key),
    index("campaign_waitlist_idx").on(table.waitlistId),
  ]
);

// Email messages table
//
// One row per (signup, campaign) send attempt. The UNIQUE constraint is
// the heart of the system: it makes auto-send and backfill converge —
// you can re-run a blast a hundred times and nobody is emailed twice.
// Open/click summaries are denormalized here for cheap reads; the raw
// stream lives in email_events.
export const emailMessages = sqliteTable(
  "email_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    waitlistId: text("waitlist_id")
      .notNull()
      .references(() => waitlists.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => emailCampaigns.id, { onDelete: "cascade" }),
    signupId: text("signup_id")
      .notNull()
      .references(() => signups.id, { onDelete: "cascade" }),

    // Snapshot of the recipient + subject at send time (signups can in
    // principle change; the log should reflect what we actually sent).
    toEmail: text("to_email").notNull(),
    subject: text("subject").notNull(),

    // Delivery state machine:
    //  - "pending":       claimed, provider call in flight (or stranded by a
    //                     crash). Treated as maybe-delivered → NEVER auto-
    //                     retried, so a crash mid-send can't cause a duplicate.
    //  - "sent":          provider accepted it. Terminal.
    //  - "failed":        provider returned a TRANSIENT error → retryable.
    //  - "undeliverable": provider returned a PERMANENT error (bad address,
    //                     suppressed, validation) → terminal, never retried.
    // Backfill (eligibleFor) selects signups whose latest row is "failed" or
    // absent; "pending"/"sent"/"undeliverable" are all excluded.
    status: text("status", {
      enum: ["pending", "sent", "failed", "undeliverable"],
    }).notNull(),
    providerMessageId: text("provider_message_id"),
    error: text("error"),

    sentAt: integer("sent_at", { mode: "timestamp" }),

    // First-touch + counts (the raw events are in email_events).
    firstOpenedAt: integer("first_opened_at", { mode: "timestamp" }),
    openCount: integer("open_count").notNull().default(0),
    firstClickedAt: integer("first_clicked_at", { mode: "timestamp" }),
    clickCount: integer("click_count").notNull().default(0),

    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // Idempotency: a signup receives a given campaign at most once.
    uniqueIndex("message_signup_campaign_unique").on(table.signupId, table.campaignId),
    index("message_campaign_idx").on(table.campaignId),
    index("message_waitlist_idx").on(table.waitlistId),
  ]
);

// Email events table — append-only open/click stream.
export const emailEvents = sqliteTable(
  "email_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    messageId: text("message_id")
      .notNull()
      .references(() => emailMessages.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["open", "click", "unsubscribe"] }).notNull(),
    url: text("url"), // target for clicks
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("event_message_idx").on(table.messageId)]
);

// Type exports
export type Waitlist = typeof waitlists.$inferSelect;
export type NewWaitlist = typeof waitlists.$inferInsert;
export type Signup = typeof signups.$inferSelect;
export type NewSignup = typeof signups.$inferInsert;
export type EmailCampaign = typeof emailCampaigns.$inferSelect;
export type NewEmailCampaign = typeof emailCampaigns.$inferInsert;
export type EmailMessage = typeof emailMessages.$inferSelect;
export type NewEmailMessage = typeof emailMessages.$inferInsert;
export type EmailEvent = typeof emailEvents.$inferSelect;
export type NewEmailEvent = typeof emailEvents.$inferInsert;
