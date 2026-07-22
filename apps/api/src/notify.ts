/**
 * Operator notifications on new signups: admin email + Discord, both driven by
 * the git config (config/waitlists.json → notifications), not the DB.
 *
 * Channels run concurrently and independently; a failure in one is logged, not
 * thrown, and never affects the signup. Callers run this via waitUntil so the
 * signup response isn't blocked.
 */
import type { Env } from "./bindings";
import type { Waitlist, Signup } from "./db/schema";
import { waitlistConfig } from "./config";
import { sendAdminNotificationEmail } from "./emails/send";
import { sendDiscordSignupNotification, hexToInt } from "./lib/discord";

export interface NotifyContext {
  env: Env;
  baseUrl: string;
}

export async function notifyNewSignup(
  ctx: NotifyContext,
  waitlist: Waitlist,
  signup: Signup
): Promise<void> {
  const { notifications } = await waitlistConfig(ctx.env, waitlist.slug);
  const adminUrl = `${ctx.baseUrl}/admin/waitlists/${waitlist.id}/signups`;
  const customData = (signup.customData as Record<string, string>) || {};

  const tasks: Array<Promise<unknown>> = [];

  if (notifications.adminEmail.enabled && notifications.adminEmail.to.length > 0) {
    tasks.push(
      sendAdminNotificationEmail(
        { env: ctx.env, baseUrl: ctx.baseUrl },
        waitlist,
        signup,
        notifications.adminEmail.to,
        adminUrl
      )
    );
  }

  if (notifications.discord.enabled && notifications.discord.webhookUrl) {
    tasks.push(
      sendDiscordSignupNotification(notifications.discord.webhookUrl, {
        waitlistName: waitlist.name,
        email: signup.email,
        position: signup.position,
        referralSource: signup.referralSource,
        customData,
        adminUrl,
        color: hexToInt(waitlist.primaryColor),
      })
    );
  }

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === "rejected") console.error("[notify] channel failed:", r.reason);
  }
}
