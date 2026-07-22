import { describe, expect, test } from "bun:test";
import {
  TransportSchema,
  WaitlistConfigSchema,
  isSecretPath,
  resolveIdentity,
} from "./index.js";

describe("TransportSchema", () => {
  test("defaults to cloudflare-only with failover on", () => {
    const t = TransportSchema.parse(undefined);
    expect(t.order).toEqual(["cloudflare"]);
    expect(t.failover).toBe(true);
    expect(t.smtp).toBeUndefined();
    expect(t.gmail).toBeUndefined();
  });

  test("parses a full chain and defaults the smtp port", () => {
    const t = TransportSchema.parse({
      order: ["cloudflare", "smtp", "gmail"],
      smtp: { host: "smtp-relay.gmail.com", username: "u@x", password: "p" },
      gmail: { clientId: "c", clientSecret: "s", refreshToken: "r" },
    });
    expect(t.order).toEqual(["cloudflare", "smtp", "gmail"]);
    expect(t.smtp?.port).toBe(587);
    expect(t.gmail?.sender).toBeUndefined();
  });

  test("rejects an unknown transport in order", () => {
    expect(() => TransportSchema.parse({ order: ["resend"] })).toThrow();
  });

  test("smtp block requires host/username/password", () => {
    expect(() => TransportSchema.parse({ smtp: { host: "h" } })).toThrow();
  });

  test("gmail block requires clientId/clientSecret/refreshToken", () => {
    expect(() => TransportSchema.parse({ gmail: { clientId: "c" } })).toThrow();
  });
});

describe("WaitlistConfigSchema", () => {
  test("undefined yields safe defaults including a cloudflare transport", () => {
    const c = WaitlistConfigSchema.parse(undefined);
    expect(c.transport.order).toEqual(["cloudflare"]);
    expect(c.notifications.discord.enabled).toBe(false);
    expect(c.identity).toEqual({});
  });
});

describe("resolveIdentity precedence (campaign → list → env)", () => {
  test("picks the most specific defined value per field", () => {
    const r = resolveIdentity(
      { from: "campaign@x" },
      { from: "list@x", replyTo: "listreply@x" },
      { from: "env@x", fromName: "Env Name" }
    );
    expect(r.from).toBe("campaign@x"); // campaign wins
    expect(r.replyTo).toBe("listreply@x"); // list wins (campaign unset)
    expect(r.fromName).toBe("Env Name"); // env fallback
  });
});

describe("isSecretPath", () => {
  test("matches declared secret paths (slug = wildcard)", () => {
    expect(isSecretPath(["acme", "transport", "smtp", "password"])).toBe(true);
    expect(isSecretPath(["acme", "transport", "gmail", "clientSecret"])).toBe(true);
    expect(isSecretPath(["acme", "transport", "gmail", "refreshToken"])).toBe(true);
    expect(isSecretPath(["acme", "notifications", "discord", "webhookUrl"])).toBe(true);
  });

  test("does not match non-secret paths", () => {
    expect(isSecretPath(["acme", "transport", "smtp", "host"])).toBe(false);
    expect(isSecretPath(["acme", "transport", "gmail", "clientId"])).toBe(false);
    expect(isSecretPath(["acme", "identity", "from"])).toBe(false);
    expect(isSecretPath(["acme", "transport", "smtp"])).toBe(false); // too short
  });
});
