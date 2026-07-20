import { describe, expect, test } from "bun:test";
import { buildMime } from "./gmail-api.js";

const base = {
  to: "x@example.com",
  from: { email: "sender@example.com", name: "Example Sender" },
  subject: "hi",
  html: "<p>hi</p>",
  text: "hi",
};

describe("buildMime (RFC 2822)", () => {
  test("emits the expected headers and a multipart/alternative body", () => {
    const m = buildMime({
      ...base,
      replyTo: { email: "team@example.com" },
      headers: { "List-Unsubscribe": "<https://x>" },
    });
    expect(m).toContain("From: Example Sender <sender@example.com>");
    expect(m).toContain("To: x@example.com");
    expect(m).toContain("Reply-To: team@example.com");
    expect(m).toContain("MIME-Version: 1.0");
    expect(m).toContain("List-Unsubscribe: <https://x>");
    expect(m).toContain("multipart/alternative; boundary=");
    expect(m).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(m).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(m.includes("\r\n")).toBe(true); // CRLF line endings
  });

  test("base64-encodes bodies that decode back, including unicode", () => {
    const m = buildMime({ ...base, html: "<h1>Hello 你好</h1>", text: "plain — body" });
    const htmlB64 = m.match(/text\/html[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/)![1].replace(/\r\n/g, "");
    expect(Buffer.from(htmlB64, "base64").toString("utf8")).toBe("<h1>Hello 你好</h1>");
  });

  test("RFC 2047-encodes a non-ASCII subject; ASCII passes through", () => {
    expect(buildMime({ ...base, subject: "Café 你好" })).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(buildMime({ ...base, subject: "Plain subject" })).toContain("Subject: Plain subject");
  });

  test("quotes a display name with specials, bare otherwise", () => {
    expect(buildMime({ ...base, from: { email: "a@b", name: "Doe, John" } })).toContain(
      'From: "Doe, John" <a@b>'
    );
    expect(buildMime({ ...base, from: { email: "a@b", name: "Plain Name" } })).toContain(
      "From: Plain Name <a@b>"
    );
  });

  test("single text/html part when there is no text body (no multipart)", () => {
    const m = buildMime({ ...base, text: "" });
    expect(m).not.toContain("multipart/alternative");
    expect(m).toContain('Content-Type: text/html; charset="UTF-8"');
  });
});
