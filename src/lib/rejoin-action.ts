import { z } from "zod";

// Unmounted. Bind a trusted sender and workspace before invoking these callbacks.
type RejoinPort = {
  origin: string;
  allow: (action: "request" | "confirm") => Promise<boolean>;
  request: (email: string) => Promise<void>;
  confirm: (token: string) => Promise<boolean>;
};

const requestSchema = z.object({ email: z.string().trim().max(254).email() }).strict();
const confirmation = z.object({
  token: z.string().uuid(),
  accepted: z.literal(true),
  version: z.literal("email-rejoin-v1"),
}).strict();

export async function rejoinAction(req: Request, action: "request" | "confirm", port: RejoinPort) {
  const reply = (result: string, status: number) => Response.json({ result }, {
    status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }
  });
  if (req.method !== "POST") return reply("invalid", 405);
  if (req.headers.get("origin") !== port.origin) return reply("invalid", 403);
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
    return reply("invalid", 415);
  try {
    if (!(await port.allow(action))) return reply("retry", 429);
    const body = await req.json().catch(() => null);
    if (action === "request") {
      const parsed = requestSchema.safeParse(body);
      if (!parsed.success) return reply("invalid", 400);
      await port.request(parsed.data.email.toLowerCase());
      return reply("accepted", 202);
    }
    const parsed = confirmation.safeParse(body);
    if (!parsed.success) return reply("invalid", 400);
    return await port.confirm(parsed.data.token) ? reply("confirmed", 200) : reply("invalid", 400);
  } catch {
    return reply("retry", 503);
  }
}
