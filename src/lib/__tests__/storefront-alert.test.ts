import { expect, it, vi } from "vitest";
import { planAlert, type SavedAlert } from "../storefront-alert";

const binding = {
  workspace: "label", shop: "west", installation: "one", product: "tee", form: "drop",
  active: true as const, cities: ["LA", "SD", "ANA"], version: "v1",
  notice: "Email me about Westbound tee drops in my selected cities.",
};
const body = { attempt: "11111111-1111-4111-8111-111111111111", email: " Fan@example.invalid ",
  cities: ["SD", "LA"], version: "v1", localAlerts: true };
const second = "22222222-2222-4222-8222-222222222222";
const now = new Date("2026-12-18T12:00:00Z");
const clear = () => "clear" as const;
function fixture() {
  const attempts = new Map<string, string>();
  const alerts = new Map<string, SavedAlert>();
  const ledger = { attempts, alerts };
  const result = planAlert(binding, body, ledger, clear, now);
  if (result.status !== "save") throw Error("expected initial save");
  attempts.set(result.attemptKey, result.fingerprint);
  alerts.set(result.subjectKey, result.alert);
  return { ledger, result };
}

it("records only declared preferences and scoped permission evidence", () => {
  expect(fixture().result.alert).toEqual({
    workspace: "label", shop: "west", installation: "one", product: "tee", form: "drop",
    email: "fan@example.invalid", cities: ["LA", "SD"], version: "v1",
    notice: binding.notice, recordedAt: now.toISOString(),
  });
});
it("normalizes equivalent retries and keeps the original timestamp on a fresh attempt", () => {
  const { ledger, result } = fixture();
  const repeat = { ...body, email: "fan@example.invalid", cities: ["LA", "SD", "LA"] };
  const lookup = vi.fn(clear);
  expect(planAlert(binding, repeat, ledger, lookup, now).status).toBe("replay");
  expect(lookup).toHaveBeenCalledWith({ workspace: "label", shop: "west", product: "tee", email: "fan@example.invalid" });
  const next = planAlert(binding, { ...repeat, attempt: second }, ledger, clear, new Date(now.getTime() + 1000));
  expect(next).toMatchObject({ status: "duplicate", alert: result.alert });
});
it("rejects conflicting retries and requires verification to change saved preferences", () => {
  const { ledger } = fixture();
  const changed = { ...body, cities: ["ANA"] };
  expect(planAlert(binding, changed, ledger, clear, now).status).toBe("conflict");
  expect(planAlert(binding, { ...changed, attempt: second }, ledger, clear, now).status).toBe("needs-verification");
  expect(planAlert(binding, { ...body, email: "other@example.invalid" }, ledger, clear, now).status).toBe("conflict");
});
it.each(["withdrawn", "suppressed", "unknown"] as const)("honors %s before replay or reimport", state => {
  const { ledger } = fixture();
  for (const attempt of [body.attempt, second]) {
    expect(planAlert(binding, { ...body, attempt }, ledger, () => state, now).status).toBe("blocked");
  }
});
it.each(["workspace", "shop", "installation", "product", "form"])("isolates %s", key => {
  const { ledger, result } = fixture();
  const other = planAlert({ ...binding, [key]: "other" }, body, ledger, clear, now);
  expect(other.status).toBe("save");
  if (other.status === "save") expect(other.subjectKey).not.toBe(result.subjectKey);
});
it("blocks disconnected bindings and incomplete prior writes", () => {
  const { ledger } = fixture();
  ledger.alerts.clear();
  expect(planAlert(binding, body, ledger, clear, now).status).toBe("blocked");
  expect(planAlert({ ...binding, active: false }, body, ledger, clear, now).status).toBe("blocked");
});
it.each([{ localAlerts: false }, { localAlerts: undefined }, { cities: [] }, { cities: ["unknown"] },
  { version: "stale" }, { email: "bad" }, { attempt: "bad" }, { shop: "other" }, { tracking: true },
  { ip: "192.0.2.1" }, { referrer: "https://example.invalid/?key=test" }, { userAgent: "sample" },
  { latitude: 34 }])("rejects invalid and extraneous inputs %j", extra => {
  expect(planAlert(binding, { ...body, ...extra }, fixture().ledger, clear, now).status).toBe("invalid");
});
