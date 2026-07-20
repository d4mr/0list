import type { Env } from "../bindings";

// Fire-and-forget server-side PostHog capture. No SDK — just the HTTP
// capture endpoint. Guarded on POSTHOG_API_KEY; a no-op otherwise so the
// rest of the email pipeline never depends on analytics being configured.
//
// Always wrap the returned promise in `executionCtx.waitUntil(...)` so it
// doesn't block the response and survives past the handler.
export async function captureEvent(
  env: Env,
  event: string,
  distinctId: string,
  properties: Record<string, unknown> = {}
): Promise<void> {
  if (!env.POSTHOG_API_KEY) return;
  const host = (env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/$/, "");
  try {
    await fetch(`${host}/capture/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: env.POSTHOG_API_KEY,
        event,
        distinct_id: distinctId,
        properties: { $lib: "0list-server", ...properties },
        timestamp: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.error("[PostHog] capture failed:", err);
  }
}
