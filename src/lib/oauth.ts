import { createClientJWT } from "./jwt";
import crypto from "crypto";

const API_BASE = process.env.API_URL
  || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null)
  || "https://newsletter-core.vercel.app";

export const OAUTH_REDIRECT = `${API_BASE}/api/auth/oauth`;

/** OAuth CSRF protection */
export function generateOAuthState(): { value: string; cookie: string } {
  const value = crypto.randomBytes(32).toString("hex");
  return { value, cookie: `oauth_state=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` };
}

export function verifyOAuthState(state: string | null, cookie: string | null): boolean {
  if (!state || !cookie) return false;
  if (state.length !== cookie.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookie));
  } catch {
    return false;
  }
}

/**
 * Exchange Google authorization code for tokens
 */
export async function getGoogleTokens(code: string): Promise<{ access_token: string; email: string; name: string; sub: string }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      // `client_id`, not `workspace_id`. This is OAuth's parameter name, fixed by
      // the spec, and it has nothing to do with the database column of the same
      // former name. The tenancy rename (commit 9510450) replaced `client_id` ->
      // `workspace_id` across the codebase and swept this up with it, so the token
      // exchange has been missing a required parameter - and Google sign-in has
      // been broken - ever since.
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: `${OAUTH_REDIRECT}/google/callback`,
      grant_type: "authorization_code",
    }),
  });
  const tokens = await res.json();
  if (!res.ok || typeof tokens.access_token !== "string" || !tokens.access_token) throw new Error("Failed to get Google tokens");

  // Fetch user info
  const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const user = await userRes.json();

  // An unverified address must not be able to claim an account.
  //
  // findOrCreateOAuthUser matches an existing workspace user by email alone, so
  // whoever presents an address gets that account. Without this check, registering
  // a provider account against someone else's address and never proving ownership
  // of it is enough to sign in as them.
  if (!userRes.ok || typeof user.email !== "string" || !user.email.trim() || user.verified_email !== true) {
    throw new Error("Google account has no verified email address");
  }

  return { access_token: tokens.access_token, email: user.email, name: user.name, sub: user.id };
}

/**
 * Exchange GitHub authorization code for tokens
 */
export async function getGitHubTokens(code: string): Promise<{ access_token: string; email: string; name: string; login: string }> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      code,
      // See the note in getGoogleTokens: OAuth's parameter, not the renamed column.
      client_id: process.env.GITHUB_CLIENT_ID!,
      client_secret: process.env.GITHUB_CLIENT_SECRET!,
    }),
  });
  const tokens = await res.json();
  if (!res.ok || typeof tokens.access_token !== "string" || !tokens.access_token) throw new Error("Failed to get GitHub tokens");

  // Fetch user info
  const [userRes, emailsRes] = await Promise.all([
    fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${tokens.access_token}` } }),
    fetch("https://api.github.com/user/emails", { headers: { Authorization: `Bearer ${tokens.access_token}` } }),
  ]);
  const user = await userRes.json();
  const emails = await emailsRes.json();
  // Primary *and* verified. This took the primary address whether or not GitHub
  // had confirmed it, and fell back to the profile's public email, which is not
  // verified either - so an address the user never proved they own could be used
  // to match an existing account. See the note in getGoogleTokens.
  const primaryEmail = userRes.ok && emailsRes.ok && Array.isArray(emails)
    ? emails.find((e: { primary?: boolean; verified?: boolean; email?: string }) => e.primary === true && e.verified === true)?.email
    : undefined;

  if (typeof primaryEmail !== "string" || !primaryEmail.trim()) {
    throw new Error("GitHub account has no verified primary email address");
  }

  return { access_token: tokens.access_token, email: primaryEmail, name: user.name || user.login, login: user.login };
}

export class GitHubRegistrationClosedError extends Error {
  constructor() {
    super("GitHub registration is closed");
    this.name = "GitHubRegistrationClosedError";
  }
}

/**
 * Find or create a workspace user from OAuth email
 * Returns { token, workspaceId, email, role }
 */
export async function findOrCreateOAuthUser(email: string, name: string, allowCreate = true): Promise<{
  token?: string;
  workspaceId: string;
  email: string;
  role: string;
  requires_totp?: boolean;
  partial_token?: string;
}> {
  const supabaseUrl = process.env.SUPABASE_URL!;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const auth = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };

  // Google returns no `name` for accounts that have not set one, and this is the
  // first thing to call `.toLowerCase()` on it - which throws, failing the whole
  // sign-in at the last step, after the provider round trip has succeeded.
  const safeName = (name || email.split("@")[0] || "New").trim() || "New";

  // Read existing memberships or provision all three rows in one transaction.
  const rpc = allowCreate ? "resolve_verified_oauth_member" : "resolve_existing_verified_oauth_member";
  const checkRes = await fetch(`${supabaseUrl}/rest/v1/rpc/${rpc}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(allowCreate
      ? { p_email: email.trim().toLowerCase(), p_name: safeName }
      : { p_email: email.trim().toLowerCase() }),
  });
  const existing = await checkRes.json();

  if (!checkRes.ok || !Array.isArray(existing)) throw new Error("Could not verify existing account");
  if (!allowCreate && existing.length === 0) throw new GitHubRegistrationClosedError();
  if (existing.length > 1) throw new Error("Multiple workspaces match this email; sign in with your workspace credentials");
  if (existing.length > 0) {
    const user = existing[0];
    if (user.is_active !== true || !user.id || !user.workspace_id || !["owner", "editor", "viewer"].includes(user.role)) {
      throw new Error("Account unavailable");
    }
    if (user.totp_enabled) {
      // Audience "totp_pending" - no workspace access until the second factor
      // is exchanged at /api/auth/totp/verify. Deliberately not returned as
      // `token`: callers must not treat this as a session.
      const partialToken = createClientJWT(user.workspace_id, user.id, user.email, user.role, 300, "totp_pending");
      return { requires_totp: true, partial_token: partialToken, workspaceId: user.workspace_id, email: user.email, role: user.role };
    }
    const token = createClientJWT(user.workspace_id, user.id, user.email, user.role);
    return { token, workspaceId: user.workspace_id, email: user.email, role: user.role };
  }

  throw new Error("Could not verify existing account");
}
