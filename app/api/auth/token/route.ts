import { NextRequest, NextResponse } from "next/server";
import { createClientJWT, verifyPassword } from "@/lib/jwt";
import { rateLimit } from "@/lib/rate-limit";
import { loginSchema } from "@/lib/validators";
import { apiError } from "@/lib/api-response";
import { ZodError } from "zod";
import { logAudit, AUDIT_ACTIONS, extractRequestMeta } from "@/lib/audit-log";
import { verifyTurnstileToken } from "@/lib/turnstile";
import { isDemoAccount } from "@/lib/demo";
import { recordLogin } from "@/lib/record-login";
import { getSupabaseClient } from "@/lib/supabase";
import { logError } from "@/lib/logger";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(req: NextRequest) {
  // Rate limit: 5 attempts per minute per IP.
  // Fails closed: if the shared limiter is down, reject rather than remove the brute-force
  // ceiling on the login endpoint.
  const { ip, ua } = extractRequestMeta(req);
  const rl = await rateLimit(`login:${ip}`, 5, 5 / 60, "closed");
  const rateHeaders = { "X-RateLimit-Limit": String(rl.limit), "X-RateLimit-Remaining": String(rl.remaining), "Access-Control-Allow-Origin": "*" };
  if (!rl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", message: "Too many attempts", retryAfter: rl.retryAfter } },
      { status: 429, headers: { ...rateHeaders, "Retry-After": String(rl.retryAfter) } }
    );
  }

  try {
    const body = loginSchema.parse(await req.json());
    const { email, password, workspaceId, turnstile_token } = body;
    const userEmail = email.toLowerCase().trim();

    // Skip Turnstile for the demo account (uses fixed test domain)
    if (!isDemoAccount(userEmail)) {
      if (!turnstile_token || !(await verifyTurnstileToken(turnstile_token))) {
        return apiError(400, "SECURITY_CHECK_FAILED", "Security check failed. Please try again.");
      }
    }

    const supabaseUrl = process.env.SUPABASE_URL!;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
    const auth = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` };

    let url = `${supabaseUrl}/rest/v1/workspace_users?select=id,workspace_id,email,password_hash,role,totp_enabled&email=eq.${encodeURIComponent(userEmail)}&limit=1`;
    if (workspaceId) url += `&workspace_id=eq.${encodeURIComponent(workspaceId)}`;

    const res = await fetch(url, { headers: auth });
    const users = await res.json();

    if (!users?.length) {
      logAudit({ workspace_id: "unknown", action: AUDIT_ACTIONS.LOGIN_FAILED, details: { email: userEmail, reason: "user_not_found" }, ip_address: ip, user_agent: ua });
      return apiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }

    const user = users[0];

    const { valid, rehash } = await verifyPassword(password, user.password_hash);
    if (!valid) {
      logAudit({ workspace_id: user.workspace_id, user_id: user.id, action: AUDIT_ACTIONS.LOGIN_FAILED, details: { reason: "wrong_password" }, ip_address: ip, user_agent: ua });
      return apiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
    }

    // Auto-upgrade a legacy password hash.
    //
    // Third instance of the same defect in this file: a PostgREST PATCH with a
    // JSON body and no Content-Type, which the server answers 415, wrapped in a
    // .catch that could not have caught it anyway because fetch does not reject
    // on an error status. So no legacy hash has ever actually been upgraded -
    // the branch runs, the request is refused, and the next sign-in takes the
    // same branch again.
    if (rehash) {
      const { error: rehashError } = await getSupabaseClient()
        .from("workspace_users")
        .update({ password_hash: rehash })
        .eq("id", user.id);

      // Not fatal: the password verified, and the stored hash is old rather
      // than wrong. Reported so a permanent failure is visible instead of
      // retrying forever in silence.
      if (rehashError) logError(rehashError, { route: "auth.token.rehash", userId: user.id });
    }

    // Check if TOTP is required - if so, return a partial token that needs verification
    if (user.totp_enabled) {
      // Audience "totp_pending": password verified, second factor still outstanding.
      // This token is rejected by every workspace route until it is exchanged
      // for a session token at /api/auth/totp/verify.
      const partialToken = createClientJWT(user.workspace_id, user.id, user.email, user.role, 300, "totp_pending"); // 5 min partial token
      return NextResponse.json({
        requires_totp: true,
        partial_token: partialToken,
        workspaceId: user.workspace_id,
        email: user.email,
      }, { status: 200, headers: rateHeaders });
    }

    const expiresIn = 86400 * 30;
    const token = createClientJWT(user.workspace_id, user.id, user.email, user.role, expiresIn);

    await recordLogin(user.id, { ip, ua });

    logAudit({ workspace_id: user.workspace_id, user_id: user.id, action: AUDIT_ACTIONS.LOGIN, ip_address: ip, user_agent: ua });

    return NextResponse.json({
      token, workspaceId: user.workspace_id, email: user.email, role: user.role, expiresIn,
    }, { status: 200, headers: rateHeaders });
  } catch (e: any) {
    if (e instanceof ZodError) {
      return apiError(400, "VALIDATION_ERROR", "Invalid request", { fields: e.issues });
    }
    console.error("Login error:", e?.message);
    return apiError(500, "INTERNAL_ERROR", "Login failed");
  }
}
