import { describe, it, expect, vi, afterEach } from "vitest";
const { db } = vi.hoisted(() => ({ db: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: db }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ logAudit: vi.fn(), AUDIT_ACTIONS: {} }));
import { runAutoClean } from "../automations/auto-clean";
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("auto-clean release safety", () => {
  it.each([undefined,"false","1","TRUE",""])("does not access the database when configured as %s", async (value) => {
    vi.stubEnv("AUTO_CLEAN_ENABLED", value);
    expect(await runAutoClean()).toEqual({workspaces:0,deleted:0,skipped:[]});
    expect(db).not.toHaveBeenCalled();
  });
});
