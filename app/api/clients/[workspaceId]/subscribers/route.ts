import { NextResponse } from "next/server";
import { z } from "zod";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { logAudit, extractRequestMeta, AUDIT_ACTIONS } from "@/lib/audit-log";
import { quoteFilterValue } from "@/lib/postgrest";
import { parseGeoAreas, fetchSubscribersInAreas, countEmailRecipientsInAreas } from "@/lib/geo-areas";
import { parseCoordinateFilter, matchesCoordinateFilter, applyCoordinateFilter } from "@/lib/contact-coordinate-filter";
import { parseContactStatus, matchesContactStatus, applyContactStatus } from "@/lib/contact-status-filter";
import { toE164 } from "@/lib/phone";

/** Subscriber ids are uuid primary keys (migration 001). */
const bulkDeleteSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});


/**
 * GET /api/clients/[workspaceId]/subscribers
 * Fetch subscribers for a workspace.
 *
 * Query params:
 * - limit: number (default 100)
 * - offset: number (default 0)
 * - status: "confirmed" | "pending" | "unsubscribed" | "suppressed" | "active" | "at_risk" | "cold"
 * - near_lat / near_lng / radius: radius query (miles, default 10)
 * - joined_after / joined_before, search
 *
 * Returns: { subscribers: [...], total: number, limit: number, offset: number }
 */
export const GET = withWorkspace(async ({ req, ctx, db }) => {
  const url = new URL(req.url);
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "100"), 1000);
  const offset = parseInt(url.searchParams.get("offset") || "0");
  let status: ReturnType<typeof parseContactStatus>;
  try { status = parseContactStatus(url.searchParams); } catch { return NextResponse.json({ error: "Invalid contact status" }, { status: 400 }); }
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: "Invalid pagination" }, { status: 400 });

  /*
   * Areas are a union. The picker allows several and draws a circle for each,
   * while this read near_lat/near_lng only - the first area - and dropped the
   * rest. Selecting Oceanside at 10mi (which contains nobody) alongside
   * Encinitas at 100mi (which contains eight) therefore answered 0, and the page
   * rendered "your audience starts here" over a workspace of 10,310 contacts.
   *
   * Miles convert to kilometres in parseGeoAreas, at the one boundary where the
   * unit changes: campaigns.geo_filter and enqueue_campaign_recipients are both
   * km, so filtering a list and sending to the same shape must agree.
   */
  let source: ReturnType<typeof parseCoordinateFilter>;
  try { source = parseCoordinateFilter(url.searchParams); } catch { return NextResponse.json({ error: "Invalid location source" }, { status: 400 }); }
  let areas: ReturnType<typeof parseGeoAreas>;
  try {
    areas = parseGeoAreas(url.searchParams);
  } catch {
    return NextResponse.json({ error: "Invalid geographic selection. Check all coordinates and radii." }, { status: 400 });
  }

  if (areas.length > 0) {
    let rows;
    try {
      rows = await fetchSubscribersInAreas(ctx.workspaceId, areas);
    } catch (err) {
      logError(err, { route: "clients.subscribers.nearby", workspaceId: ctx.workspaceId, areas: areas.length });
      return NextResponse.json({ error: "Failed to fetch nearby subscribers" }, { status: 500 });
    }

    // The remaining predicates are applied here because the radius lives in a
    // Postgres function and cannot be composed with PostgREST filters.
    const search = url.searchParams.get("search")?.toLowerCase().trim();
    const joinedAfter = url.searchParams.get("joined_after");
    const joinedBefore = url.searchParams.get("joined_before");

    const filtered = rows.filter((s) => {
      if (!matchesCoordinateFilter(s, source)) return false;
      if (!matchesContactStatus(s, status)) return false;
      if (joinedAfter && s.created_at < joinedAfter) return false;
      if (joinedBefore && s.created_at > `${joinedBefore}T23:59:59`) return false;
      if (search) {
        const hay = `${s.email ?? ""} ${s.first_name ?? ""} ${s.last_name ?? ""}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    // Only the applied map receipt needs this. Do not repeat the audience query
    // for every batch when someone saves or exports a list.
    const includeReach = url.searchParams.get("include_email_reach") === "1";
    let email_eligible: number | null = null;
    let email_exclusions: Record<string, number> | null = null;
    if (includeReach) {
      try {
        const ids = new Set(filtered.map(row => row.id));
        const excluded = new Set(ids);
        const reachable = await countEmailRecipientsInAreas(ctx.workspaceId, areas, ids, id => excluded.delete(id));
        if (Number.isSafeInteger(reachable) && reachable >= 0 && reachable <= filtered.length) {
          email_eligible = reachable;
          // Only classify IDs absent from the canonical audience. Use one reason per
          // contact across the full filtered union, before slicing the visible page.
          if (ids.size === filtered.length && excluded.size === filtered.length - reachable) {
            const counts = { suppressed: 0, no_permission: 0, unconfirmed: 0, other: 0 };
            for (const row of filtered) {
              if (!excluded.has(row.id)) continue;
              if (row.suppressed === true) counts.suppressed++;
              else if (row.consent_email_marketing !== true) counts.no_permission++;
              else if (row.confirmed !== true) counts.unconfirmed++;
              else counts.other++;
            }
            email_exclusions = counts;
          }
        }
      } catch (err) {
        logError(err, { route: "clients.subscribers.selection-reach", workspaceId: ctx.workspaceId });
      }
    }
    return NextResponse.json(
      { subscribers: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset,
        coordinate_source: source, ...(includeReach ? { email_eligible, email_exclusions } : {}) },
      { status: 200, headers: { "Cache-Control": "private, no-store" } }
    );
  }

  let query = db
    .from("subscribers")
    .select("*", { count: "exact" })
    .eq("workspace_id", ctx.workspaceId);

  query = applyCoordinateFilter(query, source);
  query = applyContactStatus(query, status);

  const joinedAfter = url.searchParams.get("joined_after");
  const joinedBefore = url.searchParams.get("joined_before");
  if (joinedAfter) query = query.gte("created_at", joinedAfter);
  if (joinedBefore) query = query.lte("created_at", `${joinedBefore}T23:59:59`);

  const search = url.searchParams.get("search");
  if (search) {
    const q = quoteFilterValue(search);
    query = query.or(
      `email.ilike."%${q}%",first_name.ilike."%${q}%",last_name.ilike."%${q}%"`
    );
  }

  const { data, error, count } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) {
    logError(error, { route: "clients.subscribers.list", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Failed to fetch subscribers" }, { status: 500 });
  }

  if (!Array.isArray(data) || count === null || !Number.isSafeInteger(count) || count < 0 ||
      data.length !== Math.min(limit, Math.max(0, count - offset))) {
    return NextResponse.json({ error: "Exact contact count unavailable" }, { status: 503 });
  }
  return NextResponse.json(
    { subscribers: data, total: count, limit, offset, coordinate_source: source },
    { status: 200 }
  );
});

/**
 * POST /api/clients/[workspaceId]/subscribers
 * Add a subscriber to the workspace.
 */
export const POST = withWorkspace(async ({ req, ctx, db }) => {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  const {
    email, first_name, last_name, phone_number, date_of_birth,
    country, region, city, latitude, longitude,
  } = body;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: "Invalid email" }, { status: 400 });
  }

  // Rejected rather than silently dropped. An operator who typed a number and got
  // back a contact with no number would have no way to tell that from a contact
  // saved correctly, and would find out when the SMS never arrived.
  const normalizedPhone = phone_number ? toE164(phone_number, country) : null;
  if (phone_number && !normalizedPhone) {
    return NextResponse.json(
      {
        error:
          "Could not read that phone number. Use international format (+15125550199), " +
          "or set the contact's country so a local number can be resolved.",
      },
      { status: 400 }
    );
  }

  const { data, error } = await db
    .from("subscribers")
    .insert({
      workspace_id: ctx.workspaceId,
      email: email.toLowerCase().trim(),
      first_name: first_name || null,
      last_name: last_name || null,
      phone_number: normalizedPhone,
      date_of_birth: date_of_birth || null,
      country: country || null,
      region: region || null,
      city: city || null,
      latitude: latitude || null,
      longitude: longitude || null,
      confirmed: false,
    })
    .select("*")
    .single();

  if (error) {
    // (workspace_id, email) is unique since migration 024.
    if (error.code === "23505") {
      return NextResponse.json({ error: "Subscriber already exists" }, { status: 409 });
    }
    logError(error, { route: "clients.subscribers.create", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Failed to create subscriber" }, { status: 500 });
  }

  return NextResponse.json(data, { status: 201 });
});

/**
 * DELETE /api/clients/[workspaceId]/subscribers
 * Bulk-delete subscribers by ID. Requires edit permission.
 *
 * Body: { ids: string[] }
 */
export const DELETE = withWorkspace(
  async ({ req, ctx, db }) => {
    const parsed = bulkDeleteSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        { error: "ids must be an array of 1-500 subscriber UUIDs" },
        { status: 400 }
      );
    }

    // `.in()` parameterizes the id list. The original implementation
    // interpolated raw body values into a PostgREST `or=(id.eq....)` filter with
    // no encoding, on a request authenticated by the service-role key.
    const { data, error } = await db
      .from("subscribers")
      .delete()
      .eq("consent_email_marketing", true)
      .in("id", parsed.data.ids)
      .eq("workspace_id", ctx.workspaceId)
      .eq("suppressed", false)
      .select("id");

    if (error) {
      logError(error, { route: "clients.subscribers.bulkDelete", workspaceId: ctx.workspaceId });
      return NextResponse.json({ error: "Failed to delete subscribers" }, { status: 500 });
    }

    // Destructive and irreversible, so it is recorded with the ids rather than
    // just a count: after the fact a count cannot tell an owner which contacts
    // went, and the rows are gone.
    const { ip, ua } = extractRequestMeta(req);
    await logAudit({
      workspace_id: ctx.workspaceId,
      user_id: ctx.userId,
      action: AUDIT_ACTIONS.SUBSCRIBER_DELETED,
      details: { deleted: data?.length ?? 0, requested: parsed.data.ids.length, ids: data?.map((r) => r.id) ?? [] },
      ip_address: ip,
      user_agent: ua,
    });

    // Report rows actually deleted. Returning ids.length counted ids belonging
    // to other workspaces, which the workspace filter silently drops.
    return NextResponse.json({ ok: true, deleted: data?.length ?? 0, deletedIds: data?.map((r) => r.id) ?? [] });
  },
  { minRole: "editor" }
);
