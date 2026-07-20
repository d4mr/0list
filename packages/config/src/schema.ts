/**
 * Typed schema for per-waitlist config. This is the single source of truth for
 * BOTH what the config looks like AND which fields are secret.
 *
 * Philosophy: file-code-git config, not a DB/UI. Behaviour changes are PR diffs.
 * Per-waitlist secrets (e.g. a Discord webhook) live in the SAME committed file
 * as ciphertext — never as a global env var, never in the DB. `0list config seal`
 * encrypts plaintext at the SECRET_PATHS below; the Worker decrypts on load.
 */
import { z } from "zod";

/**
 * Per-list sender identity. A list IS the brand: who mail comes from, where
 * replies go, the list's landing page, the CAN-SPAM postal address. All
 * optional — anything unset falls back to the global env defaults at send time
 * (and a campaign may override any of from/fromName/replyTo on top). The
 * resolution order is campaign → list → env default; see resolveIdentity.
 *
 * NOTE: `from` must be a verified sender on the account's Cloudflare Email
 * Sending domain (e.g. an address on mail.example.com) — you can't send from
 * an arbitrary address.
 */
export const IdentitySchema = z
  .object({
    from: z.string().optional(),
    fromName: z.string().optional(),
    replyTo: z.string().optional(),
    /** Public landing page for this list — used as the default email CTA target. */
    pageUrl: z.string().optional(),
    /** CAN-SPAM physical postal address shown in every email footer. */
    postalAddress: z.string().optional(),
    /** Optional mailto: for List-Unsubscribe (only if it's actually processed). */
    unsubMailto: z.string().optional(),
  })
  .default({});

export const NotificationsSchema = z
  .object({
    /** Email the operator(s) when someone joins. */
    adminEmail: z
      .object({
        enabled: z.boolean().default(false),
        /** Recipients. Empty + enabled = no-op. */
        to: z.array(z.string()).default([]),
      })
      .default({ enabled: false, to: [] }),
    /** Post to a Discord channel when someone joins. */
    discord: z
      .object({
        enabled: z.boolean().default(false),
        /** SECRET — a Discord webhook URL. Stored encrypted (see SECRET_PATHS). */
        webhookUrl: z.string().optional(),
      })
      .default({ enabled: false }),
  })
  .default({ adminEmail: { enabled: false, to: [] }, discord: { enabled: false } });

/**
 * How mail physically leaves for this list. `order` is the failover chain,
 * primary first — e.g. ["cloudflare", "smtp", "gmail"] means Cloudflare's
 * native binding is the workhorse, Google Workspace SMTP relay is the backup,
 * and the Gmail API is the last resort. A transport is only attempted if its
 * credentials are present (cloudflare needs only the EMAIL Worker binding;
 * smtp/gmail need the blocks below). Per-transport SECRETS live here as
 * `enc:v1:` ciphertext (see SECRET_PATHS), NOT as global env vars.
 *
 * Why scoped config and not env vars: a list IS the brand and the sending
 * setup. Keeping credentials in the committed (encrypted) config means no
 * per-list/per-campaign env-var sprawl — the master key (CONFIG_SECRET_KEY) is
 * the only global secret.
 */
export const SmtpSchema = z.object({
  /** e.g. "smtp-relay.gmail.com" (Workspace relay: separate 10k/day quota). */
  host: z.string(),
  /** 587 (STARTTLS) or 465 (implicit TLS). */
  port: z.number().int().positive().default(587),
  /** The mailbox to authenticate as — use a DEDICATED mailbox, not a person. */
  username: z.string(),
  /** SECRET — app password for `username`. Stored encrypted (see SECRET_PATHS). */
  password: z.string(),
  /** Force implicit TLS (true) or STARTTLS (false). Defaults from the port. */
  secure: z.boolean().optional(),
});

export const GmailSchema = z.object({
  /** OAuth2 client id (not secret). */
  clientId: z.string(),
  /** SECRET — OAuth2 client secret. */
  clientSecret: z.string(),
  /** SECRET — refresh token from a one-time consent by `sender`. */
  refreshToken: z.string(),
  /** Mailbox to send as / that consented. Defaults to the resolved From. */
  sender: z.string().optional(),
});

export const TransportSchema = z
  .object({
    /** Failover chain, primary first. Unknown/unconfigured entries are skipped. */
    order: z.array(z.enum(["cloudflare", "smtp", "gmail"])).default(["cloudflare"]),
    /** When false, only the first transport in `order` is tried (no failover). */
    failover: z.boolean().default(true),
    smtp: SmtpSchema.optional(),
    gmail: GmailSchema.optional(),
  })
  .default({ order: ["cloudflare"], failover: true });

export const WaitlistConfigSchema = z
  .object({
    identity: IdentitySchema,
    notifications: NotificationsSchema,
    transport: TransportSchema,
  })
  .default({
    identity: {},
    notifications: { adminEmail: { enabled: false, to: [] }, discord: { enabled: false } },
    transport: { order: ["cloudflare"], failover: true },
  });

/** The whole config file: a map of waitlist slug → config. */
export const ConfigFileSchema = z.record(z.string(), WaitlistConfigSchema);

export type Identity = z.infer<typeof IdentitySchema>;
export type Notifications = z.infer<typeof NotificationsSchema>;
export type Smtp = z.infer<typeof SmtpSchema>;
export type Gmail = z.infer<typeof GmailSchema>;
export type Transport = z.infer<typeof TransportSchema>;
export type WaitlistConfig = z.infer<typeof WaitlistConfigSchema>;
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

/**
 * Resolve effective sender identity for a send: campaign override → list
 * config → env default, field by field. Returns only the fields needed by the
 * mailer; callers supply env defaults (the global fallback tier).
 */
export function resolveIdentity(
  campaign: Partial<Identity> | undefined,
  list: Identity | undefined,
  envDefaults: Partial<Identity>
): {
  from?: string;
  fromName?: string;
  replyTo?: string;
  pageUrl?: string;
  postalAddress?: string;
  unsubMailto?: string;
} {
  const pick = (k: keyof Identity) => campaign?.[k] ?? list?.[k] ?? envDefaults[k];
  return {
    from: pick("from"),
    fromName: pick("fromName"),
    replyTo: pick("replyTo"),
    pageUrl: pick("pageUrl"),
    postalAddress: pick("postalAddress"),
    unsubMailto: pick("unsubMailto"),
  };
}

/**
 * Dot-path globs (one `*` matches exactly one segment — here, the waitlist
 * slug) whose STRING values are secrets. `0list config seal` encrypts any
 * plaintext value matched here; the runtime decrypts it. When you add a new
 * secret field to the schema above, add its path here too — `0list config check`
 * (and CI, if you wire it) will fail if a secret-path value is left in plaintext.
 */
export const SECRET_PATHS: readonly string[] = [
  "*.notifications.discord.webhookUrl",
  "*.transport.smtp.password",
  "*.transport.gmail.clientSecret",
  "*.transport.gmail.refreshToken",
];
