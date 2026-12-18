export default function HousekeepingPanel() {
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4 sm:p-5">
      <p className="text-xs font-semibold uppercase tracking-widest text-amber-400">Housekeeping</p>
      <h2 className="mt-1 text-base font-semibold text-white">List cleanup paused</h2>
      <p className="mt-2 text-sm text-zinc-400">
        Bulk deletion of unconfirmed, suppressed and inactive contacts is unavailable while retention and opt-out safeguards are reviewed.
        Existing contacts and suppression history are preserved.
      </p>
    </section>
  );
}
