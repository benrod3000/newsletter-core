import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export type Scope = Readonly<{ workspace: string; form: string; placement: string; origin: string }>;
export type Proof = Readonly<Scope & { actor: string; value: string; expires: number }>;

// The trusted adapter must scope every operation to current owner membership
// and form ownership. Commit must recheck both AND compare the active,
// unexpired challenge inside one transaction before consuming and approving.
// Never store approval in editor-writable widget styles.
export interface PlacementStore {
  replaceIfOwner(proof: Proof): Promise<boolean>;
  currentIfOwner(scope: Scope, actor: string): Promise<Proof | null>;
  consumeAndApproveIfOwner(proof: Proof): Promise<boolean>;
}

function hostname(scope: Scope) {
  if (![scope.workspace,scope.form,scope.placement].every(x => typeof x === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(x))) return null;
  try {
    const url = new URL(scope.origin);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.origin !== scope.origin || url.port || isIP(host) ||
        host.length > 240 || !host.includes(".") ||
        !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return "_veloce." + host;
  } catch { return null; }
}

async function lookup(name: string) {
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  return resolver.resolveTxt(name + ".");
}

export function domainProof(store: PlacementStore, resolve = lookup, now = Date.now) {
  return {
    async issue(input: Scope, actor: string) {
      const scope = { ...input };
      const name = hostname(scope);
      if (!name || !actor) return null;
      const proof = Object.freeze({ ...scope, actor, value: "veloce-site=" + randomBytes(32).toString("hex"), expires: now()+900000 });
      if (!await store.replaceIfOwner(proof)) return null;
      return { name, value: proof.value, expires: proof.expires };
    },
    async verify(input: Scope, actor: string) {
      const scope = { ...input };
      const name = hostname(scope);
      if (!name || !actor) return "unavailable";
      const record = await store.currentIfOwner(scope,actor);
      if (!record) return "unavailable";
      const proof = Object.freeze({ ...record });
      if (proof.workspace !== scope.workspace || proof.form !== scope.form ||
          proof.placement !== scope.placement || proof.origin !== scope.origin || proof.actor !== actor ||
          !/^veloce-site=[a-f0-9]{64}$/.test(proof.value) || !Number.isSafeInteger(proof.expires) ||
          proof.expires <= now()) return "unavailable";
      let records: string[][];
      try { records = await resolve(name); }
      catch { return "retry"; }
      if (!records.some(parts => parts.join("") === proof.value)) return "pending";
      if (proof.expires <= now()) return "unavailable";
      return await store.consumeAndApproveIfOwner(proof) ? "approved" : "unavailable";
    },
  };
}
