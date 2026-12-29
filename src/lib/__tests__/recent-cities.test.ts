import { expect, it } from "vitest";
import { recentCities } from "../recent-cities";

it("groups across pages and keeps regions separate without exposing individual rows", () => {
  const rows = [...Array.from({length:1001},()=>({city:"Los Angeles", region:"CA"})),
    {city:"Portland",region:"OR"}, {city:"Portland",region:"ME"},
    {city:" los  angeles ",region:"ca"}, {city:null}, {city:"fan@example.invalid"}];
  expect(recentCities(rows,rows.length)).toEqual({labeled:1004,top:[{label:"Los Angeles, CA",count:1002}]});
  expect(recentCities(rows,rows.length+1)).toBeNull();
});
it("omits singletons and uses a stable order for ties", () => {
  const rows = ["Vista","Austin","Boston","Chicago"].map(city=>({city}));
  expect(recentCities(rows,4)).toBeNull();
  expect(recentCities([...rows,...rows],8)?.top.map(x=>x.label)).toEqual(["Austin","Boston","Chicago"]);
});

it("compares the same city across periods even outside the former top three", () => {
  const rows = ["Vista","Vista","Boston","Boston"].map(city=>({city,region:"CA"}));
  const prior = [...["A","B","C"].flatMap(city=>[{city},{city}]),
    {city:" vista ",region:"ca"},{city:"Boston",region:"MA"},{city:""}];
  expect(recentCities(rows,4,{rows:prior,expected:9})).toEqual({
    labeled:4,previous_labeled:8,top:[
      {label:"Boston, CA",count:2,previous:0},{label:"Vista, CA",count:2,previous:1}
    ]});
  expect(recentCities(rows,4,{rows:prior,expected:10})).toEqual(recentCities(rows,4));
});
