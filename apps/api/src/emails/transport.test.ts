import { beforeEach, describe, expect, mock, test } from "bun:test";

// Stub the smtp + gmail transports so we test transport.ts's chain/failover
// logic in isolation (and avoid loading worker-mailer's cloudflare:sockets).
// These run BEFORE the dynamic import of ./transport below, so it binds to them.
let smtpBehavior: () => Promise<{ messageId?: string }>;
let gmailBehavior: () => Promise<{ messageId?: string }>;
mock.module("./smtp", () => ({ sendViaSmtp: () => smtpBehavior() }));
mock.module("./gmail-api", () => ({ sendViaGmailApi: () => gmailBehavior() }));

const { sendMail, isEmailConfigured, _resetCooldownsForTest } = await import("./transport.js");

const msg = {
  to: "x@example.com",
  from: { email: "sender@example.com" },
  subject: "s",
  html: "<p>h</p>",
  text: "t",
};

const coded = (c: string) => {
  const e = new Error(c);
  (e as { code?: string }).code = c;
  return e;
};

// Fake env carrying the Cloudflare EMAIL binding with a controllable send().
const envWith = (cf: () => Promise<{ messageId?: string }>) =>
  ({ EMAIL: { send: () => cf() }, EMAIL_FROM: "sender@example.com" }) as any;

const fullChain = (over: Record<string, unknown> = {}) =>
  ({
    order: ["cloudflare", "smtp", "gmail"],
    failover: true,
    smtp: { host: "h", port: 587, username: "u", password: "p" },
    gmail: { clientId: "c", clientSecret: "s", refreshToken: "r" },
    ...over,
  }) as any;

beforeEach(() => {
  _resetCooldownsForTest();
  smtpBehavior = async () => ({ messageId: "smtp-1" });
  gmailBehavior = async () => ({ messageId: "gmail-1" });
});

describe("sendMail — failover chain", () => {
  test("primary (cloudflare) success: no failover", async () => {
    const r = await sendMail(envWith(async () => ({ messageId: "cf-1" })), fullChain(), msg);
    expect(r.messageId).toBe("cf-1");
  });

  test("cloudflare throttled → fails over to smtp", async () => {
    const r = await sendMail(
      envWith(async () => {
        throw coded("E_RATE_LIMIT_EXCEEDED");
      }),
      fullChain(),
      msg
    );
    expect(r.messageId).toBe("smtp-1");
  });

  test("cloudflare + smtp fail → gmail (last in chain)", async () => {
    smtpBehavior = async () => {
      throw coded("E_INTERNAL_SERVER_ERROR");
    };
    const r = await sendMail(
      envWith(async () => {
        throw coded("E_RATE_LIMIT_EXCEEDED");
      }),
      fullChain(),
      msg
    );
    expect(r.messageId).toBe("gmail-1");
  });

  test("recipient error → NO failover (would fail identically / risk double-send)", async () => {
    let smtpCalled = false;
    smtpBehavior = async () => {
      smtpCalled = true;
      return { messageId: "smtp-1" };
    };
    expect(
      sendMail(
        envWith(async () => {
          throw coded("E_RECIPIENT_NOT_ALLOWED");
        }),
        fullChain(),
        msg
      )
    ).rejects.toMatchObject({ code: "E_RECIPIENT_NOT_ALLOWED" });
    expect(smtpCalled).toBe(false);
  });

  test("failover:false → only the primary is tried, then throws", async () => {
    let smtpCalled = false;
    smtpBehavior = async () => {
      smtpCalled = true;
      return { messageId: "smtp-1" };
    };
    expect(
      sendMail(
        envWith(async () => {
          throw coded("E_RATE_LIMIT_EXCEEDED");
        }),
        fullChain({ failover: false }),
        msg
      )
    ).rejects.toMatchObject({ code: "E_RATE_LIMIT_EXCEEDED" });
    expect(smtpCalled).toBe(false);
  });

  test("order is respected (gmail first)", async () => {
    const r = await sendMail(
      envWith(async () => ({ messageId: "cf-1" })),
      fullChain({ order: ["gmail", "cloudflare"] }),
      msg
    );
    expect(r.messageId).toBe("gmail-1");
  });

  test("every transport throttled → throws the LAST attempt's error", async () => {
    smtpBehavior = async () => {
      throw coded("E_RATE_LIMIT_EXCEEDED");
    };
    gmailBehavior = async () => {
      throw coded("E_DAILY_LIMIT_EXCEEDED");
    };
    expect(
      sendMail(
        envWith(async () => {
          throw coded("E_RATE_LIMIT_EXCEEDED");
        }),
        fullChain(),
        msg
      )
    ).rejects.toMatchObject({ code: "E_DAILY_LIMIT_EXCEEDED" });
  });

  test("unconfigured smtp/gmail blocks are skipped → cloudflare-only", async () => {
    const r = await sendMail(
      envWith(async () => ({ messageId: "cf-1" })),
      { order: ["cloudflare", "smtp", "gmail"], failover: true } as any,
      msg
    );
    expect(r.messageId).toBe("cf-1");
  });

  test("no usable transport → throws E_VALIDATION_ERROR", async () => {
    expect(
      sendMail({ EMAIL_FROM: "sender@example.com" } as any, { order: ["cloudflare"], failover: true } as any, msg)
    ).rejects.toMatchObject({ code: "E_VALIDATION_ERROR" });
  });
});

describe("isEmailConfigured", () => {
  test("true only with both the EMAIL binding and EMAIL_FROM", () => {
    expect(isEmailConfigured({ EMAIL: {}, EMAIL_FROM: "x" } as any)).toBe(true);
    expect(isEmailConfigured({ EMAIL_FROM: "x" } as any)).toBe(false);
    expect(isEmailConfigured({ EMAIL: {} } as any)).toBe(false);
  });
});
