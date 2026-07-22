# Email system

Transactional + backfillable email for waitlists, built on Cloudflare (Workers
+ D1 + Email Sending). Open/click tracking is self-hosted, so it works with any
transport — no provider webhooks required.

## Transports — a per-list failover chain

Every send (confirmation, notification, campaign) funnels through `sendMail()`
(`emails/transport.ts`), which tries a **chain** of transports in order, per
list, until one accepts the message:

1. **cloudflare** — the native Email Sending binding (`env.EMAIL.send({...})`).
   Warm, DKIM-aligned, best deliverability. Transactional-oriented and daily-
   limited. The default workhorse.
2. **smtp** — any SMTP relay via `worker-mailer` over `cloudflare:sockets`
   (needs `nodejs_compat`, already set). Amazon SES, a Google Workspace relay,
   Postmark SMTP, etc. Good for **bulk** (see SES note below).
3. **gmail** — the Gmail REST API (OAuth refresh token). Last resort.

The chain + credentials come from the **sealed per-list config**
(`config/waitlists.jsonc` → `transport`), not env vars. The only sending
credential in `wrangler.toml` is the `EMAIL` binding. A transport is attempted
only when its credentials are present.

**Failover** (default on) retries the *same message* on the next transport only
for errors that prove it was NOT accepted (throttle, daily quota, 5xx, unverified
sender). It never fails over on ambiguous or payload/recipient errors (a
double-send risk, or a guaranteed re-fail). A short in-isolate cooldown
deprioritizes a throttled transport so a batch doesn't re-hammer it.

Each transport maps its provider errors onto one `E_*` vocabulary, so the
batch-control logic is transport-agnostic:

| Class | Codes | Batch behavior |
|---|---|---|
| Recipient | `E_RECIPIENT_NOT_ALLOWED`, `E_RECIPIENT_SUPPRESSED`, `E_DELIVERY_FAILED` | mark terminal, **continue** |
| Throttle | `E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_INTERNAL_SERVER_ERROR` | **back off + resume** |
| Fatal | `E_SENDER_NOT_VERIFIED`, `E_VALIDATION_ERROR`, `E_HEADER_*`, … | **stop, fix, re-run** |

### Amazon SES over SMTP

Fully supported. In `config/waitlists.jsonc`:

```jsonc
"transport": {
  "order": ["smtp"],
  "smtp": {
    "host": "email-smtp.us-east-1.amazonaws.com",
    "port": 587,                 // STARTTLS (worker-mailer upgrades plaintext 587)
    "username": "AKIA…",         // your SES SMTP username (NOT an IAM key)
    "password": "…"              // SES SMTP password — seal it
  }
}
```

`worker-mailer` offers `AUTH LOGIN`/`PLAIN` (both advertised by SES) and does
STARTTLS on 587, so it connects cleanly. Verify the `from` identity/domain in
SES and set the sender in `identity.from`. SES rate/`Throttling` (454) errors
map to `E_RATE_LIMIT_EXCEEDED` (back off + resume); `550` maps to a terminal
recipient error. Use SES (or another bulk ESP) for large blasts — Cloudflare
Email Sending is transactional-only by policy.

## Tracking & compliance (self-hosted)

- **Open**: `GET /api/t/o/:id.gif` → 1×1 gif, records an open (soft signal).
- **Click**: `GET /api/t/c/:id?u=&s=` → HMAC over `messageId\ntarget` so it can't
  be an open redirector; only `http(s)`; records + 302s. Bulk campaigns have
  their links auto-rewritten through this.
- **Unsubscribe**: `GET /api/u/:token` = confirmation page (**no state change** —
  scanners prefetch), `POST` = mutate. RFC 8058 `List-Unsubscribe` +
  `List-Unsubscribe-Post: One-Click`. The page is neutral, themed by the
  waitlist's name + `primaryColor`. Suppression is honored in both the send path
  and the audience predicate.
- Every bulk email carries a visible unsubscribe link + the physical postal
  address (from the list identity config) for CAN-SPAM.

Tokens are HMAC-signed with `TRACKING_SECRET`, scope-namespaced, base64url.

## Data model

- `email_campaigns` — per-list delivery state for a code campaign, `UNIQUE(waitlistId, key)`.
- `email_messages` — one row per `(signup, campaign)`, `UNIQUE(signupId, campaignId)`
  (the idempotency anchor) + open/click summary. Status state machine:
  `pending` (claimed, maybe-delivered → never auto-retried), `sent` (terminal),
  `failed` (transient → retryable), `undeliverable` (permanent → terminal).
- `email_events` — append-only `open`/`click`/`unsubscribe` stream.
- `signups.unsubscribedAt` — opt-out, honored everywhere.

## Config

`wrangler.toml [vars]` (public): `EMAIL_FROM`, `EMAIL_FROM_NAME`,
`EMAIL_REPLY_TO`, `WAITLIST_PAGE_URL`, `EMAIL_POSTAL_ADDRESS`,
`EMAIL_UNSUB_MAILTO`, `BASE_URL`, `POSTHOG_HOST`. These are the global floor;
per-list `identity` and per-campaign overrides win.

Secrets (`wrangler secret put`): `TRACKING_SECRET`, `CONFIG_SECRET_KEY`,
`POSTHOG_API_KEY` (analytics is strictly opt-in). Bind `EMAIL`
(`[[send_email]] name = "EMAIL"`) and onboard the domain once:
`wrangler email sending enable <domain>` (+ SPF/DKIM/DMARC).

See **CONFIG.md** for the sealed per-list config, and **CAMPAIGNS.md** for
campaigns.
