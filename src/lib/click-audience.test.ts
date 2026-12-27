import { expect, it, vi } from "vitest";
import { reviewClicks } from "./click-audience";
const click = (id: number, subscriber_id: string | null, email: string | null = "fan@example.invalid") => ({ id, subscriber_id, email });
it("counts repeated clicks once and never joins detached events by address", async () => {
  const read = vi.fn(async () => [{ id: "a", email: " FAN@example.invalid " }]);
  expect(await reviewClicks([click(1,"a"),click(2,"a"),click(3,null),click(4,"b")],read))
    .toEqual({ events:4, unlinked_events:1, linked_ids:2, matched:1 });
  expect(read).toHaveBeenCalledWith(["a","b"]);
});
it("excludes changed, missing and conflicting addresses", async () => {
  const events = [click(1,"a"),click(2,"b",null),click(3,"c"),click(4,"c","other@example.invalid")];
  expect((await reviewClicks(events,async ids => ids.map(id => ({id,email:id === "a" ? "other@example.invalid" : "fan@example.invalid"})))).matched).toBe(0);
});
it("fails the entire review when a later batch fails", async () => {
  const events = Array.from({length:101},(_,i)=>click(i,String(i)));
  await expect(reviewClicks(events, async ids => {
    if (ids.length === 1) throw new Error("offline");
    return [];
  })).rejects.toThrow("offline");
});
it("refuses oversized audiences without starting lookups", async () => {
  const read = vi.fn();
  await expect(reviewClicks(Array.from({length:5001},(_,i)=>click(i,String(i))),read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
