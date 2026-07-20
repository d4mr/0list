/**
 * The welcome campaign — sent automatically to each new CONFIRMED member of its
 * list(s). It's a code campaign like any other: idempotent (each signup gets it
 * at most once), tracked, and compliant. Nothing product-specific here — the
 * shell's accent, header, and CTA all come from the list's own row/config.
 *
 * To use it: set `audience.lists` below to YOUR waitlist slug(s). To change the
 * copy, edit the JSX. To make a different campaign, copy `../_sample`.
 */
import { Button, Heading, Section, Text } from "@react-email/components";
import * as React from "react";
import { CampaignLayout } from "../_shared/Layout";
import { defineCampaign, type CampaignTemplateProps } from "../types";

function WelcomeEmail(props: CampaignTemplateProps) {
  const { primaryColor, firstName, position, listName, ctaUrl } = props;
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
      <Heading style={h1}>You're on the list{firstName ? `, ${firstName}` : ""}.</Heading>
      <Text style={p}>
        Thanks for joining <strong>{listName}</strong>. We'll email you the moment there's
        something worth your time — no noise in between.
      </Text>
      {typeof position === "number" ? (
        <Text style={p}>
          You're <strong style={{ color: primaryColor }}>#{position}</strong> in line.
        </Text>
      ) : null}
      {ctaUrl ? (
        <Section style={{ margin: "28px 0 8px" }}>
          <Button href={ctaUrl} style={{ ...button, backgroundColor: primaryColor }}>
            Check your spot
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
  key: "welcome",
  name: "Welcome",
  // Transactional: no List-Unsubscribe header / open pixel, direct CTA — reads
  // as 1:1 mail and aims for the Primary inbox. Flip to "bulk" for tracking.
  kind: "transactional",
  subject: "Welcome to {listName} — you're #{position}",
  preheader: "You're on the list. Here's what happens next.",
  // EDIT THIS to your waitlist slug(s). An empty/unknown list just no-ops.
  audience: { lists: ["my-list"] },
  trigger: { type: "list-join" },
  template: WelcomeEmail,
  text: (p) =>
    `You're on the list${p.firstName ? `, ${p.firstName}` : ""}.\n\n` +
    `Thanks for joining ${p.listName}.` +
    (typeof p.position === "number" ? ` You're #${p.position} in line.` : "") +
    (p.ctaUrl ? `\n\nCheck your spot: ${p.ctaUrl}` : "") +
    `\n\n— The ${p.listName} team\n\n` +
    `Unsubscribe: ${p.unsubscribeUrl}${p.postalAddress ? `\n${p.postalAddress}` : ""}`,
});
