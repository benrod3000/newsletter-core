import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { getClientContextFromJWT } from "@/lib/client-context";
import { verifyTOTP } from "@/lib/totp";
import { rateLimit } from "@/lib/rate-limit";
import { logAudit, AUDIT_ACTIONS, extractRequestMeta } from "@/lib/audit-log";

/**
 * POST /api/auth/totp/disable
 * Disable 2FA for the user.
 * Body: { code } - current TOTP code or recovery code
 */
export async function POST(req: NextRequest) {
  const ctx = getClientContextFromJWT(req);
  if (!ctx) {
    return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "Not authenticated" } }, { status: 401 });
  }

  try {
    const { code } = await req.json().catch(() => ({}));
    if (typeof code !== "string" || !/^(?:\d{6}|[a-fA-F0-9]{10})$/.test(code.trim())) {
      return NextResponse.json({ error: { code: "VALIDATION_ERROR", message: "Enter your current authenticator or recovery code" } }, { status: 400 });
    }
    const rl = await rateLimit(`totp-disable:${ctx.userId}`, 5, 5 / 60, "closed");
    if (!rl.allowed) return NextResponse.json({ error: { code: "RATE_LIMITED", message: "Too many attempts. Try again later." } }, { status: 429 });
    const supabase = getSupabaseClient();

    // Fetch the user to get their stored secret
    const { data: user, error: fetchError } = await supabase
      .from("workspace_users")
      .select("totp_secret, recovery_codes, totp_enabled")
      .eq("id", ctx.userId).eq("workspace_id", ctx.workspaceId).eq("is_active", true)
      .single();

    if (fetchError || !user) {
      return NextResponse.json({ error: { code: "NOT_FOUND", message: "User not found" } }, { status: 404 });
    }

    if (!user.totp_enabled) {
      return NextResponse.json({ error: { code: "ALREADY_DISABLED", message: "2FA is not enabled" } }, { status: 400 });
    }

    const normalized = code.trim().toUpperCase();
    const valid = Boolean(user.totp_secret && verifyTOTP(normalized, user.totp_secret)) || (user.recovery_codes ?? []).includes(normalized);
    if (!valid) return NextResponse.json({ error: { code: "INVALID_CODE", message: "Invalid authenticator or recovery code" } }, { status: 401 });

    // Compare the enrolled secret and recovery-code set to avoid disabling a changed enrollment.
    let query = supabase
      .from("workspace_users")
      .update({
        totp_secret: null,
        totp_enabled: false,
        totp_verified_at: null,
        recovery_codes: [],
      })
      .eq("id", ctx.userId).eq("workspace_id", ctx.workspaceId).eq("is_active", true).eq("totp_enabled", true);
    query = user.totp_secret === null ? query.is("totp_secret", null) : query.eq("totp_secret", user.totp_secret);
    query = user.recovery_codes === null ? query.is("recovery_codes", null) : query.filter("recovery_codes", "eq", `{${user.recovery_codes.join(",")}}`);
    const { data: updated, error: updateError } = await query.select("id").maybeSingle();
    if (updateError) throw updateError;
    if (!updated) return NextResponse.json({ error: { code: "ENROLLMENT_CONFLICT", message: "Security settings changed; reload and try again" } }, { status: 409 });

    const { ip, ua } = extractRequestMeta(req);
    logAudit({
      workspace_id: ctx.workspaceId,
      user_id: ctx.userId,
      action: AUDIT_ACTIONS.TOTP_DISABLED,
      ip_address: ip,
      user_agent: ua,
    });

    return NextResponse.json({ enabled: false }, { status: 200 });
  } catch (e: any) {
    console.error("[totp/disable] Error:", e?.message);
    return NextResponse.json({ error: { code: "INTERNAL_ERROR", message: "Failed to disable 2FA" } }, { status: 500 });
  }
}
