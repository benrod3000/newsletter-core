"use client";

import { useSearchParams } from "next/navigation";
import { useState, Suspense } from "react";

function Preferences({ token }: { token: string }) {
  const [saving, setSaving] = useState<"unsubscribe" | "tracking" | null>(null);
  const [error, setError] = useState("");
  const [trackingOff, setTrackingOff] = useState(false);
  const [removed, setRemoved] = useState(false);

  async function save(action: "unsubscribe" | "tracking") {
    if (!token || saving) return;
    setSaving(action);
    setError("");
    try {
      const tracking = action === "tracking";
      const response = await fetch("/api/unsubscribe", {
        method: "POST",
        referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tracking ? { tracking_token: token, action: "disable_tracking" } : { token }),
      });
      const data = await response.json();
      if (!response.ok || (tracking ? data.tracking_disabled !== true : data.removed !== true)) {
        setError("We could not save your choice. Try the link in your latest email or contact the sender.");
      } else if (tracking) {
        setTrackingOff(true);
      } else {
        setRemoved(true);
      }
    } catch {
      setError("We could not confirm your change. Please try again.");
    } finally {
      setSaving(null);
    }
  }

  if (!token) return <p role="alert">Open the unsubscribe link in your email to manage your choices.</p>;
  if (removed) return <p role="status">You have unsubscribed. Email tracking is off.</p>;

  return (
    <>
      <p className="mb-4 text-zinc-300">Stop marketing emails and email tracking from this sender.</p>
      <button className="bg-[#f5e642] text-black font-bold px-5 py-3 disabled:opacity-60" disabled={!!saving}
        onClick={() => save("unsubscribe")}>
        {saving === "unsubscribe" ? "Unsubscribing…" : "Unsubscribe"}
      </button>
      <div className="mt-8 border-t border-zinc-700 pt-6">
        {trackingOff ? <p role="status">Tracking is off. Your email subscription has not changed.</p> : (
          <>
            <p className="text-zinc-300">Keep your subscription and stop tracking of email opens, link clicks and download clicks.</p>
            <button className="mt-3 py-2 underline underline-offset-4 disabled:opacity-60" disabled={!!saving}
              onClick={() => save("tracking")}>
              {saving === "tracking" ? "Saving…" : "Turn off tracking only"}
            </button>
          </>
        )}
      </div>
      {error && <p role="alert" className="mt-4 text-red-300">{error}</p>}
    </>
  );
}

function UnsubscribeForm() {
  const token = useSearchParams().get("token") ?? "";
  return <Preferences key={token} token={token} />;
}

export default function UnsubscribePage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[#0d0d0d] px-6 text-white">
      <div className="w-full max-w-lg">
        <h1 className="mb-5 text-4xl font-bold">Email preferences</h1>
        <Suspense fallback={<p>Loading…</p>}><UnsubscribeForm /></Suspense>
      </div>
    </main>
  );
}
