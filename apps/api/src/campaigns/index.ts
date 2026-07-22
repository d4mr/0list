/**
 * Campaign registry — the source of truth for which campaigns exist.
 *
 * To add a campaign: create a directory with an `index.tsx` that
 * `export default defineCampaign({...})` (copy `./_sample`), then import it
 * here. The DB only ever stores delivery STATE (keyed by `key`); definitions
 * live here in code. That's the file-driven extensibility — no core changes.
 */
import type { CampaignDefinition, CampaignTemplateProps } from "./types";
import type { Waitlist } from "../db/schema";
import welcome from "./welcome";
import sample from "./_sample";

export const WELCOME_CAMPAIGN_KEY = "welcome";

const ALL: CampaignDefinition[] = [welcome, sample];

/** key → definition. Built once; throws on duplicate keys (a load-time bug). */
export const campaigns: Record<string, CampaignDefinition> = (() => {
  const map: Record<string, CampaignDefinition> = {};
  for (const c of ALL) {
    if (map[c.key]) throw new Error(`Duplicate campaign key "${c.key}" in the registry`);
    map[c.key] = c;
  }
  return map;
})();

export function getCampaign(key: string): CampaignDefinition | undefined {
  return campaigns[key];
}

export function listCampaigns(): CampaignDefinition[] {
  return Object.values(campaigns);
}

export interface CampaignProblem {
  key: string;
  problem: string;
}

/**
 * Structural validation (no rendering, no DB) — safe to run anywhere.
 * Checks key format, audience presence, and trigger sanity.
 */
export function validateCampaigns(): CampaignProblem[] {
  const problems: CampaignProblem[] = [];
  const keyRe = /^[a-z0-9_][a-z0-9-]*$/;
  for (const c of listCampaigns()) {
    if (!keyRe.test(c.key)) {
      problems.push({ key: c.key, problem: "key must be lowercase alphanumeric/hyphen" });
    }
    if (!c.subject?.trim()) problems.push({ key: c.key, problem: "subject is empty" });
    if (!c.audience?.lists?.length) {
      problems.push({ key: c.key, problem: "audience.lists is empty (no recipients)" });
    }
    if (typeof c.template !== "function") {
      problems.push({ key: c.key, problem: "template is not a component" });
    }
  }
  return problems;
}

/**
 * Synthetic per-recipient props for previewing a campaign without a real send.
 * Uses the list's real brand (primaryColor/logo/name) so the preview matches
 * production; tracking/unsub URLs point at harmless placeholder tokens.
 */
export function sampleProps(waitlist: Waitlist, baseUrl: string): CampaignTemplateProps {
  return {
    email: "sample@example.com",
    firstName: "Sam",
    position: 42,
    listName: waitlist.name,
    listSlug: waitlist.slug,
    primaryColor: waitlist.primaryColor || "#6366f1",
    logoUrl: waitlist.logoUrl || undefined,
    unsubscribeUrl: `${baseUrl}/api/u/preview-token`,
    pixelUrl: `${baseUrl}/api/t/o/preview.gif`,
    ctaUrl: `${baseUrl}/api/w/${waitlist.slug}/status`,
    postalAddress: undefined,
    preheader: "Preview",
  };
}

export type {
  CampaignDefinition,
  CampaignTemplateProps,
  CampaignIdentity,
  CampaignAudience,
} from "./types";
