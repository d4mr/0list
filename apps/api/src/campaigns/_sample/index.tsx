/**
 * _sample — a copy-me starter campaign. Duplicate this directory, rename the
 * key, edit the JSX + subject + audience, register it in ../index.ts, deploy.
 * Then preview / send-test / launch it from the dashboard Campaigns section —
 * no further code changes needed.
 *
 * This one is a plain announcement: a heading, a couple of paragraphs, and a
 * call-to-action button. `kind: "bulk"` gives it a List-Unsubscribe header, an
 * open-tracking pixel, and click-wrapped links (so opens/clicks show in stats).
 */
import { Button, Heading, Section, Text } from "@react-email/components";
import * as React from "react";
import { CampaignLayout } from "../_shared/Layout";
import { defineCampaign, type CampaignTemplateProps } from "../types";

function SampleEmail(props: CampaignTemplateProps) {
  const { primaryColor, firstName, listName, ctaUrl } = props;
  return (
    <CampaignLayout
      primaryColor={primaryColor}
      waitlistName={listName}
      logoUrl={props.logoUrl}
      unsubscribeUrl={props.unsubscribeUrl}
      pixelUrl={props.pixelUrl}
      postalAddress={props.postalAddress}
      preheader={props.preheader}
    >
      <Heading style={h1}>A quick update{firstName ? `, ${firstName}` : ""}</Heading>
      <Text style={p}>
        This is the <strong>_sample</strong> campaign — the template you copy to send your own.
        Replace this copy with your announcement: what shipped, what's next, why it matters.
      </Text>
      <Text style={p}>
        Any links you add are automatically click-tracked, and the footer's unsubscribe link +
        postal address are added for you.
      </Text>
      {ctaUrl ? (
        <Section style={{ margin: "28px 0 8px" }}>
          <Button href={ctaUrl} style={{ ...button, backgroundColor: primaryColor }}>
            Take a look
          </Button>
        </Section>
      ) : null}
      <Text style={signoff}>— The {listName} team</Text>
    </CampaignLayout>
  );
}

const h1 = { fontSize: "22px", fontWeight: 700, color: "#18181b", margin: "0 0 16px", lineHeight: "1.3" };
const p = { fontSize: "15px", lineHeight: "1.65", color: "#3f3f46", margin: "0 0 14px" };
const button = {
  color: "#ffffff",
  fontSize: "15px",
  fontWeight: 600,
  padding: "12px 22px",
  borderRadius: "10px",
  textDecoration: "none",
  display: "inline-block",
};
const signoff = { fontSize: "15px", lineHeight: "1.65", color: "#52525b", margin: "24px 0 0" };

export default defineCampaign({
  key: "_sample",
  name: "Sample announcement",
  kind: "bulk",
  subject: "{firstName}, a quick update from {listName}",
  preheader: "The copy-me starter campaign.",
  // EDIT THIS to your waitlist slug(s).
  audience: { lists: ["my-list"] },
  trigger: { type: "manual" },
  template: SampleEmail,
});
