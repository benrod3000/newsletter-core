interface Props {
  searchParams: Promise<{ status?: string | string[] }>;
}

export default async function ConfirmedPage({ searchParams }: Props) {
  const { status } = await searchParams;
  const message = status === "ok" || status === "already"
    ? "Your confirmation request has been processed."
    : status === "invalid"
      ? "This confirmation link is invalid."
      : status === "inactive"
        ? "This subscription cannot be confirmed. Please contact the publisher."
        : status === "rate_limited"
          ? "Please wait a moment before trying again."
          : "We could not confirm your subscription. Try the original link again or contact the publisher.";

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#0d0d0d] px-6 text-white">
      <div className="max-w-lg">
        <h1 className="text-4xl font-bold">Subscription confirmation</h1>
        <p className="mt-5 text-lg text-zinc-300">{message}</p>
        <p className="mt-4 text-zinc-400">If you requested a download using an older link, ask the publisher for the current file or signup form.</p>
      </div>
    </main>
  );
}
