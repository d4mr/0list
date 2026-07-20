import type { Context } from "hono";
import type { Env } from "../bindings";

// Type constraint for contexts that have our Env bindings
type HasEnvBindings = { Bindings: Env }

/**
 * Generate a secure random token
 */
export function generateToken(length: number = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Validate email format
 */
export function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email) && email.length <= 254;
}

/**
 * Normalize email (lowercase, trim)
 */
export function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

/**
 * Get client IP from request
 */
export function getClientIp<E extends HasEnvBindings>(c: Context<E>): string | null {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    null
  );
}

/**
 * Get base URL for the app
 */
export function getBaseUrl<E extends HasEnvBindings>(c: Context<E>): string {
  if (c.env.BASE_URL) {
    return c.env.BASE_URL;
  }
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
}

/**
 * Pull a display name out of a signup's custom fields. Waitlists name the
 * field differently, so check the common keys. Returns null when there's
 * nothing usable. `firstNameOnly` returns just the first token (for greetings).
 */
export function customFieldName(
  customData: Record<string, string> | null | undefined,
  firstNameOnly = false
): string | null {
  if (!customData) return null;
  for (const key of ["name", "fullName", "full_name", "firstName", "first_name"]) {
    const v = customData[key];
    if (typeof v === "string" && v.trim()) {
      const full = v.trim();
      return firstNameOnly ? full.split(/\s+/)[0] : full;
    }
  }
  return null;
}

/**
 * Slugify a string
 */
export function slugify(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Format date for display
 */
export function formatDate(date: Date | number): string {
  const d = typeof date === "number" ? new Date(date) : date;
  return d.toISOString();
}

/**
 * Simple hash for rate limiting keys
 */
export async function hashString(str: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Sleep for a given number of milliseconds
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Safe JSON parse
 */
export function safeJsonParse<T>(str: string, fallback: T): T {
  try {
    return JSON.parse(str) as T;
  } catch {
    return fallback;
  }
}
