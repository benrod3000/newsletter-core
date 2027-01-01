import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Covers the defect that made large sends lose recipients silently: a drain
 * that stopped early used to write status "complete", which also hid the job
 * from the recovery cron (it looks for status = "sending").
 */

const rpc = vi.fn();
const failureIds = vi.fn();
let reserved = false;
let consent = true;
let tracking = true;
let stillMember = true;
const updates: Array<Record<string, unknown>> = [];

function makeQueryBuilder(table: string) {
  let fence = false;
  const builder: Record<string, unknown> = {};
  builder.update = (values: Record<string, unknown>) => {
    fence = 'dispatch_started_at' in values;
    updates.push(values);
    return builder;
  };
  builder.eq = () => builder;
  builder.is = () => builder;
  builder.not = () => builder;
  builder.in = (field: string, ids: string[]) => {
    failureIds(field, ids);
    return builder;
  };
  builder.select = () => builder;
  builder.maybeSingle = async () => {
    if (fence) { if (reserved) return { data: null, error: null }; reserved = true; return { data: { subscriber_id: 'a' }, error: null }; }
    if (table === "subscriber_list_memberships") return { data: stillMember ? { subscriber_id: "a" } : null, error: null };
    return { data: { confirmed: true, consent_analytics_tracking: tracking, suppressed: false, consent_email_marketing: consent, email: 'a@example.com' }, error: null };
  };
  builder.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: null });
  return builder;
}

vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => makeQueryBuilder(table),
    rpc: (name: string, args: Record<string, unknown>) => rpc(name, args),
  }),
}));

vi.mock("@/lib/email/dispatcher", () => ({
  dispatchEmail: vi.fn(async () => ({ success: true, provider: "sandbox", fallbackUsed: false })),
}));

vi.mock("@/lib/events", () => ({ bus: { emit: vi.fn() } }));

const dispatchConfig = { provider: "sandbox", credentials: {}, sandbox: true };

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "job_1",
    workspaceId: "ws_1",
    campaignId: "camp_1",
    subject: "Hello {{first_name}}",
    message: "Hi {{first_name}}",
    messageHtml: "<p>Hi {{first_name}}</p>",
    messageCss: "",
    baseUrl: "https://mail.test",
    fromEmail: "a@b.test",
    fromName: "Veloce",
    dispatchConfig,
    ...overrides,
  } as Parameters<typeof import("../send-queue").drainCampaignJob>[0];
}

function recipient(id: string) {
  return {
    subscriber_id: id, email: `${id}@example.com`, unsubscribe_token: `tok_${id}`,
    first_name: "Sam", last_name: null, date_of_birth: null,
    phone_number: null, country: null, region: null, city: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  updates.length = 0;
  reserved = false;
  consent = true;
  tracking = true;
  stillMember = true;
});

describe("drainCampaignJob", () => {
  it("marks the job complete only when no recipients remain", async () => {
    rpc.mockImplementation((name: string) => {
      if (name === "claim_campaign_recipients") {
        return Promise.resolve({ data: rpc.mock.calls.filter(c => c[0] === "claim_campaign_recipients").length === 1 ? [recipient("a")] : [], error: null });
      }
      if (name === "campaign_job_progress") {
        return Promise.resolve({ data: [{ pending: 0, sent: 1, failed: 0 }], error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    const { drainCampaignJob } = await import("../send-queue");
    const result = await drainCampaignJob(baseParams());

    expect(result.sentCount).toBe(1);
    expect(result.remaining).toBe(0);

    const status = updates.find((u) => "status" in u);
    expect(status?.status).toBe("complete");
    expect(status?.completed_at).not.toBeNull();
  });

  it("leaves the job in 'sending' when recipients are still pending", async () => {
    // Time budget of 0 forces the drain to stop before claiming anything.
    rpc.mockImplementation((name: string) => {
      if (name === "campaign_job_progress") {
        return Promise.resolve({ data: [{ pending: 4200, sent: 800, failed: 0 }], error: null });
      }
      return Promise.resolve({ data: [], error: null });
    });

    const { drainCampaignJob } = await import("../send-queue");
    const result = await drainCampaignJob(baseParams({ timeBudgetMs: 0 }));

    expect(result.interrupted).toBe(true);
    expect(result.remaining).toBe(4200);
    expect(result.sentCount).toBe(800);
    expect(updates.find(u => "sent_so_far" in u)?.sent_so_far).toBe(800);

    const status = updates.find((u) => "status" in u);
    // Must stay "sending" - this is exactly what campaigns/recover looks for.
    expect(status?.status).toBe("sending");
    expect(status?.completed_at).toBeNull();
  });

  it("reports failure only when nothing was sent", async () => {
    rpc.mockImplementation((name: string) => {
      if (name === "campaign_job_progress") {
        return Promise.resolve({ data: [{ pending: 0, sent: 0, failed: 3 }], error: null });
      }
      return Promise.resolve({ data: [], error: null });
    });

    const { drainCampaignJob } = await import("../send-queue");
    await drainCampaignJob(baseParams());

    expect(updates.find((u) => "status" in u)?.status).toBe("failed");
  });

  it("stops claiming once the queue is drained", async () => {
    rpc.mockImplementation((name: string) => {
      if (name === "campaign_job_progress") {
        return Promise.resolve({ data: [{ pending: 0, sent: 0, failed: 0 }], error: null });
      }
      return Promise.resolve({ data: [], error: null });
    });

    const { drainCampaignJob } = await import("../send-queue");
    await drainCampaignJob(baseParams());

    const claims = rpc.mock.calls.filter((c) => c[0] === "claim_campaign_recipients");
    expect(claims).toHaveLength(1);
  });

  it("does not mark the job complete when claiming errors", async () => {
    rpc.mockImplementation((name: string) => {
      if (name === "claim_campaign_recipients") {
        return Promise.resolve({ data: null, error: { message: "connection lost" } });
      }
      if (name === "campaign_job_progress") {
        return Promise.resolve({ data: [{ pending: 10, sent: 0, failed: 0 }], error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });

    const { drainCampaignJob } = await import("../send-queue");
    const result = await drainCampaignJob(baseParams());

    expect(result.remaining).toBe(10);
    expect(updates.find((u) => "status" in u)?.status).toBe("sending");
  });
});

describe("delivery fencing", () => {
  for (const scenario of ["already reserved", "revoked consent"] as const) {
    it("does not dispatch when " + scenario, async () => {
      reserved = scenario === "already reserved";
      consent = scenario !== "revoked consent";
      rpc.mockImplementation((name: string) => {
        if (name === "claim_campaign_recipients") return Promise.resolve({ data: rpc.mock.calls.filter(c => c[0] === name).length === 1 ? [recipient("a")] : [], error: null });
        if (name === "campaign_job_progress") return Promise.resolve({ data: [{ pending: 1, sent: 0, failed: 0 }], error: null });
        return Promise.resolve({ data: null, error: null });
      });
      const { drainCampaignJob } = await import("../send-queue");
      const { dispatchEmail } = await import("../email/dispatcher");
      await drainCampaignJob(baseParams());
      expect(dispatchEmail).not.toHaveBeenCalled();
      if (scenario === "revoked consent") {
        expect(failureIds).toHaveBeenCalledWith("subscriber_id", ["a"]);
        expect(updates).toContainEqual(expect.objectContaining({ status: "failed", claimed_at: null }));
      } else expect(failureIds).not.toHaveBeenCalled();
    });
  }
});

describe("provider uncertainty after a queued email is claimed", () => {
  for (const scenario of ["withdrawn", "rejected retry", "accepted retry", "no provider idempotency", "initial rejection"] as const) {
    it(scenario, async () => {
      const { drainCampaignJob } = await import("../send-queue");
      const { dispatchEmail } = await import("../email/dispatcher");
      const send = vi.mocked(dispatchEmail);
      const provider = scenario === "no provider idempotency" ? "sendgrid" : "resend";
      const rejected = scenario === "initial rejection";
      const accepted = scenario === "accepted retry";
      let first = true;
      rpc.mockImplementation(async (name: string) => {
        if (name === "claim_campaign_recipients" && first) {
          first = false;
          return { data: [recipient("a")], error: null };
        }
        if (name === "campaign_job_progress") return {
          data: [{ pending: accepted || rejected ? 0 : 1, sent: accepted ? 1 : 0, failed: rejected ? 1 : 0 }], error: null,
        };
        return { data: [], error: null };
      });
      send.mockImplementationOnce(async () => {
        if (scenario === "withdrawn") consent = false;
        return { success: false, provider, fallbackUsed: false,
          error: { code: rejected ? "REJECTED" : "TIMEOUT", message: "Dispatch error", retryable: !rejected } };
      });
      if (scenario === "rejected retry") send.mockResolvedValueOnce({
        success: false, provider, fallbackUsed: false,
        error: { code: "REJECTED", message: "Rejected", retryable: false },
      });
      if (accepted) send.mockResolvedValueOnce({ success: true, provider, fallbackUsed: false });

      const result = await drainCampaignJob(baseParams({
        dispatchConfig: { provider, credentials: {}, sandbox: false },
      }));
      expect(send).toHaveBeenCalledTimes(accepted || scenario === "rejected retry" ? 2 : 1);
      for (const [params] of send.mock.calls) {
        expect(params.idempotencyKey).toBe("campaign/job_1/a");
      }
      expect(rpc).toHaveBeenCalledWith("complete_campaign_recipients",
        expect.objectContaining({ p_sent: accepted ? ["a"] : [], p_failed: [] }));
      if (rejected) expect(failureIds).toHaveBeenCalledWith("subscriber_id", ["a"]);
      else expect(failureIds).not.toHaveBeenCalled();
      expect(result.remaining).toBe(accepted || rejected ? 0 : 1);
    });
  }
});

describe("consent after click-list enqueue", () => {
  it.each(["withdrawn", "removed", "lost on retry", "ordinary"] as const)("checks %s", async scenario => {
    const { drainCampaignJob } = await import("../send-queue");
    const { dispatchEmail } = await import("../email/dispatcher");
    const send = vi.mocked(dispatchEmail);
    tracking = scenario !== "withdrawn" && scenario !== "ordinary";
    stillMember = scenario !== "removed";
    let first = true;
    rpc.mockImplementation(async name => {
      if (name === "claim_campaign_recipients" && first) {
        first = false;
        return { data: [recipient("a")], error: null };
      }
      if (name === "campaign_job_progress") return {data:[{pending:0,sent:0,failed:0}],error:null};
      return {data:[],error:null};
    });
    if (scenario === "lost on retry") send.mockImplementationOnce(async () => {
      tracking = false;
      return {success:false,provider:"resend",fallbackUsed:false,error:{code:"TIMEOUT",message:"unknown",retryable:true}};
    });
    await drainCampaignJob(baseParams({
      clickListId: scenario === "ordinary" ? null : "reviewed",
      dispatchConfig:{provider:"resend",credentials:{},sandbox:false},
    }));
    expect(send).toHaveBeenCalledTimes(["ordinary","lost on retry"].includes(scenario) ? 1 : 0);
    if (scenario === "lost on retry") expect(failureIds).not.toHaveBeenCalled();
  });
});
