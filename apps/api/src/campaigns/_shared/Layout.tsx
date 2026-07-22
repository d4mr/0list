/**
 * The shared campaign email shell. Every campaign template wraps its content in
 * <CampaignLayout> to get a clean branded frame + the compliant footer
 * (unsubscribe link + postal address) + the tracking pixel. There is NO product
 * branding here — the accent is the list's own `primaryColor`, the header is the
 * list's logo or name. The mailer threads the footer/pixel/brand props through
 * CampaignTemplateProps, so a template just writes its message.
 */
import {
  Body,
  Container,
  Head,
  Hr,
  Html,
  Img,
  Link,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import * as React from "react";

export interface CampaignLayoutProps {
  /** The list's brand color (#rrggbb) — used as the accent. */
  primaryColor: string;
  /** The list's display name — shown as the header wordmark when no logo. */
  waitlistName: string;
  /** The list's logo URL, if any (shown instead of the wordmark). */
  logoUrl?: string;
  unsubscribeUrl: string;
  pixelUrl: string;
  postalAddress?: string;
  preheader?: string;
  children: React.ReactNode;
}

export function CampaignLayout({
  primaryColor,
  waitlistName,
  logoUrl,
  unsubscribeUrl,
  pixelUrl,
  postalAddress,
  preheader,
  children,
}: CampaignLayoutProps) {
  return (
    <Html>
      <Head />
      {preheader ? <Preview>{preheader}</Preview> : null}
      <Body style={main}>
        <Container style={container}>
          <Section style={header}>
            {logoUrl ? (
              <Img src={logoUrl} height="28" alt={waitlistName} style={logo} />
            ) : (
              <Text style={{ ...wordmark, color: primaryColor }}>{waitlistName}</Text>
            )}
          </Section>
          <Section>{children}</Section>
          <Hr style={rule} />
          <Section>
            <Text style={footer}>
              <Link href={unsubscribeUrl} style={footerLink}>
                Unsubscribe
              </Link>
              {postalAddress ? (
                <>
                  {" · "}
                  {postalAddress}
                </>
              ) : null}
            </Text>
          </Section>
          {/* Open-tracking pixel (bulk campaigns only — the mailer passes a 1×1 data URI for transactional). */}
          <Img src={pixelUrl} width="1" height="1" alt="" style={{ display: "none" }} />
        </Container>
      </Body>
    </Html>
  );
}

const main = {
  backgroundColor: "#f6f7f9",
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif',
  padding: "24px 0",
};
const container = {
  margin: "0 auto",
  padding: "40px 40px 28px",
  maxWidth: "560px",
  backgroundColor: "#ffffff",
  border: "1px solid #e9e9ee",
  borderRadius: "14px",
};
const header = { paddingBottom: "12px" };
const logo = { display: "block" };
const wordmark = {
  margin: "0",
  fontSize: "17px",
  fontWeight: 700,
  letterSpacing: "-0.01em",
};
const rule = { borderColor: "#ececf0", margin: "32px 0 16px" };
const footer = { color: "#9a9aa6", fontSize: "12px", lineHeight: "18px", margin: "0" };
const footerLink = { color: "#71717a", textDecoration: "underline" };
