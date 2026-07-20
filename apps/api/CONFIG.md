# Per-list config (sealed, file-code-git)

Per-waitlist **sender identity**, **email transport chain**, and **operator
notifications** live in one committed, typed, JSONC file — not the DB, not a UI.
Behavior changes are PR diffs. Secret values (Discord webhook, SMTP/Gmail
credentials) are stored **encrypted in the same file** as `enc:v1:…` ciphertext,
unlocked at runtime by one key.

Source of truth for the shape: `packages/config/src/schema.ts`. Behavior on the
DB row (double opt-in, allowed origins, branding, custom fields) stays in the
admin UI as before — this file is only identity/transport/notifications.

## Files

- `src/config/waitlists.example.jsonc` — committed, documented placeholder.
- `src/config/waitlists.jsonc` — **your** file. **Gitignored** (never commit your
  identity + sealed secrets to the upstream repo). Seeded from the example on
  first build (`scripts/ensure-config.mjs`).

## Setup

```bash
cp src/config/waitlists.example.jsonc src/config/waitlists.jsonc

0list config keygen                     # once: generate the key (printed once — BACK IT UP)
# add CONFIG_SECRET_KEY=… to apps/api/.dev.vars   (local)
wrangler secret put CONFIG_SECRET_KEY   # the SAME value on the Worker (prod)

# edit waitlists.jsonc in PLAINTEXT, then:
0list config seal      # encrypts every secret value in place (idempotent)
0list config check     # exits non-zero if a secret is still plaintext (pre-commit guard)
```

You only ever edit plaintext; `seal` figures out what's secret (from the schema)
vs. already-encrypted (`enc:v1:` prefix). There is no `decrypt` — to change a
secret, overwrite it with plaintext and re-seal. `CONFIG_SECRET_KEY` is stable
forever (rotating it orphans every ciphertext); since Cloudflare secrets are
write-only, its real backup is your password manager. Crypto is AES-256-GCM via
WebCrypto — identical code seals (CLI) and decrypts (Worker), fail-closed if the
key is missing.

## Shape

```jsonc
{
  "<waitlist-slug>": {
    "identity":      { "from", "fromName", "replyTo", "pageUrl", "postalAddress" },
    "notifications": { "adminEmail": { "enabled", "to": [] },
                       "discord":    { "enabled", "webhookUrl" /* SECRET */ } },
    "transport":     { "order": ["cloudflare","smtp","gmail"], "failover": true,
                       "smtp":  { "host","port","username","password" /* SECRET */ },
                       "gmail": { "clientId","clientSecret" /* SECRET */,
                                  "refreshToken" /* SECRET */, "sender" } }
  }
}
```

Anything unset falls back to the global `wrangler.toml [vars]` defaults. Secret
paths (declared once in `schema.ts` → `SECRET_PATHS`):
`*.notifications.discord.webhookUrl`, `*.transport.smtp.password`,
`*.transport.gmail.clientSecret`, `*.transport.gmail.refreshToken`.
