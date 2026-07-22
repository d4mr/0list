import { render } from "@react-email/render";
import * as React from "react";
import type { Env } from "../bindings";
import type { Waitlist, Signup } from "../db/schema";
import { ConfirmationEmail } from "./templates/confirmation";
import { AdminNotificationEmail } from "./templates/admin-notification";
import { isEmailConfigured } from "./transport";
import { sendMail } from "./transport";
import { waitlistConfig } from "../config";

// Transactional mail (double opt-in confirmation, operator new-signup ping)
// goes through the transport shim (./transport.ts), which sends over the list's
// failover chain (Cloudflare → SMTP relay → Gmail), resolved from the per-list
// transport config. Marketing/announcement mail is a CODE CAMPAIGN — see
// ./mailer.ts + src/campaigns. Opens/clicks are tracked by our own pixel/
// redirect endpoints, so we don't need a provider with webhooks.

export { isEmailConfigured };

interface EmailContext {
  env: Env;
  baseUrl: string;
}

// `slug` selects the per-list transport chain (decrypted from config).
async function send(
  env: Env,
  slug: string,
  opts: { to: string | string[]; subject: string; html: string; text?: string; fromName?: string }
): Promise<void> {
  if (!isEmailConfigured(env)) {
    throw new Error("Email not configured. Set EMAIL_FROM and bind EMAIL (Cloudflare).");
  }
  const { transport } = await waitlistConfig(env, slug);
  await sendMail(env, transport, {
    to: opts.to,
    from: { email: env.EMAIL_FROM!, name: opts.fromName || env.EMAIL_FROM_NAME || "0list" },
    subject: opts.subject,
    html: opts.html,
    text: opts.text ?? "",
  });
}

/**
 * Double opt-in confirmation email. Required for waitlists with
 * doubleOptIn enabled; throws if email isn't configured.
 */
export async function sendConfirmationEmail(
  ctx: EmailContext,
  waitlist: Waitlist,
  signup: Signup
): Promise<void> {
  const confirmationUrl = `${ctx.baseUrl}/api/w/${waitlist.slug}/confirm/${signup.confirmationToken}`;

  const html = await render(
    React.createElement(ConfirmationEmail, {
      waitlistName: waitlist.name,
      logoUrl: waitlist.logoUrl || undefined,
      primaryColor: waitlist.primaryColor || "#6366f1",
      confirmationUrl,
      position: signup.position,
    })
  );

  await send(ctx.env, waitlist.slug, {
    to: signup.email,
    fromName: waitlist.emailFromName || waitlist.name,
    subject:
      waitlist.emailSubjectConfirmation ||
      `Confirm your spot on the ${waitlist.name} waitlist`,
    html,
    text: `Confirm your spot on the ${waitlist.name} waitlist: ${confirmationUrl}`,
  });
}

/**
 * Operator "new signup" notification. Recipients + on/off come from the git
 * config (notifications.adminEmail), resolved by the caller — this just renders
 * and sends. Best-effort; the caller runs it via waitUntil and logs failures.
 */
export async function sendAdminNotificationEmail(
  ctx: EmailContext,
  waitlist: Waitlist,
  signup: Signup,
  to: string[],
  adminUrl: string
): Promise<void> {
  if (!isEmailConfigured(ctx.env)) return;
  if (to.length === 0) return;

  const html = await render(
    React.createElement(AdminNotificationEmail, {
      waitlistName: waitlist.name,
      signupEmail: signup.email,
      position: signup.position,
      customData: (signup.customData as Record<string, string>) || {},
      referralSource: signup.referralSource || undefined,
      adminUrl,
    })
  );

  await send(ctx.env, waitlist.slug, {
    to,
    fromName: waitlist.emailFromName || ctx.env.EMAIL_FROM_NAME || waitlist.name,
    subject: `New signup #${signup.position}: ${signup.email}`,
    html,
    text: `New signup #${signup.position}: ${signup.email} on ${waitlist.name}`,
  });
}

/**
 * Render a TRANSACTIONAL email template to HTML for the dashboard preview.
 * (Marketing/announcement campaigns are previewed separately via the Campaigns
 * section — see the campaign preview endpoint in api/admin.ts.)
 */
export async function renderEmailPreview(
  template: "confirmation" | "admin-notification",
  waitlist: Waitlist,
  sampleData: {
    email?: string;
    position?: number;
    customData?: Record<string, string>;
    referralSource?: string;
  },
  baseUrl: string
): Promise<string> {
  const {
    email = "test@example.com",
    position = 47,
    customData = {},
    referralSource,
  } = sampleData;

  switch (template) {
    case "confirmation":
      return render(
        React.createElement(ConfirmationEmail, {
          waitlistName: waitlist.name,
          logoUrl: waitlist.logoUrl || undefined,
          primaryColor: waitlist.primaryColor || "#6366f1",
          confirmationUrl: `${baseUrl}/api/w/${waitlist.slug}/confirm/sample-token`,
          position,
        })
      );

    case "admin-notification":
      return render(
        React.createElement(AdminNotificationEmail, {
          waitlistName: waitlist.name,
          signupEmail: email,
          position,
          customData,
          referralSource,
          adminUrl: `${baseUrl}/admin/waitlists/${waitlist.id}/signups`,
        })
      );

    default:
      throw new Error(`Unknown template: ${template}`);
  }
}
