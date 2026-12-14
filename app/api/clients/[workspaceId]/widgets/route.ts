import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { fetchAllRows } from "@/lib/paginate";
import {
  isWidgetSize,
  WIDGET_SIZES,
  isWidgetType,
  WIDGET_TYPES,
  requiresDownloadUrl,
} from "@/lib/widget-config";
import { audit, AUDIT_ACTIONS } from "@/lib/audit-log";

/**
 * GET /api/clients/[workspaceId]/widgets
 * Fetch all widgets for a workspace.
 *
 * Returns: { widgets: [...] }
 */
export const GET = withWorkspace(async ({ ctx, db }) => {
  try {
    // Keyset page the parent rows as well: PostgREST's response cap must not
    // silently make forms disappear. An exact aggregate per parent avoids
    // transferring every submission to Node merely to count it.
    const rows = await fetchAllRows<{ id: string; created_at: string | null }>(
      (after, size) => {
        let q = db.from("widgets").select("*").eq("workspace_id", ctx.workspaceId)
          .order("id").limit(size);
        if (after !== null) q = q.gt("id", after);
        return q;
      }, { hardCap: 1000 }
    );
    const widgets = [];
    // Bound concurrency to avoid a burst of count queries on large workspaces.
    for (let i = 0; i < rows.length; i += 8) {
      const batch = await Promise.all(rows.slice(i, i + 8).map(async (w) => {
        const { count, error } = await db.from("widget_submissions")
          .select("id", { count: "exact", head: true })
          .eq("workspace_id", ctx.workspaceId).eq("widget_id", w.id);
        if (error || count === null) throw new Error("Submission count unavailable");
        return { ...w, submission_count: count };
      }));
      widgets.push(...batch);
    }
    widgets.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id));
    return NextResponse.json({ widgets }, { status: 200 });
  } catch (error) {
    logError(error, { route: "clients.widgets.list", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Could not load complete capture form statistics. Try again." }, { status: 503 });
  }
});

/**
 * POST /api/clients/[workspaceId]/widgets
 * Create a new embeddable signup widget. Requires edit permission.
 */
export const POST = withWorkspace(
  async ({ req, ctx, db }) => {
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const {
      name, slug, list_id, headline, description, download_url, asset_id,
      button_text, success_message, placeholder, fields, styles,
      type, size, collect_location, email_subject, email_body, email_heading,
      subscribe_to_list,
    } = body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }
    if (!slug || typeof slug !== "string" || !slug.trim()) {
      return NextResponse.json({ error: "Slug is required" }, { status: 400 });
    }
    // Only the types that actually read the column. Requiring it of all six made
    // the other four impossible to create through the builder, which validates it
    // for lead magnets only - so a feedback form passed the client and came back
    // a 400 naming a field its own form does not show.
    if (type !== undefined && !isWidgetType(type)) {
      return NextResponse.json(
        { error: `Type must be one of: ${WIDGET_TYPES.join(", ")}` },
        { status: 400 }
      );
    }
    const widgetType = (type as string) || "lead_magnet";
    const downloadUrl = typeof download_url === "string" ? download_url.trim() : "";

    /*
     * A lead magnet may give away a library file instead of an external URL.
     *
     * Only a lead magnet: a coupon stores its discount code in download_url and
     * prints it on the success screen, so an asset there would mean showing the
     * subscriber a URL where a code should be. Migration 079 has a CHECK
     * refusing both at once, so this is validated here to produce a sentence
     * rather than a constraint violation.
     */
    const assetId = typeof asset_id === "string" && asset_id.trim() ? asset_id.trim() : null;
    if (assetId && widgetType !== "lead_magnet") {
      return NextResponse.json(
        { error: "Only a lead magnet can give away a file from your library." },
        { status: 400 }
      );
    }
    if (assetId && downloadUrl) {
      return NextResponse.json(
        { error: "Give away either a library file or a link, not both." },
        { status: 400 }
      );
    }

    if (requiresDownloadUrl(widgetType) && !downloadUrl && !assetId) {
      return NextResponse.json(
        {
          error: widgetType === "coupon"
            ? "A coupon code is required for this widget type."
            : "Choose a file from your library, or paste a download URL.",
        },
        { status: 400 }
      );
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      return NextResponse.json(
        { error: "Slug must contain only lowercase letters, numbers, and hyphens" },
        { status: 400 }
      );
    }
    if (size !== undefined && !isWidgetSize(size)) {
      return NextResponse.json(
        { error: `Size must be one of: ${WIDGET_SIZES.join(", ")}` },
        { status: 400 }
      );
    }

    // Slug uniqueness is per workspace, which is the correct scope for a widget.
    const { data: existing } = await db
      .from("widgets")
      .select("id")
      .eq("workspace_id", ctx.workspaceId)
      .eq("slug", slug.trim())
      .maybeSingle();

    if (existing) {
      return NextResponse.json({ error: "A widget with this slug already exists" }, { status: 409 });
    }

    const { data, error } = await db
      .from("widgets")
      .insert({
        workspace_id: ctx.workspaceId,
        name: name.trim(),
        slug: slug.trim(),
        list_id: list_id || null,
        headline: (headline as string)?.trim() || "Get the Free Download",
        description: (description as string)?.trim() || "Enter your email and we'll send you the download link.",
        // Null, not "", for a type that has nothing to exchange. The renderer
        // gates the download link and the coupon panel on this value being
        // truthy, so an empty string would be indistinguishable - but it would
        // still read as "this widget has a download that happens to be blank".
        download_url: downloadUrl || null,
        asset_id: assetId,
        button_text: (button_text as string)?.trim() || "Send Me the Link",
        success_message: (success_message as string)?.trim() || "Check your inbox! The download link is on its way.",
        placeholder: (placeholder as string)?.trim() || "you@example.com",
        fields: fields || { email: { required: true } },
        styles: styles || {
          primary_color: "#f5e642",
          bg_color: "#f5f5f0",
          text_color: "#0a0a0a",
          border_color: "#0a0a0a",
          button_text_color: "#0a0a0a",
        },
        type: widgetType,
        size: size || "medium",
        collect_location: collect_location !== false,
        // Null rather than a default: the sender falls back to its built-in copy,
        // so storing wording here would freeze today's text into every new widget.
        email_subject: (email_subject as string)?.trim() || null,
        email_body: (email_body as string)?.trim() || null,
        email_heading: (email_heading as string)?.trim() || null,
        subscribe_to_list: subscribe_to_list === true,
      })
      .select()
      .single();

    if (error) {
      logError(error, { route: "clients.widgets.create", workspaceId: ctx.workspaceId });
      return NextResponse.json({ error: "Failed to create widget" }, { status: 500 });
    }

    // A widget is a publicly reachable form that writes into the audience.
    await audit(req, ctx, AUDIT_ACTIONS.WIDGET_CREATED, { widget_id: data.id, name: data.name });

    return NextResponse.json({ widget: data }, { status: 201 });
  },
  { minRole: "editor" }
);
