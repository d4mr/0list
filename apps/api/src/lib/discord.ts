/**
 * Discord webhook notifications. The webhook URL is a per-waitlist secret
 * (see config/waitlists.json → notifications.discord.webhookUrl), resolved +
 * decrypted before it reaches here. We never log the URL.
 */

// Neutral default embed color (a calm slate) — used when the waitlist has no
// primaryColor. A list can theme its embed via `color` (its primaryColor).
const NEUTRAL_EMBED_COLOR = 0x5865f2;

/** Parse a "#rrggbb" hex color to a Discord embed integer, or undefined. */
export function hexToInt(hex?: string | null): number | undefined {
  if (!hex) return undefined;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  return m ? parseInt(m[1], 16) : undefined;
}

export interface DiscordSignupFields {
  waitlistName: string;
  email: string;
  position: number;
  referralSource?: string | null;
  customData?: Record<string, string>;
  adminUrl?: string;
  /** Embed accent color (integer). Defaults to a neutral slate. */
  color?: number;
}

interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

/**
 * Post a "new signup" embed to a Discord channel webhook. Throws on a non-2xx
 * so the caller can log it — callers fire this via waitUntil and swallow, so a
 * dead webhook never breaks a signup.
 */
export async function sendDiscordSignupNotification(
  webhookUrl: string,
  f: DiscordSignupFields
): Promise<void> {
  const fields: EmbedField[] = [
    { name: "Email", value: f.email, inline: true },
    { name: "Position", value: `#${f.position}`, inline: true },
  ];
  if (f.referralSource) {
    fields.push({ name: "Source", value: String(f.referralSource).slice(0, 256), inline: true });
  }
  for (const [key, value] of Object.entries(f.customData ?? {})) {
    if (value) fields.push({ name: key, value: String(value).slice(0, 256), inline: true });
  }

  const payload = {
    username: `${f.waitlistName} waitlist`,
    embeds: [
      {
        title: `New signup · #${f.position}`,
        description: f.email,
        color: f.color ?? NEUTRAL_EMBED_COLOR,
        fields,
        ...(f.adminUrl ? { url: f.adminUrl } : {}),
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Discord webhook responded ${res.status}: ${detail.slice(0, 200)}`);
  }
}
