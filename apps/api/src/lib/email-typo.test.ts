import { describe, expect, test } from "bun:test";

import { hasValidTld, suggestEmail, tldOf } from "./email-typo.js";

describe("hasValidTld — the 'never accept an impossible TLD' guard", () => {
  test("real TLDs pass", () => {
    for (const e of [
      "a@gmail.com",
      "a@yahoo.co.in",
      "a@example.fit", // .fit is a real TLD
      "a@foo.io",
      "a@foo.engineering",
    ]) {
      expect(hasValidTld(e)).toBe(true);
    }
  });

  test("impossible TLDs are rejected (the gmail.con class)", () => {
    for (const e of ["a@gmail.con", "a@gmail.cmo", "a@yahoo.vom", "a@foo.xyzzy", "a@foo.c"]) {
      expect(hasValidTld(e)).toBe(false);
    }
  });

  test("unparseable addresses have no valid TLD", () => {
    for (const e of ["", "a", "a@", "@b.com", "a@localhost", "a@b."]) {
      expect(hasValidTld(e)).toBe(false);
    }
  });

  test("tldOf extracts the last label only (multi-label suffixes)", () => {
    expect(tldOf("a@foo.co.in")).toBe("in");
    expect(tldOf("A@FOO.COM")).toBe("com");
  });
});

describe("suggestEmail — 'did you mean?'", () => {
  test("impossible TLD on a popular domain → the real domain", () => {
    expect(suggestEmail("naman@gmail.con")).toBe("naman@gmail.com");
    expect(suggestEmail("naman@gmail.cmo")).toBe("naman@gmail.com"); // transposition
    expect(suggestEmail("a@yahoo.con")).toBe("a@yahoo.com");
  });

  test("domain-body typo of a popular provider → corrected (valid TLD)", () => {
    expect(suggestEmail("a@gmial.com")).toBe("a@gmail.com");
    expect(suggestEmail("a@gmai.com")).toBe("a@gmail.com");
    expect(suggestEmail("a@hotmial.com")).toBe("a@hotmail.com");
  });

  test("impossible TLD on a CUSTOM domain → fix only the ending", () => {
    expect(suggestEmail("careers@acmecorp.con")).toBe("careers@acmecorp.com");
  });

  test("never rewrites the local part", () => {
    // The bit before @ identifies the person — only the domain may change.
    expect(suggestEmail("c.a.naman.begur@gmail.con")).toBe("c.a.naman.begur@gmail.com");
  });

  test("leaves good / unknown-but-valid addresses alone", () => {
    for (const e of [
      "a@gmail.com", // exact popular
      "a@ymail.com", // legit Yahoo domain, close to gmail — must NOT suggest gmail
      "a@example.fit", // real custom domain, valid TLD, far from any provider
      "user@mycompany.io",
    ]) {
      expect(suggestEmail(e)).toBeNull();
    }
  });

  test("case/space-insensitive", () => {
    expect(suggestEmail("  Naman@GMAIL.CON ")).toBe("naman@gmail.com");
  });
});
