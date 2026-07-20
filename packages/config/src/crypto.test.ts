import { describe, expect, test } from "bun:test";
import { decryptValue, encryptValue, generateKey, importKey, isEncrypted } from "./crypto.js";

describe("config crypto (AES-256-GCM)", () => {
  test("round-trips a value, tagged enc:v1:", async () => {
    const key = await importKey(generateKey());
    const enc = await encryptValue(key, "hunter2");
    expect(isEncrypted(enc)).toBe(true);
    expect(enc.startsWith("enc:v1:")).toBe(true);
    expect(await decryptValue(key, enc)).toBe("hunter2");
  });

  test("round-trips unicode, empty, and long values", async () => {
    const key = await importKey(generateKey());
    for (const s of ["", "café — 你好 🚀", "x".repeat(10_000)]) {
      expect(await decryptValue(key, await encryptValue(key, s))).toBe(s);
    }
  });

  test("ciphertext differs each call (random IV)", async () => {
    const key = await importKey(generateKey());
    expect(await encryptValue(key, "x")).not.toBe(await encryptValue(key, "x"));
  });

  test("decrypt with the wrong key fails", async () => {
    const enc = await encryptValue(await importKey(generateKey()), "secret");
    expect(decryptValue(await importKey(generateKey()), enc)).rejects.toThrow();
  });

  test("tampered ciphertext fails GCM auth", async () => {
    const key = await importKey(generateKey());
    const enc = await encryptValue(key, "secret-payload-long-enough");
    // Corrupt a char in the MIDDLE of the payload — a last-char flip can land on
    // unused trailing base64 bits and not change any decoded byte.
    const i = Math.floor(enc.length / 2);
    const tampered = enc.slice(0, i) + (enc[i] === "A" ? "B" : "A") + enc.slice(i + 1);
    expect(decryptValue(key, tampered)).rejects.toThrow();
  });

  test("decryptValue passes plaintext through; isEncrypted is a cheap prefix check", async () => {
    expect(isEncrypted("plain")).toBe(false);
    expect(isEncrypted(42)).toBe(false);
    const key = await importKey(generateKey());
    expect(await decryptValue(key, "plain")).toBe("plain");
  });

  test("importKey rejects a non-32-byte key", async () => {
    expect(importKey("dG9vc2hvcnQ")).rejects.toThrow(/32 bytes/); // "tooshort"
  });
});
