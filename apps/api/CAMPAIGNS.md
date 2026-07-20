# Campaigns

The paradigm: **a campaign's template lives in code (a React Email component);
the DB holds only delivery state.** Adding a campaign is a file operation — no
core code changes. The *lifecycle* (preview, send-test, launch, resume, stats)
is a no-code, no-deploy operation in the dashboard once the template exists.

## What a campaign is

A directory under `src/campaigns/<key>/index.tsx` that does
`export default defineCampaign({...})`:

```tsx
export default defineCampaign({
  key: "alpha-is-out",              // stable handle (lowercase/hyphen)
  name: "Alpha is out",
  kind: "bulk",                     // "bulk" | "transactional"
  subject: "{firstName}, the alpha is live", // {firstName} {number} {position} {listName}
  preheader: "You're in. Here's your link.",
  audience: { lists: ["my-list"] }, // WHO gets it (waitlist slugs)
  trigger: { type: "manual" },      // "manual" | "list-join"
  template: AlphaIsOutEmail,        // THIS campaign's React Email component
});
```

The template receives per-recipient `CampaignTemplateProps` (email, firstName,
position, listName, `primaryColor`, `logoUrl`, and the mailer-supplied
`unsubscribeUrl`/`pixelUrl`/`ctaUrl`). Wrap your content in the shared
`CampaignLayout` for the standard frame + compliant footer — its accent, header,
and colors come from the **list's own row** (`primaryColor`, name, logo), so
there's no product branding to strip. Two campaigns ship as examples:

- **`welcome`** — auto-sent on list-join (each new confirmed member, once).
- **`_sample`** — the copy-me starter.

### `kind`: bulk vs transactional

- **bulk** — adds `List-Unsubscribe`, an open pixel, and click-wrapped links.
  For marketing/announcements (tends toward Gmail Promotions).
- **transactional** — drops all three so the email reads as 1:1 mail (aims for
  the Primary inbox). The footer unsubscribe link stays. `welcome` is this.

### Identity — who it's from

`from` / `fromName` / `replyTo` / `pageUrl` / `postalAddress` resolve:
**campaign override → list config (`config/waitlists.jsonc` → identity) → global
env default (`EMAIL_FROM`, …)**. `from` must be a verified sender on your Email
Sending domain.

### Audience

`audience.lists` names waitlist slugs. At send time this resolves to reachable
members (status confirmed/invited) **minus** anyone unsubscribed **minus**
anyone who already has a message for this campaign. Those last two are invariants
that make every launch idempotent + re-runnable.

## The authoring story — sending "the alpha is out"

1. **Write the template** (once): copy `src/campaigns/_sample` to
   `src/campaigns/alpha-is-out`, edit the JSX + subject, set
   `audience.lists` to your slug(s), and import it in `src/campaigns/index.ts`.
2. **Deploy** the worker (`bun run deploy`). The campaign now appears in the
   dashboard Campaigns section — no DB migration, no config.
3. **In the dashboard** (no code, no deploy from here on):
   - Open the campaign → the **Preview** iframe renders it in your list's brand.
   - **Send a test** to your own address; iterate on the copy if needed
     (a code change → redeploy; the send tooling itself needs neither).
   - **Launch**: click *Send to N* → it sends in batches to every eligible
     recipient, shows live progress, and resumes if it hits a rate limit.
     Safe to re-run: already-sent recipients are skipped.
   - Watch **stats** (sent / opened / clicked / unsubscribed / failed) and the
     per-recipient delivery log fill in.

The same lifecycle is available headless via the CLI (`0list campaigns`,
`0list send alpha-is-out`, `0list messages alpha-is-out`) for CI or scripting.

## Idempotency & resumability

Everything keys off `email_messages.UNIQUE(signupId, campaignId)` and an atomic
claim: a signup receives a given campaign **at most once**. Launch is "send to
eligible signups that don't yet have a message for this campaign," so it's always
safe to re-run — interrupt it, re-run it, double-click it; nobody is emailed
twice. A crash can leave a row `pending` (never auto-retried, never a duplicate);
a transient `failed` row is retried on the next launch; a dead address is
`undeliverable` (terminal). Batches are bounded (≤50) to stay under the Workers
subrequest cap; the dashboard/CLI loop until `remaining` is 0.

## Advanced

- The **shared Layout** (`_shared/Layout.tsx`) is a normal React Email
  component — extend it, or skip it and render a fully bespoke email.
- **`ctaTarget`** points a campaign's CTA somewhere other than the list's page.
- **`text`** supplies a custom plain-text part (a minimal one is generated
  otherwise).

See **EMAIL.md** for transports/tracking and **CONFIG.md** for sealed config.
