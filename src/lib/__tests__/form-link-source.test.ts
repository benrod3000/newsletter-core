import { expect, it } from "vitest";
import { formLinkSource } from "../form-link-source";
it("retains only known placement labels", () => {
  expect(formLinkSource("instagram-story")).toBe("instagram-story");
  for (const input of [undefined, null, "fan@example.test", "instagram-story&name=fan", ["qr"], "__proto__"]) {
    expect(formLinkSource(input)).toBeNull();
  }
});
