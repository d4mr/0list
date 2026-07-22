/**
 * Code-first campaign model.
 *
 * A campaign is defined in code: its own email template (a React Email
 * component), subject, sender-identity overrides, and the audience it targets.
 * This is the source of truth — the DB only tracks delivery STATE (who got it,
 * opens/clicks) keyed by the campaign's `key`.
 *
 * Adding a campaign is a FILE operation: drop a `.tsx` under src/campaigns and
 * register it — no core code changes. The mailer fills a per-recipient
 * `CampaignTemplateProps` (signed tracking + unsubscribe URLs, the recipient's
 * name/position, the list's brand + CTA target) and renders the campaign's
 * `template`. Templates use whatever props they need and ignore the rest.
 */
import type { ComponentType } from "react";
import type { Identity } from "@d4mr/0list-config";

/** Per-campaign identity overrides (subset of list Identity). */
export type CampaignIdentity = Pick<Identity, "from" | "fromName" | "replyTo">;

/** Who a campaign targets. One or more lists (waitlist slugs). */
export interface CampaignAudience {
  /** List slugs whose reachable members receive this campaign. */
  lists: string[];
}

/** How a campaign is sent. */
export type CampaignTrigger =
  | { type: "manual" } // only via the dashboard / `0list send`
  | { type: "list-join" }; // auto-sent to each new confirmed member of its lists

/** Per-recipient context the mailer passes to a campaign's template. */
export interface CampaignTemplateProps {
  /** Recipient email. */
  email: string;
  /** Recipient first name, if known (from custom fields). */
  firstName?: string;
  /** The recipient's position on the list, if the list uses one. */
  position?: number;
  /** Display name + slug of the list this send is for. */
  listName: string;
  listSlug: string;
  /** The list's brand color (#rrggbb) — the shared Layout's accent. */
  primaryColor: string;
  /** The list's logo URL, if set. */
  logoUrl?: string;
  /** Signed, per-recipient. Always provided. */
  unsubscribeUrl: string;
  pixelUrl: string;
  /** Click-tracked CTA → the list's pageUrl (or the campaign's ctaTarget). */
  ctaUrl?: string;
  /** CAN-SPAM postal address for the footer. */
  postalAddress?: string;
  /** Campaign preheader / preview text. */
  preheader?: string;
}

export interface CampaignDefinition {
  /** Stable handle: lowercase alphanumeric/hyphen. Targeted by CLI/UI/DB. */
  key: string;
  /** Human-readable name (shown in dashboards). */
  name: string;
  /**
   * Delivery class. Drives bulk-vs-transactional treatment:
   *  - "transactional": no List-Unsubscribe header, no open pixel, direct
   *    (un-wrapped) CTA — reads as 1:1 mail, aims for the Primary inbox.
   *  - "bulk": List-Unsubscribe + open pixel + click-wrapped links (marketing).
   */
  kind: "transactional" | "bulk";
  /** Subject template. Supports {firstName} / {number} / {position}. */
  subject: string;
  /** Preheader / preview text (optional). */
  preheader?: string;
  /** Identity overrides (campaign wins over list, which wins over env). */
  identity?: CampaignIdentity;
  /** Who receives it. */
  audience: CampaignAudience;
  /** How it's triggered. Defaults to manual. */
  trigger?: CampaignTrigger;
  /**
   * Optional CTA destination. When set, the mailer points `props.ctaUrl` at
   * THIS url (click-wrapped for bulk, direct for transactional) instead of the
   * list's default `pageUrl`. Must be an absolute http(s) url.
   */
  ctaTarget?: string;
  /** This campaign's own email template. */
  template: ComponentType<CampaignTemplateProps>;
  /**
   * Optional plain-text renderer (multipart text/plain). If omitted, a minimal
   * text part is generated (preheader + CTA + unsubscribe footer).
   */
  text?: (props: CampaignTemplateProps) => string;
}

/** Identity helper — `defineCampaign` is an identity fn for inference + a home for validation later. */
export function defineCampaign(def: CampaignDefinition): CampaignDefinition {
  return def;
}
