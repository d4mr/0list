import { describe, test, expect } from "bun:test";
import { render } from "@react-email/render";
import * as React from "react";
import { listCampaigns, validateCampaigns, getCampaign, sampleProps, WELCOME_CAMPAIGN_KEY } from "./index";
import type { Waitlist } from "../db/schema";

const waitlist = {
  id: "wl_1",
  name: "Acme",
  slug: "acme",
  logoUrl: null,
  primaryColor: "#c026d3",
} as Waitlist;

describe("campaign registry", () => {
  test("has no structural problems", () => {
    expect(validateCampaigns()).toEqual([]);
  });

  test("ships welcome + _sample, welcome auto-sends on list-join", () => {
    const keys = listCampaigns().map((c) => c.key).sort();
    expect(keys).toEqual(["_sample", "welcome"]);
    expect(getCampaign(WELCOME_CAMPAIGN_KEY)?.trigger?.type).toBe("list-join");
  });

  test("every template renders to HTML with sample props (no throw)", async () => {
    for (const c of listCampaigns()) {
      const html = await render(React.createElement(c.template, sampleProps(waitlist, "https://x.test")));
      expect(html.length).toBeGreaterThan(0);
      // Compliant footer is always present via the shared Layout.
      expect(html).toContain("Unsubscribe");
      // Accent is the list's primaryColor, never a hard-coded brand color.
      expect(html.toLowerCase()).toContain("#c026d3");
    }
  });

  test("bulk campaigns embed the tracking pixel; the list's name is the header", async () => {
    const sample = getCampaign("_sample")!;
    const props = sampleProps(waitlist, "https://x.test");
    const html = await render(React.createElement(sample.template, props));
    expect(html).toContain("/api/t/o/preview.gif"); // open pixel URL from sampleProps
    expect(html).toContain("Acme"); // header wordmark = waitlist name, no product branding
  });
});
