import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { getClientContextFromJWT } from "@/lib/client-context";
import { verifyTOTP, generateRecoveryCodes } from "@/lib/totp";
import { rateLimit } from "@/lib/rate-limit";
import { logAudit, AUDIT_ACTIONS, extractRequestMeta } from "@/lib/audit-log";

/**
 * POST /api/auth/totp/enable
 * Verify a TOTP code and enable 2FA for the user.
 * Body: { secret, code }
 */
export async function POST(req: NextRequest) {
  const ctx = getClientContextFromJWT(req);
  if (!ctx) {
    return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "Not authenticated" } }, { status: 401 });
  }

  try {
    const { secret, code } = await req.json();

    if (typeof secret !== "string" || secret.length < 16 || secret.length > 128 || typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return NextResponse.json({ error: { code: "VALIDATION_ERROR", message: "Secret and code are required" } }, { status: 400 });
    }

    const rl = await rateLimit(`totp-enable:${ctx.userId}`, 5, 5 / 60, "closed");
    if (!rl.allowed) return NextResponse.json({ error: { code: "RATE_LIMITED", message: "Too many attempts. Try again later." } }, { status: 429 });

    if (!verifyTOTP(code, secret)) {
      return NextResponse.json({ error: { code: "INVALID_CODE", message: "Invalid code. Try again." } }, { status: 400 });
    }

    const recoveryCodes = generateRecoveryCodes();
    const supabase = getSupabaseClient();

    const { data: updated, error } = await supabase
      .from("workspace_users")
      .update({
        totp_secret: secret,
        totp_enabled: true,
        totp_verified_at: new Date().toISOString(),
        recovery_codes: recoveryCodes,
      })
      .eq("id", ctx.userId).eq("workspace_id", ctx.workspaceId).eq("is_active", true)
      .eq("totp_enabled", false).select("id").maybeSingle();

    if (error) throw error;
    if (!updated) return NextResponse.json({ error: { code: "ENROLLMENT_CONFLICT", message: "Account unavailable or two-factor authentication is already enabled" } }, { status: 409 });

    const { ip, ua } = extractRequestMeta(req);
    logAudit({
      workspace_id: ctx.workspaceId,
      user_id: ctx.userId,
      action: AUDIT_ACTIONS.TOTP_ENABLED,
      ip_address: ip,
      user_agent: ua,
    });

    return NextResponse.json({ enabled: true, recovery_codes: recoveryCodes }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e: any) {
    console.error("[totp/enable] Error:", e?.message);
    return NextResponse.json({ error: { code: "INTERNAL_ERROR", message: "Failed to enable 2FA" } }, { status: 500 });
  }
}
