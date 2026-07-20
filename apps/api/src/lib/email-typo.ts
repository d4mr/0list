// Email typo defenses, shared by the signup guard (reject) and — mirrored in
// the www frontend — the "did you mean?" nudge (suggest). Two distinct jobs:
//
//   • hasValidTld(email)  — is the TLD a real one (in the IANA registry)?
//     A ".con" / ".cmo" address can NEVER receive mail, so we refuse it at
//     signup rather than accept it and bounce forever.
//   • suggestEmail(email) — the closest popular-provider correction, or null.
//     Used to enrich the rejection ("did you mean gmail.com?") and, on the
//     frontend, to softly nudge valid-but-suspect addresses (gmial.com).
//
// No external dependency on purpose: the same logic is hand-mirrored in the
// Astro signup page, and this keeps the worker bundle lean.

import { VALID_TLDS } from "./valid-tlds";

// Providers we steer typos toward. A globally-weighted set plus the
// global webmail majors. The legit-but-close ones (ymail/rocketmail/gmx…) are
// listed so an EXACT match short-circuits and we never "correct" a real address.
const POPULAR_DOMAINS = [
  "gmail.com", "googlemail.com",
  "yahoo.com", "yahoo.co.in", "yahoo.in", "ymail.com", "rocketmail.com",
  "hotmail.com", "hotmail.co.uk", "outlook.com", "outlook.in", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "pm.me",
  "aol.com", "zoho.com", "zohomail.in", "rediffmail.com",
  "gmx.com", "mail.com", "yandex.com", "fastmail.com", "hey.com",
];
const POPULAR_DOMAIN_SET = new Set(POPULAR_DOMAINS);

// Single-label TLDs we'll steer an *invalid* TLD toward (e.g. "con" → "com").
// Only consulted when the typed TLD is already known-bad, so precision matters
// more than coverage — kept to the endings real signups actually use.
const POPULAR_TLDS = [
  "com", "net", "org", "edu", "gov", "co", "io", "ai", "app", "dev",
  "me", "info", "biz", "in", "us", "uk", "ca", "au",
];

export interface ParsedEmail {
  local: string;
  domain: string;
}

/** Split into local + lowercased domain. null if it isn't `local@host.tld`-shaped. */
export function parseEmail(email: string): ParsedEmail | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at >= email.length - 1) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).toLowerCase();
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return null;
  return { local, domain };
}

/** The TLD (last domain label), lowercased — or null if unparseable. */
export function tldOf(email: string): string | null {
  const p = parseEmail(email);
  if (!p) return null;
  const tld = p.domain.slice(p.domain.lastIndexOf(".") + 1);
  return tld || null;
}

/**
 * Does this address end in a real TLD? An unparseable address returns `false`
 * (it has no valid TLD). The check is the whole point of "never accept an
 * impossible TLD": `foo@gmail.con` → false.
 */
export function hasValidTld(email: string): boolean {
  const tld = tldOf(email);
  return tld !== null && VALID_TLDS.has(tld);
}

// Damerau–Levenshtein (optimal string alignment): insert / delete / substitute
// cost 1, and an ADJACENT TRANSPOSITION costs 1 too — so "cmo"→"com" is one
// edit, exactly the fat-finger class we're catching. Early-exits via a cap.
function editDistance(a: string, b: string, cap: number): number {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > cap) return cap + 1;
  if (al === 0) return bl;
  if (bl === 0) return al;

  let prevPrev = new Array<number>(bl + 1);
  let prev = new Array<number>(bl + 1);
  let curr = new Array<number>(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;

  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(
        prev[j]! + 1, // deletion
        curr[j - 1]! + 1, // insertion
        prev[j - 1]! + cost // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prevPrev[j - 2]! + 1); // transposition
      }
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1; // whole row past the cap → give up
    [prevPrev, prev, curr] = [prev, curr, prevPrev];
  }
  return prev[bl]!;
}

function closest(value: string, candidates: readonly string[], maxDist: number): string | null {
  let best: string | null = null;
  let bestDist = maxDist + 1;
  for (const cand of candidates) {
    if (cand === value) return cand; // exact: nothing closer
    const d = editDistance(value, cand, maxDist);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return bestDist <= maxDist ? best : null;
}

/**
 * The most likely intended address, or null if it already looks fine / we have
 * no confident correction. Two tiers:
 *
 *   1. Whole-domain typo of a popular provider (gmial.com, gmail.con,
 *      gmail.cmo → gmail.com). For a domain that ALREADY has a valid TLD we
 *      require a single edit (tight — avoids "correcting" ymail.com); for one
 *      with an impossible TLD we allow two (we already know it's wrong).
 *   2. Impossible TLD on any other domain — fix just the ending
 *      (acmecorp.con → acmecorp.com). Never touches the part before the dot.
 *
 * The local part is NEVER altered: that identifies the person.
 */
export function suggestEmail(rawEmail: string): string | null {
  const email = rawEmail.trim().toLowerCase();
  const p = parseEmail(email);
  if (!p) return null;
  const { local, domain } = p;

  // Already a known-good provider domain → never second-guess it.
  if (POPULAR_DOMAIN_SET.has(domain)) return null;

  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  const tldValid = VALID_TLDS.has(tld);

  // Tier 1 — whole domain close to a major provider.
  const domainMatch = closest(domain, POPULAR_DOMAINS, tldValid ? 1 : 2);
  if (domainMatch && domainMatch !== domain) return `${local}@${domainMatch}`;

  // Tier 2 — impossible TLD: correct only the ending, keep the domain body.
  if (!tldValid) {
    const tldMatch = closest(tld, POPULAR_TLDS, tld.length <= 3 ? 1 : 2);
    if (tldMatch && tldMatch !== tld) {
      const body = domain.slice(0, domain.lastIndexOf("."));
      return `${local}@${body}.${tldMatch}`;
    }
  }

  return null;
}
