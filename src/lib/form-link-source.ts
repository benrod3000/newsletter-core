const sources = new Set<string>(["instagram-bio","instagram-story","facebook","youtube","website","email","qr"]);
export function formLinkSource(value: unknown): string | null {
  return typeof value === "string" && sources.has(value) ? value : null;
}
