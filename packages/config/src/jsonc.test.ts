import { describe, expect, test } from "bun:test";
import { parseJsonc, sealText } from "./jsonc.js";
import { decryptValue, generateKey, importKey, isEncrypted } from "./crypto.js";
import { findUnsealed } from "./seal.js";

describe("parseJsonc", () => {
  test("tolerates comments and trailing commas", () => {
    const obj = parseJsonc(`{
      // line comment
      "a": 1, /* block comment */
      "b": [1, 2,], // trailing comma
    }`);
    expect(obj).toEqual({ a: 1, b: [1, 2] });
  });

  test("throws on a real syntax error", () => {
    expect(() => parseJsonc(`{ "a": }`)).toThrow();
  });
});

describe("sealText (comment-preserving)", () => {
  // acme.transport.smtp.password is a declared SECRET_PATH; host is not.
  const cfg = (pw: string) => `{
  // top-level comment
  "acme": {
    "transport": {
      "smtp": {
        "host": "smtp-relay.gmail.com", // keep this comment
        "password": ${JSON.stringify(pw)}
      }
    }
  }
}
`;

  test("seals only secret-path values and preserves comments + structure", async () => {
    const key = generateKey();
    const { text, result } = await sealText(cfg("app-pass"), key);

    expect(result.sealed).toEqual(["acme.transport.smtp.password"]);
    expect(text).toContain("// top-level comment");
    expect(text).toContain("// keep this comment");
    expect(text).toContain('"host": "smtp-relay.gmail.com"');

    const obj = parseJsonc(text) as any;
    expect(isEncrypted(obj.acme.transport.smtp.password)).toBe(true);
    expect(await decryptValue(await importKey(key), obj.acme.transport.smtp.password)).toBe(
      "app-pass"
    );
  });

  test("is idempotent — re-sealing is a no-op and leaves the text byte-identical", async () => {
    const key = generateKey();
    const once = (await sealText(cfg("p"), key)).text;
    const twice = await sealText(once, key);
    expect(twice.result.sealed).toEqual([]);
    expect(twice.result.alreadySealed).toEqual(["acme.transport.smtp.password"]);
    expect(twice.text).toBe(once);
  });

  test("findUnsealed flags plaintext secrets and is clean after sealing", async () => {
    const key = generateKey();
    expect(await findUnsealed(parseJsonc(cfg("p")))).toEqual(["acme.transport.smtp.password"]);
    const sealed = (await sealText(cfg("p"), key)).text;
    expect(await findUnsealed(parseJsonc(sealed))).toEqual([]);
  });

  test("does not touch non-secret fields", async () => {
    const key = generateKey();
    const { text } = await sealText(cfg("p"), key);
    const obj = parseJsonc(text) as any;
    expect(obj.acme.transport.smtp.host).toBe("smtp-relay.gmail.com");
  });
});
