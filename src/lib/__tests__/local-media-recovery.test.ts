import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { NextRequest } from "next/server";
import { expect, test, vi } from "vitest";
import { GET, POST } from "../../../app/api/clients/[workspaceId]/assets/route";
import { buildStoragePath } from "../assets";
import { getWorkspaceScopedClient } from "../db-token";
import { createClientJWT } from "../jwt";
import { getSupabaseClient } from "../supabase";

const phase = process.env.RC_MEDIA_PHASE;
const fixture = ["1", "2"].map(n => ({
  org: "c1000000-0000-4000-8000-00000000000" + n,
  workspace: "c2000000-0000-4000-8000-00000000000" + n,
  user: "c3000000-0000-4000-8000-00000000000" + n,
  widget: "c4000000-0000-4000-8000-00000000000" + n,
  owner: "owner" + n + "@example.invalid",
  content: Buffer.from("Fictional tour poster " + n + "\n"),
}));
const filename = "tour.txt";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Entry = { workspace: string; path: string; asset: string; digest: string; bytes: number };
type Asset = { id: string; workspace_id: string; storage_path: string; bytes: number; public_url: string };

function verify(entry: Entry, row: Asset, bytes: Buffer) {
  if (row.workspace_id !== entry.workspace || row.id !== entry.asset ||
      row.storage_path !== entry.path || !entry.path.startsWith(entry.workspace + "/")) {
    throw new Error("Wrong workspace or object");
  }
  if (row.bytes !== entry.bytes || bytes.length !== entry.bytes || digest(bytes) !== entry.digest) {
    throw new Error("Wrong content");
  }
}

test.runIf(Boolean(phase))("rehearse media recovery on a disposable local stack", async () => {
  const project = process.env.RC_MEDIA_PROJECT!;
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(["source", "target"]).toContain(phase);
  expect(basename(project)).toBe("velocemedia" + phase);
  expect(dirname(project).startsWith(process.env.RUNNER_TEMP + "/veloce-media.")).toBe(true);
  const copy = join(dirname(project), "copy");
  const config = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], {
    cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }));
  expect(config.API_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  vi.stubEnv("SUPABASE_URL", config.API_URL);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", config.SERVICE_ROLE_KEY);
  vi.stubEnv("SUPABASE_ANON_KEY", config.ANON_KEY);
  vi.stubEnv("SUPABASE_JWT_SECRET", config.JWT_SECRET);
  vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());

  const db = getSupabaseClient();
  const storage = db.storage.from("assets");
  const bucket = await db.storage.getBucket("assets");
  expect(bucket.data).toMatchObject({ public: true, file_size_limit: 10485760 });
  expect(bucket.data?.allowed_mime_types).toContain("text/plain");
  expect((await db.rpc("security_invariants").throwOnError()).data).toEqual([]);

  const workspaces = fixture.map(f => f.workspace);
  const rows = async () => (await db.from("assets")
    .select("id,workspace_id,storage_path,bytes,public_url")
    .in("workspace_id", workspaces).order("workspace_id").throwOnError()).data;
  expect(await rows()).toHaveLength(0);

  // Only fixture rows cross projects. Both schemas, grants and policies come from migrations.
  const tables = ["organizations", "clients", "workspace_users", "assets", "widgets"];
  function transfer() {
    for (const table of tables) {
      const ids = table === "organizations" ? fixture.map(f => f.org) : workspaces;
      const key = ["organizations", "clients"].includes(table) ? "id" : "workspace_id";
      const select = "SELECT * FROM public." + table + " WHERE " + key + " IN ('" + ids.join("','") + "')";
      const sql = phase === "source" ? "COPY (" + select + ") TO STDOUT" : "COPY public." + table + " FROM STDIN";
      const path = join(copy, table + ".bin");
      const output = execFileSync("docker", ["exec", "-i", "supabase_db_" + basename(project),
        "psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-c", sql + " WITH (FORMAT binary)"],
        { input: phase === "target" ? readFileSync(path) : undefined });
      if (phase === "source") writeFileSync(path, output);
    }
  }

  function request(f: typeof fixture[number], workspaceId: string, path?: string) {
    const token = createClientJWT(f.workspace, f.user, f.owner, "owner");
    const req = new NextRequest("http://localhost/api/clients/" + workspaceId + "/assets", {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      method: path ? "POST" : "GET",
      body: path ? JSON.stringify({ storage_path: path, filename }) : undefined,
    });
    return (path ? POST : GET)(req, { params: Promise.resolve({ workspaceId }) });
  }
  async function upload(path: string, content: Buffer) {
    const { error } = await storage.upload(path, content, { contentType: "text/plain", upsert: false });
    if (error) throw new Error("Could not upload fixture object: " + error.message);
  }

  const manifest = join(copy, "inventory.json");
  if (phase === "source") {
    for (const f of fixture) {
      await db.from("organizations").insert({ id: f.org, name: "Local test" }).throwOnError();
      await db.from("clients").insert({ id: f.workspace, org_id: f.org, name: "Tour",
        slug: f.workspace, sandbox_mode: true }).throwOnError();
      await db.from("workspace_users").insert({ id: f.user, workspace_id: f.workspace, email: f.owner,
        password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
      const path = buildStoragePath(f.workspace, "txt", randomUUID());
      await upload(path, f.content);
      const response = await request(f, f.workspace, path);
      expect(response.status).toBe(201);
      const { data: { asset } } = await response.json();
      await db.from("widgets").insert({ id: f.widget, workspace_id: f.workspace, name: "Poster",
        slug: f.widget, type: "lead_magnet", asset_id: asset.id, is_active: false }).throwOnError();
    }
    transfer();
    const inventory: Entry[] = [];
    for (const row of await rows()) {
      const { data, error } = await storage.download(row.storage_path);
      if (error) throw error;
      const bytes = Buffer.from(await data.arrayBuffer());
      expect(bytes).toEqual(fixture[inventory.length].content);
      writeFileSync(join(copy, inventory.length + ".object"), bytes);
      inventory.push({ workspace: row.workspace_id, asset: row.id, path: row.storage_path,
        digest: digest(bytes), bytes: bytes.length });
    }
    expect(inventory).toHaveLength(2);
    writeFileSync(manifest, JSON.stringify(inventory));
    console.log("Saved five scoped tables and two separately downloaded objects.");
    return;
  }

  const inventory: Entry[] = JSON.parse(readFileSync(manifest, "utf8"));
  expect(inventory).toHaveLength(2);
  transfer();
  const restored = await rows();
  expect(restored).toHaveLength(2);
  const copies = inventory.map((_, i) => readFileSync(join(copy, i + ".object")));
  expect(copies[0].length).toBe(copies[1].length);
  expect(() => verify(inventory[0], restored[0], copies[1])).toThrow("Wrong content");
  expect(() => verify(inventory[0], restored[0], copies[0].subarray(1))).toThrow("Wrong content");
  expect(() => verify(inventory[0], { ...restored[0], storage_path: restored[1].storage_path },
    copies[0])).toThrow("Wrong workspace");

  for (const [i, entry] of inventory.entries()) {
    verify(entry, restored[i], copies[i]);
    const { data, error } = await storage.list(entry.workspace);
    expect(error).toBeNull();
    expect(data).toEqual([]); // Database rows alone did not bring back files.
  }

  for (const [i, entry] of inventory.entries()) await upload(entry.path, copies[i]);
  for (const [i, f] of fixture.entries()) {
    const row = restored[i];
    const other = fixture[1 - i];
    expect(row.workspace_id).toBe(f.workspace);
    const scoped = getWorkspaceScopedClient(f.workspace, f.user);
    // Omit the workspace filter on purpose to exercise the restored RLS policy.
    const { data } = await scoped.from("assets").select("id").throwOnError();
    expect(data).toEqual([{ id: row.id }]);
    expect([401, 403]).toContain((await request(f, other.workspace)).status);
    const response = await request(f, f.workspace);
    expect(response.status).toBe(200);
    const library = (await response.json()).data;
    expect(library.assets).toHaveLength(1);
    expect(library).toMatchObject({ used_bytes: f.content.length, assets: [{
      id: row.id, filename, public_url: row.public_url, used_by: [{ id: f.widget, name: "Poster" }],
    }] });
    const expected = storage.getPublicUrl(row.storage_path).data.publicUrl;
    expect(row.public_url).toBe(expected);
    const download = await fetch(expected, { redirect: "error" });
    expect(download.ok).toBe(true);
    const bytes = Buffer.from(await download.arrayBuffer());
    verify(inventory[i], row, bytes);
    expect(bytes).toEqual(f.content);
  }
  console.log("Restored two libraries. Public bytes, form links, quotas and workspace isolation passed.");
}, 60000);
