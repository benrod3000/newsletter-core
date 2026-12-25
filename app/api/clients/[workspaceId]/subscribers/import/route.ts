import { legacyImportMatches } from "@/lib/import-existing-emails";
import { parseCsv } from "@/lib/parse-csv";
import { NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { withWorkspace } from "@/lib/with-workspace";
import type { TablesInsert } from "@/lib/database.types";
import { logAudit, extractRequestMeta, AUDIT_ACTIONS } from "@/lib/audit-log";

/**
 * Rows accepted in a single request.
 *
 * This is a payload-size limit, not a throughput one. The CSV arrives as a JSON
 * string, and Vercel rejects bodies over roughly 4.5 MB at the edge with
 * FUNCTION_PAYLOAD_TOO_LARGE - measured, 4 MB passes and 4.5 MB does not - so
 * the request never reaches this function. A 50,000-contact file is around that
 * size, which is why the answer to "1,000 is too low" is not simply a bigger
 * number here: raising it alone would swap a clear error for an opaque 413.
 *
 * 5,000 rows is roughly 0.5-1 MB of CSV, comfortably clear of the ceiling, and
 * the dashboard splits anything larger into consecutive requests of this size.
 */
const MAX_ROWS_PER_REQUEST = 5000;

/**
 * Rows per upsert statement. 5,000 rows is 10 round trips at this size rather
 * than 50, and Postgres handles a 500-row ON CONFLICT comfortably.
 */
const BATCH = 500;

/**
 * The default function timeout is not enough for a full-size chunk, so ask for
 * headroom explicitly.
 *
 * (This comment used to claim rows were "geocoded into place" during import.
 * Nothing in this route has ever geocoded anything - see the geo note in the
 * field map below for why it does not.)
 */
export const maxDuration = 60;

/**
 * POST /api/clients/[workspaceId]/subscribers/import
 * Import subscribers from CSV. JWT authenticated, requires edit permission.
 *
 * Body: { csv: string, confirmed?: boolean }
 *
 * Parses CSV with header row and inserts only new email addresses. Existing
 * subscriber records are never overwritten, preserving withdrawal of consent.
 */
const CONSENT_ATTESTATION =
  "Imported by a workspace member who confirmed these contacts gave permission to be emailed.";

export const POST = withWorkspace<{ workspaceId: string }>(
  async ({ req, ctx, params }) => {
    const { workspaceId } = params;

  const body = await req.json();
  const { csv, confirmed = false, consent_confirmed = false } = body;

  // Recorded verbatim on every row the import creates, so the basis for mailing
  // these people is answerable months later without reconstructing it.
  const consentConfirmed = consent_confirmed === true;

  if (!csv || typeof csv !== "string") {
    return NextResponse.json({ error: "CSV string required" }, { status: 400 });
  }

  let lines: string[][];
  try { lines = parseCsv(csv); } catch {
    return NextResponse.json({ error: "Malformed CSV quoting" }, { status: 422 });
  }
  if (lines.length < 2) {
    return NextResponse.json({ error: "CSV must have a header row and at least one data row" }, { status: 400 });
  }

  const headers = lines[0].map(normalizeHeader);
  if (headers.filter((header) => header === "email").length !== 1) {
    return NextResponse.json({ error: "CSV must have exactly one email column" }, { status: 422 });
  }
  const rows = lines.slice(1);

  if (rows.length > MAX_ROWS_PER_REQUEST) {
    return NextResponse.json(
      {
        error:
          `Maximum ${MAX_ROWS_PER_REQUEST.toLocaleString()} rows per request. ` +
          `Larger files are uploaded in chunks by the dashboard.`,
      },
      { status: 400 }
    );
  }

  const supabase = getSupabaseClient();
  const skipped: string[] = [];

  const mappableFields: [string, string][] = [
    ["first_name", "first_name"],
    ["last_name", "last_name"],
    ["phone_number", "phone_number"],
    ["date_of_birth", "date_of_birth"],
    ["country", "country"],
    ["region", "region"],
    ["city", "city"],
    ["timezone", "timezone"],
    ["locale", "locale"],
    ["utm_source", "utm_source"],
    ["utm_medium", "utm_medium"],
    ["utm_campaign", "utm_campaign"],
    // Geo. Accepted from the file rather than looked up, because looking up is
    // not possible here at any useful scale: ip-api allows 45 requests a minute,
    // this endpoint accepts 5,000 rows, and the function budget is 60 seconds -
    // a full chunk would need roughly two hours. Most platforms people migrate
    // from export coordinates or a postcode, so taking them from the CSV is both
    // cheaper and more accurate than inferring them.
    //
    // Rows without coordinates simply do not appear in radius searches. Signups
    // through the hosted form still geocode by IP, so new organic subscribers
    // get coordinates without any of this.
    ["postal_code", "postal_code"],
    ["latitude", "latitude"],
    ["longitude", "longitude"],
  ];

  // The dashboard repeats the header for every chunk. Reject unfamiliar
  // columns even when this chunk looks clean: a later chunk could contain
  // a conflicting opt-out for an address already inserted by this one.
  if (consentConfirmed) {
    const supported = new Set(["email", ...mappableFields.map(([, header]) => header)]);
    if (headers.some((header) => !supported.has(header))) {
      return NextResponse.json(
        { error: "This file has extra columns that may include opt-outs. Uncheck email permission to import without consent, or use the sample format with opted-in contacts only." },
        { status: 422 }
      );
    }
  }

  /** A finite coordinate in range, or null. Text columns tolerate junk; these do not. */
  function parseCoordinate(value: string, max: number): number | null {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) && Math.abs(n) <= max ? n : null;
  }

  // Keyed by email so a CSV containing the same address twice collapses to one
  // row. Without this, a single upsert statement hitting the same conflict
  // target twice fails the whole batch with 21000 "ON CONFLICT DO UPDATE
  // command cannot affect row a second time", which real exports trigger often.
  const byEmail = new Map<string, Record<string, unknown>>();
  let duplicates = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const record: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (row[idx]) record[h] = row[idx];
    });

    // Lowercased because the uniqueness key is (workspace_id, email); mixed
    // case in the source file would otherwise create two rows for one person.
    const email = record.email?.toLowerCase().trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      skipped.push(`Row ${i + 2}: invalid or missing email`);
      continue;
    }

    const subscriber: Record<string, unknown> = {
      workspace_id: workspaceId,
      email,
      confirmed,
      // Consent is recorded from the operator's attestation, not defaulted.
      //
      // It used to be left unset, so every imported row landed with the column's
      // `false` default - which read as "declined" once sending began to enforce
      // consent (migration 065), even though nobody had been asked. 10,300 rows
      // arrived that way and needed a backfill.
      //
      // The operator is the controller here: they are the one who knows how the
      // list was obtained, so they assert it and the assertion is stored alongside
      // the contact rather than inferred later. Unticked means the contacts are
      // stored but not mailable, which is the safe direction.
      consent_email_marketing: consentConfirmed,
      ...(consentConfirmed
        ? {
            consented_at: new Date().toISOString(),
            consent_source: `import:${ctx.userId ?? ctx.email ?? "unknown"}`,
            consent_text: CONSENT_ATTESTATION,
          }
        : {}),
    };

    for (const [key, header] of mappableFields) {
      if (!record[header]) continue;

      // date_of_birth is the only non-text column here, so it is the only value
      // Postgres can reject. That matters now the upsert is batched and fails
      // loudly: one "N/A" or "01/15/1990" in a spreadsheet would abort every row
      // in its batch with a 500, after earlier batches had already committed. Drop the unparseable value, keep the subscriber, say so.
      if (key === "date_of_birth" && !isIsoDate(record[header])) {
        skipped.push(`Row ${i + 2}: ignored date_of_birth "${record[header]}" (expected YYYY-MM-DD)`);
        continue;
      }

      // latitude/longitude are double precision, so unlike the text columns they
      // can abort the whole batch. Same treatment as date_of_birth: drop the bad
      // value, keep the subscriber, say what happened.
      if (key === "latitude" || key === "longitude") {
        const parsed = parseCoordinate(record[header], key === "latitude" ? 90 : 180);
        if (parsed === null) {
          skipped.push(`Row ${i + 2}: ignored ${key} "${record[header]}" (expected a number)`);
          continue;
        }
        subscriber[key] = parsed;
        continue;
      }

      subscriber[key] = record[header];
    }

    if (byEmail.has(email)) duplicates++;
    byEmail.set(email, subscriber);
  }

  const toUpsert = [...byEmail.values()];

  if (toUpsert.length === 0) {
    return NextResponse.json(
      {
        error: "No valid rows found.",
        skipped: skipped.length,
        skippedDetails: skipped.slice(0, 20),
      },
      { status: 422 }
    );
  }

  // Imports are insert-only for an existing workspace/email pair. Updating a
  // matching row could silently restore consent, confirmation, or mailable
  // status after an unsubscribe. Profile edits require a separate explicit flow.
  // Batched rather than one round trip per row. The previous version awaited a
  // separate Supabase call for every line, so a full file meant one sequential
  // request per contact - slow enough to risk the function timeout by itself.
  const legacy = await legacyImportMatches(workspaceId, new Set(toUpsert.map(row => String(row.email))));
  if (!legacy) {
    return NextResponse.json({ error: "Could not check existing contacts. Retry this import." }, { status: 503 });
  }
  const pending = toUpsert.filter(row => !legacy.has(String(row.email)));
  let processed = 0;
  let attempted = toUpsert.length - pending.length;

  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const { data, error } = await supabase
      .from("subscribers")
      // Rows are built field by field from the CSV header allowlist, which is
      // what keeps the keys valid; that mapping is what loses the static type.
      .upsert(batch as TablesInsert<"subscribers">[], { onConflict: "workspace_id,email", ignoreDuplicates: true })
      .select("id");

    // Fail loudly. This previously collected per-row errors into `skipped` and
    // still returned 200, so a total failure was indistinguishable from a
    // successful import that happened to process nothing.
    if (error) {
      return NextResponse.json(
        { error: `Import failed: ${error.message}`, processed, existing: attempted - processed },
        { status: 500 }
      );
    }

    processed += data?.length ?? 0;
    attempted += batch.length;
  }

  // Bulk-adding contacts is one of the few actions that changes who this
  // workspace can mail, so it belongs in the audit trail next to exports.
  const { ip, ua } = extractRequestMeta(req);
  await logAudit({
    workspace_id: workspaceId,
    user_id: ctx.userId,
    action: AUDIT_ACTIONS.SUBSCRIBER_IMPORTED,
    details: { processed, existing: toUpsert.length - processed, duplicates, skipped: skipped.length },
    ip_address: ip,
    user_agent: ua,
  });

  return NextResponse.json({
    processed,
    existing: toUpsert.length - processed,
    duplicates,
    skipped: skipped.length,
    skippedDetails: skipped.slice(0, 20),
  });
},
  { minRole: "editor" }
);

/**
 * Strict YYYY-MM-DD. Deliberately not `new Date(v)`, which accepts almost
 * anything and would happily turn "1/2/3" into a date Postgres then stores as
 * something nobody typed.
 */
function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}
