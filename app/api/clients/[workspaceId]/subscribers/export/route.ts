import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { fetchAllRows } from "@/lib/paginate";
import { logAudit, extractRequestMeta, AUDIT_ACTIONS } from "@/lib/audit-log";
import type { Tables } from "@/lib/database.types";
import { quoteFilterValue } from "@/lib/postgrest";
import { parseGeoAreas, fetchSubscribersInAreas } from "@/lib/geo-areas";
import { parseCoordinateFilter, matchesCoordinateFilter, applyCoordinateFilter } from "@/lib/contact-coordinate-filter";

import { parseContactStatus, matchesContactStatus, applyContactStatus } from "@/lib/contact-status-filter";

const COLUMNS = [
  "email", "first_name", "last_name", "phone_number", "date_of_birth",
  "country", "region", "city", "timezone", "locale",
  "utm_source", "utm_medium", "utm_campaign",
  "consent_email_marketing", "consent_analytics_tracking",
  "status", "created_at",
] as const;

/**
 * Cells that Excel, LibreOffice and Sheets treat as a formula rather than text.
 *
 * A subscriber controls their own first name, so a signup as `=HYPERLINK(...)`
 * or `+cmd|'/c calc'!A0` becomes executable the moment an operator opens the
 * export. Quoting alone does not help: the spreadsheet strips the quotes and
 * evaluates what is inside. Prefixing with a single quote is the standard fix
 * and is invisible in the cell.
 */
const FORMULA_PREFIXES = ["=", "+", "-", "@", "\t", "\r"];

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  let str = String(value);

  if (FORMULA_PREFIXES.some((p) => str.startsWith(p))) {
    str = `'${str}`;
  }

  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * GET /api/clients/[workspaceId]/subscribers/export
 * Export subscribers as CSV.
 *
 * Query params:
 * - status: same seven statuses as Contacts (optional - exports all if omitted)
 * - ids: comma-separated subscriber uuids (optional - exports just those)
 * - areas: `lat,lng,radiusMiles` triples separated by `;` - several areas are a union
 * - near_lat / near_lng / radius: the original single-area form, still accepted
 * - search: matches email, first or last name
 * - joined_after / joined_before: ISO dates
 * - list_id: only members of that list
 *
 * `ids` exists so "export the rows I ticked" can mean that. The button used to live
 * among the bulk actions while exporting whatever the filter matched, so selecting
 * five contacts and pressing it produced the whole list.
 *
 * Everything after `ids` exists so "export what I am looking at" can mean that.
 * Until now this accepted `status` and nothing else, so with a 10-mile radius
 * around Encinitas applied and seven contacts on screen, Export CSV produced all
 * 10,310 rows - the filter the operator had just built was not part of the
 * request. These are the same parameter names the list route reads, deliberately:
 * the export and the table must not be able to disagree about what "the current
 * filter" means.
 */
export const GET = withWorkspace(async ({ req, ctx, db }) => {
  const params = new URL(req.url).searchParams;
  let status: ReturnType<typeof parseContactStatus>;
  try { status = parseContactStatus(params); } catch { return NextResponse.json({ error: "Invalid contact status" }, { status: 400 }); }

  /*
   * Parsed strictly and capped.
   *
   * Every id is shape-checked before it reaches PostgREST: an `.in()` built from
   * unvalidated input is how a filter-injection surface appears, and this endpoint
   * reads personal data. Anything malformed fails the request rather than being
   * dropped, because silently exporting a different set than was asked for is worse
   * than an error.
   *
   * The cap is a URL-length guard, not a policy: a selection is one page of the
   * contacts table, so it cannot legitimately approach this.
   */
  const MAX_IDS = 500;
  const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  const rawIds = params.get("ids");
  let ids: string[] | null = null;

  if (rawIds !== null) {
    ids = rawIds.split(",").map((v) => v.trim()).filter(Boolean);

    if (ids.length === 0) {
      return NextResponse.json({ error: "No contacts selected." }, { status: 400 });
    }
    if (ids.length > MAX_IDS) {
      return NextResponse.json(
        { error: `Too many contacts selected. Export at most ${MAX_IDS} at once, or export by filter instead.` },
        { status: 400 }
      );
    }
    if (!ids.every((v) => UUID.test(v))) {
      return NextResponse.json({ error: "Invalid contact id in selection." }, { status: 400 });
    }
  }

  // `id` is selected only to drive keyset pagination; it is not a CSV column.
  // Ordering by id rather than created_at because the walk needs a unique key,
  // and created_at is not unique for bulk-imported rows - 10,300 of these were
  // inserted in a handful of batches and share timestamps.
  type ExportRow = Pick<
    Tables<"subscribers">,
    | "id" | "email" | "first_name" | "last_name" | "phone_number" | "date_of_birth"
    | "country" | "region" | "city" | "timezone" | "locale"
    | "utm_source" | "utm_medium" | "utm_campaign"
    | "consent_email_marketing" | "consent_analytics_tracking"
    | "confirmed" | "suppressed" | "suppressed_reason" | "created_at"
  >;

  let source: ReturnType<typeof parseCoordinateFilter>;
  try { source = parseCoordinateFilter(params); } catch { return NextResponse.json({ error: "Invalid location source" }, { status: 400 }); }
  let areas: ReturnType<typeof parseGeoAreas>;
  try {
    areas = parseGeoAreas(params);
  } catch {
    return NextResponse.json({ error: "Invalid geographic selection. Check all coordinates and radii." }, { status: 400 });
  }
  const search = params.get("search");

  /*
   * Membership in one list, as a filter like any other.
   *
   * Opening a list showed who was in it and offered no way to take it with you,
   * so getting a list out meant rebuilding it as a Contacts filter and hoping
   * the two agreed. Shape-checked for the same reason `ids` is: this endpoint
   * reads personal data, and an unvalidated value reaching a PostgREST filter is
   * how an injection surface appears.
   */
  const listId = params.get("list_id");
  if (listId !== null && !UUID.test(listId)) {
    return NextResponse.json({ error: "Invalid list id." }, { status: 400 });
  }
  const joinedAfter = params.get("joined_after");
  const joinedBefore = params.get("joined_before");

  let subscribers: ExportRow[];
  try {
    if (listId && areas.length === 0) {
      /*
       * A list export walks its memberships, not the whole workspace.
       *
       * The alternative - page every subscriber and keep the ones that are
       * members - reads 10,000 rows to export 50. Driving from
       * subscriber_list_memberships reads only what is being exported, and
       * `!inner` on the embedded subscriber means a membership whose contact has
       * since been deleted drops out rather than arriving as a null row.
       *
       * The cursor is the membership id, which is unique;
       * `UNIQUE (list_id, subscriber_id)` means a contact cannot appear twice.
       */
      const rows = await fetchAllRows<{ id: string; subscriber: ExportRow | null }>(
        (afterId, pageSize) => {
          let q = db
            .from("subscriber_list_memberships")
            .select(
              "id, subscriber:subscribers!inner(id, email, first_name, last_name, phone_number, date_of_birth, country, region, city, timezone, locale, utm_source, utm_medium, utm_campaign, consent_email_marketing, consent_analytics_tracking, confirmed, suppressed, suppressed_reason, created_at)"
            )
            .eq("list_id", listId)
            .eq("workspace_id", ctx.workspaceId)
            .order("id", { ascending: true })
            .limit(pageSize);

          q = applyCoordinateFilter(q, source, "subscriber");
          if (ids) q = q.in("subscriber_id", ids);
          q = applyContactStatus(q, status, "subscriber");
          if (joinedAfter) q = q.gte("subscribers.created_at", joinedAfter);
          if (joinedBefore) q = q.lte("subscribers.created_at", `${joinedBefore}T23:59:59`);
          if (afterId) q = q.gt("id", afterId);

          return q as unknown as PromiseLike<{
            data: { id: string; subscriber: ExportRow | null }[] | null;
            error: { message: string } | null;
          }>;
        }
      );

      const needle = search?.toLowerCase().trim();
      subscribers = rows
        .map((r) => r.subscriber)
        .filter((s): s is ExportRow => s !== null)
        // Applied here rather than as an embedded `or`, because the search is a
        // three-column match and this path already holds its rows.
        .filter((s) => {
          if (!needle) return true;
          const hay = `${s.email ?? ""} ${s.first_name ?? ""} ${s.last_name ?? ""}`.toLowerCase();
          return hay.includes(needle);
        });
    } else if (areas.length > 0) {
      /*
       * The radius lives in a Postgres function, so it cannot be expressed as a
       * PostgREST filter and composed with the rest. nearby_subscribers returns
       * SETOF subscribers - every column this export needs - so the geo predicate
       * runs in the database and the remaining filters are applied to its result.
       *
       * Several areas are a union, resolved by the same helper the list route
       * uses. Both must agree: an export that disagrees with the table it was
       * taken from is worse than no export.
       */
      const rows = await fetchSubscribersInAreas(ctx.workspaceId, areas);

      /*
       * Membership is resolved to a set here rather than as a join, because this
       * branch has already materialised its rows in JS - the radius lives in a
       * Postgres function that cannot be composed with a PostgREST filter. The
       * non-geo branch below uses an inner join instead, which is the same
       * predicate expressed where that branch can push it into the database.
       */
      let memberIds: Set<string> | null = null;
      if (listId) {
        const memberships = await fetchAllRows<{ id: string; subscriber_id: string }>(
          (afterId, pageSize) => {
            let q = db
              .from("subscriber_list_memberships")
              .select("id, subscriber_id")
              .eq("list_id", listId)
              .eq("workspace_id", ctx.workspaceId)
              .order("id", { ascending: true })
              .limit(pageSize);
            if (afterId) q = q.gt("id", afterId);
            return q;
          }
        );
        memberIds = new Set(memberships.map((m) => m.subscriber_id));
      }

      const needle = search?.toLowerCase().trim();
      subscribers = rows.filter((s) => {
        if (!matchesCoordinateFilter(s, source)) return false;
        if (memberIds && !memberIds.has(s.id)) return false;
        if (ids && !ids.includes(s.id)) return false;
        if (!matchesContactStatus(s, status)) return false;
        if (joinedAfter && s.created_at < joinedAfter) return false;
        if (joinedBefore && s.created_at > `${joinedBefore}T23:59:59`) return false;
        if (needle) {
          const hay = `${s.email ?? ""} ${s.first_name ?? ""} ${s.last_name ?? ""}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      }) as ExportRow[];
    } else {
      subscribers = await fetchAllRows((afterId, pageSize) => {
        let q = db
          .from("subscribers")
          .select(
            "id, email, first_name, last_name, phone_number, date_of_birth, country, region, city, timezone, locale, utm_source, utm_medium, utm_campaign, consent_email_marketing, consent_analytics_tracking, confirmed, suppressed, suppressed_reason, created_at"
          )
          .eq("workspace_id", ctx.workspaceId)
          .order("id", { ascending: true })
          .limit(pageSize);

        q = applyCoordinateFilter(q, source);
        if (ids) q = q.in("id", ids);
        q = applyContactStatus(q, status);
        if (joinedAfter) q = q.gte("created_at", joinedAfter);
        if (joinedBefore) q = q.lte("created_at", `${joinedBefore}T23:59:59`);
        if (search) {
          const needle = quoteFilterValue(search);
          q = q.or(`email.ilike."%${needle}%",first_name.ilike."%${needle}%",last_name.ilike."%${needle}%"`);
        }
        if (afterId) q = q.gt("id", afterId);

        return q;
      });
    }
  } catch (err) {
    logError(err, { route: "clients.subscribers.export", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Failed to export subscribers" }, { status: 500 });
  }

  const rows = (subscribers ?? []).map((s) => {
    const statusLabel = s.suppressed ? "suppressed" : s.confirmed ? "confirmed" : "pending";
    return [
      csvEscape(s.email),
      csvEscape(s.first_name),
      csvEscape(s.last_name),
      csvEscape(s.phone_number),
      csvEscape(s.date_of_birth),
      csvEscape(s.country),
      csvEscape(s.region),
      csvEscape(s.city),
      csvEscape(s.timezone),
      csvEscape(s.locale),
      csvEscape(s.utm_source),
      csvEscape(s.utm_medium),
      csvEscape(s.utm_campaign),
      s.consent_email_marketing ? "true" : "false",
      s.consent_analytics_tracking ? "true" : "false",
      statusLabel,
      s.created_at ? new Date(s.created_at).toISOString() : "",
    ].join(",");
  });

  const csv = `${COLUMNS.join(",")}\n${rows.length ? `${rows.join("\n")}\n` : ""}`;

  // Bulk extraction of every contact's name, phone, date of birth and location
  // is exactly the operation an account owner should be able to see after the
  // fact. Awaited rather than fired and forgotten: an export that cannot be
  // recorded should not quietly succeed.
  const { ip, ua } = extractRequestMeta(req);
  await logAudit({
    workspace_id: ctx.workspaceId,
    user_id: ctx.userId,
    action: AUDIT_ACTIONS.SUBSCRIBER_EXPORTED,
    details: { count: rows.length, status: status ?? "all", format: "csv" },
    ip_address: ip,
    user_agent: ua,
  });

  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv",
      "X-Velo-Coordinate-Source": source,
      "Access-Control-Expose-Headers": "X-Velo-Coordinate-Source",
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename=subscribers-${ctx.workspaceId}.csv`,
    },
  });
},
// Matches the workspace JSON export, which already required this. Downloading
// the entire audience with names, phone numbers, dates of birth and location is
// not a read operation in any meaningful sense, and a `viewer` could do it.
{ minRole: "editor" });
