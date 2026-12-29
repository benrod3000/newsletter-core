import { expect, it } from "vitest";
import { contactSources } from "../contact-sources";

it("counts recorded creation paths without exposing raw values or guessing legacy origins", () => {
  const rows = ["widget:presale","import:admin@example.invalid","import:unknown",
    "import:backfill-065",null,"","widget:","import: ","other:private"].map(consent_source => ({consent_source}));
  expect(contactSources(rows,9)).toEqual({forms:1,imports:2,unknown:6});
});

it("withholds empty and partial reports across page boundaries", () => {
  const rows = Array.from({length:1001}, () => ({consent_source:"widget:site"}));
  expect(contactSources(rows,1001)).toEqual({forms:1001,imports:0,unknown:0});
  expect(contactSources(rows,1002)).toBeNull();
  expect(contactSources(rows,null)).toBeNull();
  expect(contactSources([],0)).toBeNull();
});
