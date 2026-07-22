import { describe, expect, test } from "bun:test";
import { normalizeSmtpError } from "./smtp.js";

// Build an Error like worker-mailer would throw, run it through the mapper.
function codeFor(message: string, preset?: string): string | undefined {
  const e = new Error(message);
  if (preset) (e as { code?: string }).code = preset;
  return (normalizeSmtpError(e) as { code?: string }).code;
}

describe("normalizeSmtpError → E_* mapping", () => {
  test("4xx / rate-limit text → E_RATE_LIMIT_EXCEEDED", () => {
    expect(codeFor("421 4.7.0 Try again later")).toBe("E_RATE_LIMIT_EXCEEDED");
    expect(codeFor("450 too many messages")).toBe("E_RATE_LIMIT_EXCEEDED");
  });

  test("daily limit → E_DAILY_LIMIT_EXCEEDED", () => {
    expect(codeFor("550 5.4.5 Daily sending limit exceeded")).toBe("E_DAILY_LIMIT_EXCEEDED");
  });

  test("auth failure → E_SENDER_NOT_VERIFIED", () => {
    expect(codeFor("535 5.7.8 Username and Password not accepted")).toBe("E_SENDER_NOT_VERIFIED");
    expect(codeFor("530 Authentication required")).toBe("E_SENDER_NOT_VERIFIED");
  });

  test("recipient rejection → E_RECIPIENT_NOT_ALLOWED", () => {
    expect(codeFor("550 No such user here")).toBe("E_RECIPIENT_NOT_ALLOWED");
    expect(codeFor("553 Mailbox name not allowed")).toBe("E_RECIPIENT_NOT_ALLOWED");
  });

  test("transport-level failure (no SMTP reply) → E_INTERNAL_SERVER_ERROR", () => {
    expect(codeFor("Connection timeout")).toBe("E_INTERNAL_SERVER_ERROR");
    expect(codeFor("socket closed unexpectedly")).toBe("E_INTERNAL_SERVER_ERROR");
    // worker-mailer failing to load (cloudflare:sockets) maps here too → fails over.
    expect(codeFor("Cannot find package 'cloudflare:sockets'")).toBe("E_INTERNAL_SERVER_ERROR");
  });

  test("unrecognized error → no code (retryable, batch continues)", () => {
    expect(codeFor("something unexpected")).toBeUndefined();
  });

  test("preserves an already-set E_* code", () => {
    expect(codeFor("whatever", "E_VALIDATION_ERROR")).toBe("E_VALIDATION_ERROR");
  });
});
