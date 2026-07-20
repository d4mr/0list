// A structured email address (name optional).
export interface EmailAddress {
  email: string;
  name?: string;
}

// The Cloudflare Email Sending binding (`[[send_email]] name = "EMAIL"`). The
// transport layer (emails/transport.ts) models it as a high-level structured
// send returning a provider message id; SMTP/Gmail transports implement the
// same shape so the mailer stays transport-agnostic.
export interface EmailSendBinding {
  send(message: {
    to: string | string[];
    from: string | EmailAddress;
    subject: string;
    html: string;
    text: string;
    replyTo?: string | EmailAddress;
    headers?: Record<string, string>;
  }): Promise<{ messageId: string }>;
}

export interface Env {
  // D1 Database
  DB: D1Database;

  // Static assets (the built SPA). Used by the SPA fallback in index.tsx to
  // serve index.html for client-side routes.
  ASSETS: Fetcher;

  // Cloudflare Email Sending binding (optional — sends fail gracefully if unset).
  EMAIL?: EmailSendBinding;

  // Global sender-identity defaults. Per-list identity (config/waitlists.jsonc →
  // identity) and per-campaign overrides win over these; these are the floor.
  // `from` must be a verified sender on your Email Sending domain.
  EMAIL_FROM?: string; // e.g. "hello@mail.example.com"
  EMAIL_FROM_NAME?: string; // e.g. "Example"
  EMAIL_REPLY_TO?: string; // e.g. "team@example.com"

  // CAN-SPAM footer + one-click unsubscribe defaults.
  WAITLIST_PAGE_URL?: string; // default email CTA target
  EMAIL_POSTAL_ADDRESS?: string; // physical address shown in every footer
  EMAIL_UNSUB_MAILTO?: string; // optional mailto: for List-Unsubscribe

  // HMAC secret for every signed capability URL (unsubscribe / click tracking).
  // Set via `wrangler secret put TRACKING_SECRET`. Insecure fallback in dev.
  TRACKING_SECRET?: string;

  // Symmetric key that decrypts the sealed secrets in config/waitlists.jsonc
  // (`enc:v1:…`). Set via `wrangler secret put CONFIG_SECRET_KEY`. Same value as
  // `0list config keygen` produced. Missing → encrypted config fails closed.
  CONFIG_SECRET_KEY?: string;

  // Server-side analytics. STRICTLY opt-in: with no API key the lib is a no-op.
  POSTHOG_API_KEY?: string;
  POSTHOG_HOST?: string; // defaults to https://us.i.posthog.com

  // Cloudflare Access (admin auth). When both are set, the in-worker middleware
  // validates the Access JWT (jose). Unset → auth is skipped (local dev only).
  CF_ACCESS_TEAM_DOMAIN?: string; // e.g. "https://myteam.cloudflareaccess.com"
  CF_ACCESS_AUD?: string; // Application Audience (AUD) tag

  // Canonical origin baked into sent-mail links (never trusts the inbound Host).
  // Defaults to the request origin.
  BASE_URL?: string;

  // Demo mode — disables all write operations. Set to "true" to enable.
  DEMO_MODE?: string;
}

// User from the Cloudflare Access JWT (validated in middleware/auth.ts).
export interface AccessUser {
  email: string;
  sub: string; // Subject (user ID)
  iat: number; // Issued at
  exp: number; // Expiration
}

// App-wide types
export interface CustomField {
  key: string;
  label: string;
  type: "text" | "textarea" | "select";
  required: boolean;
  placeholder?: string;
  options?: string[]; // for select type
}

export interface WaitlistSettings {
  customFields: CustomField[];
}

// Hono context variables
export interface Variables {
  user?: AccessUser;
}

// Hono app environment types
export type AppEnv = { Bindings: Env; Variables: Variables };
