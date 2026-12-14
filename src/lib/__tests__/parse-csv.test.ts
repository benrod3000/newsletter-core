import { describe, it, expect } from "vitest";
import { parseCsv } from "../parse-csv";
describe("CSV logical records", () => {
  it("handles BOM, CRLF, blank lines and multiline quoted values", () => {
    expect(parseCsv('\uFEFFemail,first_name\r\n\r\na@example.com,"Jane,\r\nDoe"\r\n')).toEqual([["email","first_name"],["a@example.com","Jane,\r\nDoe"]]);
  });
  it("handles escaped quotes and trailing empty fields", () => {
    expect(parseCsv('email,name,city\nx@example.com,"A ""B""",')).toEqual([["email","name","city"],["x@example.com",'A "B"',""]]);
  });
  it.each(['a,"unfinished', 'a,"closed"junk', 'a,un"quoted'])("rejects malformed input %s", (input) => {
    expect(() => parseCsv(input)).toThrow();
  });
});
