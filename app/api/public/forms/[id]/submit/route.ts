import { formLinkSource } from "@/lib/form-link-source";
import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { readFormIpContext, formIpSnapshot } from "@/lib/form-ip-context";
import { resolveFormLocation, applyDeviceLocationSetting } from "@/lib/form-location";
import { rateLimit } from "@/lib/rate-limit";
import { isDisposableEmail } from "@/lib/disposable-emails";
import { verifyTurnstileToken } from "@/lib/turnstile";
import { logError } from "@/lib/logger";
import { getClientIp } from "@/lib/client-ip";
import { getApiBaseUrl } from "@/lib/geo-utils";
import { resolveBranding, BRANDING_COLUMNS } from "@/lib/branding";
import { sendLeadMagnetEmail } from "@/lib/email/lead-magnet";
import type { TablesUpdate } from "@/lib/database.types";
import { newCapturePermission } from "@/lib/capture-permission";
import { smsEnabled } from "@/lib/features";
import { toE164 } from "@/lib/phone";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * POST /api/public/forms/[id]/submit
 * Public endpoint - accepts an email, adds the subscriber to the widget's
 * target list, records the submission, and delivers a requested lead magnet.
 * Legacy custom automation execution is paused; no automation logs are enqueued.
 *
 * The email is sent here, inline. It previously relied entirely on a
 * subscriber_joined automation, which sent nothing: production has no
 * automation_triggers, so the lookup returned empty and the helper returned
 * without doing anything, while the widget told the visitor to check their inbox.
 *
 * Keyed by widget id for the same reason as the GET alongside it: slug is only
 * unique per workspace, so matching on it alone could resolve to another
 * tenant's widget and file the submission under the wrong workspace.
 *
 * Body: {
 *   email: string,
 *   first_name?: string,
 *   last_name?: string,
 *   phone?: string,
 *   sms_consent?: boolean,
 *   postal_code?: string,
 *   message?: string,
 *   device_location_consent?: boolean,
 *   browser_latitude?: number,
 *   browser_longitude?: number,
 *   turnstile_token?: string,
 * }
 *
 * Returns { ok: true, download_url } - the download link or coupon code is
 * returned here rather than by the config endpoint, so it cannot be read
 * without actually submitting.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = getSupabaseClient();

  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: "Form not found" }, { status: 404, headers: CORS_HEADERS });
  }

  // Rate limit: 10 submissions per minute per IP.
  const ip = getClientIp(req);
  const { allowed, retryAfter } = await rateLimit(`widget-submit:${ip}`, 10, 10 / 60);
  if (!allowed) {
    return NextResponse.json(
      { error: "Too many submissions. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(retryAfter), "Access-Control-Allow-Origin": "*" },
      }
    );
  }

  let body: {
    link_source?: unknown;
    attempt_id?: string;
    email?: string;
    first_name?: string;
    last_name?: string;
    phone?: string;
    sms_consent?: boolean;
    sms_notice?: string;
    analytics_consent?: boolean;
    download_measurement?: string;
    permission_version?: string;
    displayed_subscription?: boolean;
    postal_code?: string;
    message?: string;
    device_location_consent?: boolean;
    browser_latitude?: number;
    browser_longitude?: number;
    turnstile_token?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400, headers: CORS_HEADERS });
  }

  if (!body || typeof body !== "object" ||
      (body.attempt_id !== undefined && (typeof body.attempt_id !== "string" || !UUID_RE.test(body.attempt_id))) ||
      [body.email, body.first_name, body.last_name, body.phone, body.postal_code, body.message, body.turnstile_token]
        .some(value => value != null && typeof value !== "string")) {
    return NextResponse.json({ error: "Invalid form fields." }, { status: 400, headers: CORS_HEADERS });
  }
  const email = body.email?.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json(
      { error: "Please enter a valid email address." },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  // Verified when supplied. Note this is not enforcement: a caller that omits
  // the token skips the check entirely, so this cannot be relied on as bot
  // protection while the form does not render a Turnstile. Per-IP rate limiting
  // above is the control that actually applies today.
  if (body.turnstile_token && !(await verifyTurnstileToken(body.turnstile_token))) {
    return NextResponse.json(
      { error: "Security check failed. Please try again." },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  if (isDisposableEmail(email)) {
    return NextResponse.json(
      { error: "Disposable email addresses are not allowed." },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  // `name` and `headline` are read so the delivery email can say what it is
  // delivering rather than "your download".
  const { data: widget, error: widgetError } = await supabase
    .from("widgets")
    .select("id, workspace_id, slug, list_id, fields, download_url, asset_id, is_active, type, name, headline, email_subject, email_body, email_heading, subscribe_to_list, collect_location, assets(public_url)")
    .eq("id", id)
    .maybeSingle();

  if (widgetError) {
    logError(widgetError, { route: "public.forms.submit", widgetId: id });
    return NextResponse.json({ error: "Failed to load form" }, { status: 500, headers: CORS_HEADERS });
  }

  if (!widget) {
    return NextResponse.json({ error: "Form not found" }, { status: 404, headers: CORS_HEADERS });
  }

  if (!widget.is_active) {
    return NextResponse.json(
      { error: "This form is no longer accepting submissions." },
      { status: 410, headers: CORS_HEADERS }
    );
  }

  const { workspace_id: workspaceId, list_id: listId, slug } = widget;
  const subscribes = widget.subscribe_to_list === true;
  // Avoid granting a different permission if the publisher edited the form while it was open.
  if (body.permission_version !== undefined && (body.permission_version !== "capture-analytics-v1" ||
      body.displayed_subscription !== subscribes || typeof body.analytics_consent !== "boolean")) {
    return NextResponse.json({ error: "This form has changed. Refresh the page and try again." }, { status: 409, headers: CORS_HEADERS });
  }
  // One-time measurement is never copied to the subscriber's permissions.
  const oneTime = body.download_measurement === "download-v1";
  if (body.download_measurement !== undefined && (!oneTime || subscribes || widget.type !== "lead_magnet" ||
      body.permission_version !== "capture-analytics-v1" || body.analytics_consent !== false)) {
    return NextResponse.json({ error: "Refresh the form and check the download option." }, { status: 409, headers: CORS_HEADERS });
  }
  const permission = newCapturePermission(subscribes, body.analytics_consent, body.permission_version);

  /*
   * What this widget actually gives away.
   *
   * A giveaway is either a file from the workspace's library (`asset_id`) or a
   * URL the operator hosts themselves (`download_url`); migration 079 has a
   * CHECK making sure it is never both, so the order here settles nothing
   * contentious. The library file wins if present only because a null
   * download_url would otherwise send nothing at all.
   *
   * Everything downstream keeps taking a plain URL - the tracked link, the
   * delivery email - because an asset's
   * public URL *is* a plain URL. That is what kept this change from reaching
   * into /api/track/click or the email templates at all.
   */
  const linkedAsset = Array.isArray(widget.assets) ? widget.assets[0] : widget.assets;
  const downloadUrl: string | null = linkedAsset?.public_url ?? widget.download_url ?? null;
  const leadTitle = widget.headline?.trim() || widget.name?.trim() || null;

  const userAgent = req.headers.get("user-agent") || null;
  const referrer = req.headers.get("referer") || null;

  // Capture trusted edge context without an external IP lookup. Respect existing
  // forms that explicitly disabled collection; device coordinates remain optional.
  // Older embeds may still submit coordinates after the owner turns the prompt off.
  applyDeviceLocationSetting(widget.fields, body);
  const ipContext = widget.collect_location ? readFormIpContext(req.headers) : null;
  const { submission: submissionGeo, contact: contactGeo, locationSource } = await resolveFormLocation(
    widget.collect_location, body, async () => ipContext?.location ?? null
  );
  const finalFirstName = body.first_name?.trim().slice(0, 80) || null;
  const finalLastName = body.last_name?.trim().slice(0, 80) || null;
  // Normalized to E.164 on the way in, so the STOP webhook can match a number
  // exactly rather than by trailing wildcard. A number that cannot be resolved is
  // stored as null rather than as a guess: an unsendable number is visible and
  // skippable, a wrongly guessed one texts a stranger. See `src/lib/phone.ts`.
  const phoneCountry = widget.collect_location
    ? ipContext?.location?.country ?? null : null;
  const finalPhone = toE164(body.phone, phoneCountry);
  const finalMessage = body.message?.trim().slice(0, 2000) || null;
  // Older SMS-list embeds inferred consent from the form type. Require a
  // separate affirmative choice, a displayed phone field and a usable number.
  const phoneField = (widget.fields as { phone?: { required?: boolean } } | null)?.phone;
  const smsConsentGiven = body.sms_consent === true && body.sms_notice === "sms-checkbox-v1"
    && smsEnabled() && phoneField?.required === true && finalPhone !== null;
  if (widget.type === "sms_list" && !smsEnabled()) {
    return NextResponse.json({ error: "Text signups are currently unavailable." },
      { status: 503, headers: CORS_HEADERS });
  }
  if (!smsConsentGiven && (widget.type === "sms_list" || body.sms_consent === true)) {
    return NextResponse.json({ error: "Refresh the form and check your phone number and text preference." },
      { status: 400, headers: CORS_HEADERS });
  }

  // Use the existing submission primary key as the delivery gate. Never let
  // an anonymous client choose a raw database ID or collide across forms.
  let submissionId: string | null = null;
  if (body.attempt_id) {
    const hash = createHash("sha256").update(JSON.stringify([
        workspaceId, widget.id, body.attempt_id, email, finalFirstName, finalLastName,
        body.phone, smsConsentGiven, finalMessage, body.postal_code, body.browser_latitude,
        body.browser_longitude, body.analytics_consent, body.permission_version, subscribes,
        ...(oneTime ? ["download-v1"] : []),
      ])).digest();
    // UUIDv8 with a custom SHA-256 payload.
    hash[6] = (hash[6] & 0x0f) | 0x80;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    submissionId = [hash.subarray(0, 4), hash.subarray(4, 6), hash.subarray(6, 8),
      hash.subarray(8, 10), hash.subarray(10, 16)].map(part => part.toString("hex")).join("-");
  }
  const saveFailed = () => NextResponse.json(
    { error: "We couldn't confirm your submission. Please retry without changing your answers." },
    { status: 503, headers: CORS_HEADERS }
  );
  const findSubmission = (key: string) => supabase.from("widget_submissions")
    .select("id").eq("workspace_id", workspaceId).eq("widget_id", widget.id)
    .eq("id", key).maybeSingle();
  // A saved submission does not establish whether the provider accepted mail.
  const replay = () => NextResponse.json({
    ok: true, replayed: true,
    download_url: widget.type === "coupon" ? downloadUrl : null,
  }, { headers: CORS_HEADERS });
  if (submissionId) {
    const prior = await findSubmission(submissionId);
    if (prior.error) {
      logError(prior.error, { route: "public.forms.submit.lookup", widgetId: id });
      return saveFailed();
    }
    if (prior.data) return replay();
  }

  const { subscriberId, createdContact, suppressed, unsubscribeToken, error: subscriberError } = await resolveSubscriber({
    supabase,
    workspaceId,
    email,
    slug,
    finalFirstName,
    finalLastName,
    finalPhone,
    contactGeo,
    coordinateSource: contactGeo.latitude != null && contactGeo.longitude != null && (locationSource === "ip_estimate" || locationSource === "browser_reported") ? locationSource : null,
    smsConsentGiven,
    permission,
  });

  if (subscriberError || !subscriberId) {
    logError(subscriberError ?? new Error("Subscriber resolve failed"), {
      route: "public.forms.submit.subscriber",
      widgetId: id,
    });
    return NextResponse.json(
      { error: "Failed to register. Please try again." },
      { status: 500, headers: CORS_HEADERS }
    );
  }

  // A widget only joins someone to its list when it says it does. Delivering a
  // file someone asked for and signing them up for future mail are different
  // relationships, and the second is not implied by the first - see migration 064.
  // A suppressed person is never re-added regardless: they opted out, and a form
  // submission is not a fresh opt-in.
  if (listId && widget.subscribe_to_list && !suppressed) {
    const membership = () => supabase
      .from("subscriber_list_memberships")
      .select("id")
      .eq("subscriber_id", subscriberId)
      .eq("workspace_id", workspaceId)
      .eq("list_id", listId)
      .maybeSingle();

    const existing = await membership();
    if (existing.error) {
      logError(existing.error, { route: "public.forms.submit.membership", widgetId: id });
      return saveFailed();
    }
    if (!existing.data) {
      const { error } = await supabase.from("subscriber_list_memberships").insert({
        subscriber_id: subscriberId,
        list_id: listId,
        // NOT NULL since migration 048.
        workspace_id: workspaceId,
      });

      if (error && !(error.code === "23505" && (await membership()).data)) {
        logError(error, { route: "public.forms.submit.membership", widgetId: id });
        return saveFailed();
      }
    }
  }

  const receiptId = submissionId ?? randomUUID();
  const wantsFile = !!downloadUrl && widget.type === "lead_magnet";
  const measurement = !wantsFile || suppressed || !unsubscribeToken || !process.env.JWT_SECRET ? "off"
    : oneTime ? "download_v1" : permission.consent_analytics_tracking ? "contact_v1" : "off";
  const { error: submissionError } = await supabase.from("widget_submissions").insert({
    id: receiptId,
    email_status: !wantsFile ? "not_requested" : suppressed ? "not_sent" : "unconfirmed",
    email_status_at: new Date().toISOString(),
    email_measurement: measurement,
    widget_id: widget.id,
    subscriber_id: subscriberId,
    // NOT NULL since migration 048.
    workspace_id: workspaceId,
    email,
    message: finalMessage,
    ip_address: ipContext?.ipAddress ?? null,
    ip_context: formIpSnapshot(ipContext),
    location_source: locationSource,
    user_agent: userAgent,
    referrer: referrer,
    latitude: submissionGeo.latitude,
    longitude: submissionGeo.longitude,
    postal_code: submissionGeo.postal_code,
  });

  if (submissionError) {
    if (submissionId && submissionError.code === "23505" && (await findSubmission(submissionId)).data) {
      return replay();
    }
    logError(submissionError, { route: "public.forms.submit.record", widgetId: id });
    return saveFailed();
  }

  // Count the saved response independently of the outcome of the email request.
  try {
    const { error: eventError } = await supabase.from("widget_events").insert({
      widget_id: widget.id,
      workspace_id: workspaceId,
      event_type: "submission",
      link_source: formLinkSource(body.link_source),
      created_contact: createdContact ?? null,
      subscriber_id: subscriberId,
      occurred_at: new Date().toISOString(),
    });

    if (eventError) {
      logError(eventError, { route: "public.forms.submit.event", widgetId: id });
    }
  } catch (error) {
    logError(error, { route: "public.forms.submit.event", widgetId: id });
  }

  // Someone who has unsubscribed or bounced must not be mailed again just
  // because they hit a form, so the delivery email is skipped for them. The submission is still recorded above - it happened, and
  // hiding it would make the widget's conversion numbers wrong.
  //
  // The email is sent inline rather than handed to the subscriber_joined
  // automation. That automation was the only thing this ever did with
  // download_url, and it could not deliver: there are no automation_triggers, and
  // the processor runs on a daily cron, so "the link is on its way" meant up to
  // 24 hours even in the case where one existed.
  let leadMagnetSent = false;
  let leadMagnetReason: string | undefined;
  let outcome: "not_sent" | "unconfirmed" | "accepted" = "not_sent";
  let measured = false;

  if (!suppressed) {
    // Only lead magnets. A coupon widget stores its code in this same column and
    // shows it on screen, and a feedback widget has nothing to deliver.
    if (downloadUrl && widget.type === "lead_magnet") {
      try {
        // Transactional delivery bypasses campaign dispatch. Check sandbox here too.
        const { data: brandRow, error: workspaceError } = await supabase
          .from("clients")
          .select(`${BRANDING_COLUMNS}, sandbox_mode`)
          .eq("id", workspaceId)
          .maybeSingle();

        const { data: savedPermission, error: permissionError } = await supabase
          .from("subscribers")
          .select("consent_analytics_tracking")
          .eq("id", subscriberId)
          .eq("workspace_id", workspaceId)
          .eq("email", email)
          .eq("suppressed", false)
          .maybeSingle();

        // A suppressed, deleted or reassigned address no longer matches.
        // A failed lookup also cannot establish that it is safe to send.
        if (workspaceError || !brandRow || brandRow.sandbox_mode !== false) {
          if (workspaceError) logError(workspaceError, { route: "public.forms.submit.sandbox", widgetId: id });
          leadMagnetReason = "Email delivery unavailable.";
        } else if (permissionError || !savedPermission) {
          if (permissionError) {
            logError(permissionError, { route: "public.forms.submit.recheck", widgetId: id });
          }
          leadMagnetReason = "Email delivery unavailable.";
        } else {
          measured = measurement === "download_v1" ||
            (measurement === "contact_v1" && savedPermission.consent_analytics_tracking === true);
          outcome = "unconfirmed";
          const result = await sendLeadMagnetEmail({
            submissionId: receiptId,
            trackingAllowed: measured,
            email,
            subscriberId,
            leadUrl: downloadUrl,
            leadTitle,
            branding: resolveBranding(brandRow),
            unsubscribeToken,
            baseUrl: getApiBaseUrl(req),
            audienceName: widget.name,
            emailSubject: widget.email_subject,
            emailBody: widget.email_body,
            emailHeading: widget.email_heading,
          });
          leadMagnetSent = result.sent;
          if (result.sent) outcome = "accepted";
          if (!result.sent) {
            leadMagnetReason = result.reason;
            logError(new Error("Lead magnet email not sent"), {
              route: "public.forms.submit.lead-magnet",
              widgetId: id,
              reason: result.reason,
            });
          }
        }
      } catch {
        // Provider acceptance may be unknown. Never retry a saved attempt here.
        leadMagnetReason = "Email delivery could not be confirmed.";
        logError(new Error("Delivery outcome unknown"), {
          route: "public.forms.submit.lead-magnet", widgetId: id,
        });
      }
    }
  }

  // Record acceptance, never infer inbox delivery. Do not overwrite a concurrent
  // withdrawal or turn a missing receipt into a reason to dispatch again.
  if (wantsFile && !suppressed) {
    try {
      const { error } = await supabase.from("widget_submissions").update({
        email_status: outcome, email_status_at: new Date().toISOString(),
        ...(!measured ? { email_measurement: "off" } : {}),
      }).eq("workspace_id", workspaceId).eq("subscriber_id", subscriberId).eq("id", receiptId);
      if (error) throw error;
    } catch {
      logError(new Error("Form email outcome unavailable"), { route: "public.forms.submit.receipt", widgetId: id });
    }
  }

  // The client renders the coupon code or download link from this. It is
  // deliberately absent from the config endpoint, so it cannot be read without
  // actually submitting.
  //
  // `email_sent` is reported so the success screen can tell the truth. It used to
  // say "check your inbox" unconditionally while no email existed at all.
  return NextResponse.json(
    {
      ok: true,
      download_url: downloadUrl ?? null,
      email_sent: leadMagnetSent,
      ...(leadMagnetReason ? { email_reason: leadMagnetReason } : {}),
    },
    { status: 200, headers: CORS_HEADERS }
  );
}

/**
 * Find or create the subscriber for this submission.
 *
 * Two things this handles that the previous inline version did not.
 *
 * The insert can lose a race. Checking for an existing row and then inserting
 * is not atomic, so two submissions of the same address arriving together both
 * saw nothing and both inserted, and the loser came back as a 23505 unique
 * violation reported to the visitor as "Failed to register". A conflict now
 * means the other request won, which is a success, so it re-reads and carries on.
 *
 * An existing subscriber used to have everything except coordinates thrown
 * away. Someone already on the list who filled in the form and ticked "text me
 * about events and offers" had that consent silently dropped. Values are now
 * filled in where the record has none - never overwritten, because a blank box
 * on a widget form is not a request to erase a name already on file, and never
 * revoked, because withdrawing consent belongs in an explicit flow rather than
 * as a side effect of an unticked box.
 */
async function resolveSubscriber({
  supabase,
  workspaceId,
  email,
  slug,
  finalFirstName,
  finalLastName,
  finalPhone,
  contactGeo,
  coordinateSource,
  smsConsentGiven,
  permission,
}: {
  supabase: ReturnType<typeof getSupabaseClient>;
  workspaceId: string;
  email: string;
  slug: string;
  finalFirstName: string | null;
  finalLastName: string | null;
  finalPhone: string | null;
  contactGeo: Awaited<ReturnType<typeof resolveFormLocation>>["contact"];
  coordinateSource: "ip_estimate" | "browser_reported" | null;
  smsConsentGiven: boolean;
  permission: ReturnType<typeof newCapturePermission>;
}): Promise<{
  subscriberId: string | null;
  createdContact?: boolean;
  suppressed: boolean;
  unsubscribeToken: string | null;
  error: unknown;
}> {
  // `unsubscribe_token` is read so the lead magnet email can carry a working
  // opt-out link. CAN-SPAM wants the mechanism in the message, not just a header.
  const EXISTING_COLUMNS =
    "id, confirmed, suppressed, unsubscribe_token, first_name, last_name, phone_number, sms_consent, postal_code, latitude, longitude";

  const { data: existing } = await supabase
    .from("subscribers")
    .select(EXISTING_COLUMNS)
    .eq("email", email)
    .eq("workspace_id", workspaceId)
    .maybeSingle();

  let current = existing;

  if (!current) {
    const { data: newSub, error: createError } = await supabase
      .from("subscribers")
      .insert({
        workspace_id: workspaceId,
        email,
        first_name: finalFirstName,
        last_name: finalLastName,
        phone_number: finalPhone,
        sms_consent: smsConsentGiven,
        sms_consented_at: smsConsentGiven ? new Date().toISOString() : null,
        postal_code: contactGeo.postal_code,
        confirmed: true, // widget signups are single opt-in by default
        ...permission,
        consented_at: new Date().toISOString(),
        country: contactGeo.country,
        region: contactGeo.region,
        city: contactGeo.city,
        timezone: contactGeo.timezone ?? null,
        latitude: contactGeo.latitude,
        longitude: contactGeo.longitude,
        coordinate_source: coordinateSource,
        consent_source: `widget:${slug}`,
      })
      .select("id, unsubscribe_token")
      .single();

    if (!createError && newSub) {
      return {
        subscriberId: newSub.id,
        createdContact: true,
        suppressed: false,
        unsubscribeToken: newSub.unsubscribe_token,
        error: null,
      };
    }

    // 23505 means a concurrent submission created it first. That is the same
    // outcome this request wanted, so read the winner's row and continue.
    if (createError && createError.code !== "23505") {
      return { subscriberId: null, suppressed: false, unsubscribeToken: null, error: createError };
    }

    const { data: raced, error: reReadError } = await supabase
      .from("subscribers")
      .select(EXISTING_COLUMNS)
      .eq("email", email)
      .eq("workspace_id", workspaceId)
      .maybeSingle();

    if (reReadError || !raced) {
      return {
        subscriberId: null,
        suppressed: false,
        unsubscribeToken: null,
        error: reReadError ?? createError,
      };
    }

    current = raced;
  }

  const updates: Record<string, unknown> = {};

  if (finalFirstName && !current.first_name) updates.first_name = finalFirstName;
  if (finalLastName && !current.last_name) updates.last_name = finalLastName;
  // An email match alone does not authorize replacing a phone or reversing
  // STOP. Only fill a blank, unconsented phone, even if another writer races.
  if (finalPhone && current.phone_number == null && !current.sms_consent && !current.suppressed) {
    const { error } = await supabase.from("subscribers")
      .update({ phone_number: finalPhone })
      .eq("workspace_id", workspaceId).eq("id", current.id)
      .is("phone_number", null).eq("suppressed", false)
      .or("sms_consent.is.null,sms_consent.eq.false");
    if (error) logError(error, { route: "public.forms.submit.phone", subscriberId: current.id });
  }

  // Compare-and-set the location independently of names/consent. A concurrent
  // import or manual edit must win over approximate capture form enrichment.
  if (current.latitude == null && current.longitude == null &&
      (!current.postal_code || current.postal_code === contactGeo.postal_code)) {
    const patch: TablesUpdate<"subscribers"> = {};
    if (contactGeo.postal_code && !current.postal_code) patch.postal_code = contactGeo.postal_code;
    if (contactGeo.latitude != null && contactGeo.longitude != null && coordinateSource) {
      patch.latitude = contactGeo.latitude;
      patch.longitude = contactGeo.longitude;
      patch.coordinate_source = coordinateSource;
    }
    if (Object.keys(patch).length) {
      let query = supabase.from("subscribers").update(patch)
        .eq("workspace_id", workspaceId).eq("id", current.id)
        .is("latitude", null).is("longitude", null);
      query = current.postal_code == null ? query.is("postal_code", null) : query.eq("postal_code", current.postal_code);
      const { error } = await query;
      if (error) logError(error, { route: "public.forms.submit.location", subscriberId: current.id });
    }
  }

  if (Object.keys(updates).length > 0) {
    const { error: updateError } = await supabase
      .from("subscribers")
      .update(updates as TablesUpdate<"subscribers">)
      .eq("workspace_id", workspaceId).eq("id", current.id);

    if (updateError) {
      // The signup itself succeeded; enriching it is best effort.
      logError(updateError, { route: "public.forms.submit.enrich", subscriberId: current.id });
    }
  }

  return {
    subscriberId: current.id,
    createdContact: false,
    suppressed: current.suppressed === true,
    unsubscribeToken: current.unsubscribe_token,
    error: null,
  };
}
