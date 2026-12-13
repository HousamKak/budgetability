/**
 * Supabase client for the LIVE Budgetability backend.
 *
 * Signs in as a real app user with email + password; every query then runs
 * under that user's Row-Level-Security policies — exactly like the web and
 * mobile apps. The URL and publishable key are public client values (the
 * same ones shipped in both app bundles); the credentials are yours.
 *
 * Env:
 *   SUPABASE_EMAIL      (required) your Budgetability account email
 *   SUPABASE_PASSWORD   (required) your Budgetability account password
 *   SUPABASE_URL        (optional) defaults to the production project
 *   SUPABASE_PUBLISHABLE_KEY (optional) defaults to the production key
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const SUPABASE_URL = (
  process.env.SUPABASE_URL ?? "https://efnvyvjxqmnltcdbxwzh.supabase.co"
).replace(/\/$/, "");
const SUPABASE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ??
  "sb_publishable_PTyCYM_CZ2WZ3ObFErHSVw_YNBCwNUy";

/** The stdio server's own client, signed in with SUPABASE_EMAIL / SUPABASE_PASSWORD. */
const passwordClient: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false, // no storage in a stdio server; keep in memory
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});

/**
 * Over HTTP every request carries its own user's OAuth access token. The
 * handler runs the tool inside requestContext.run(), and `supabase` and
 * ensureUserId() below resolve to that user, so RLS scopes every query to
 * them. Outside a request (stdio) they fall back to the password client.
 */
type RequestContext = { client: SupabaseClient; userId: string };
export const requestContext = new AsyncLocalStorage<RequestContext>();

export const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop) {
    const client = requestContext.getStore()?.client ?? passwordClient;
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});

/** A client that sends this access token on every call (RLS runs as its user). */
export function clientForToken(accessToken: string): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** Ask Supabase Auth who this token belongs to. null when it is invalid or expired. */
export async function userIdForToken(accessToken: string): Promise<string | null> {
  const { data, error } = await passwordClient.auth.getUser(accessToken);
  if (error || !data.user) return null;
  return data.user.id;
}

let userId: string | null = null;

/** The user every query runs as: the request's user over HTTP, else sign in once (stdio). */
export async function ensureUserId(): Promise<string> {
  const ctx = requestContext.getStore();
  if (ctx) return ctx.userId;
  if (userId) return userId;
  const email = process.env.SUPABASE_EMAIL;
  const password = process.env.SUPABASE_PASSWORD;
  if (!email || !password) {
    throw new Error("Set SUPABASE_EMAIL and SUPABASE_PASSWORD to your Budgetability login");
  }
  const { data, error } = await passwordClient.auth.signInWithPassword({ email, password });
  if (error || !data.user) {
    throw new Error(`Supabase sign-in failed: ${error?.message ?? "no user"}`);
  }
  userId = data.user.id;
  return userId;
}

/** Throw a readable error when a PostgREST call fails. */
export function check(error: { message: string } | null, what: string): void {
  if (error) throw new Error(`${what}: ${error.message}`);
}

export const newId = (): string => globalThis.crypto.randomUUID();

/** Round to 2 decimals — all money passes through this on write. */
export const money = (n: number): number => Math.round(n * 100) / 100;

export function currentMonthKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Strip characters that would break a PostgREST .or() filter expression. */
export const sanitizeLike = (s: string): string => s.replace(/[(),.%]/g, " ").trim();
