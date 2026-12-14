// Parse logical CSV records, including quoted commas, escaped quotes and newlines.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, closed = false;
  const finishField = () => { row.push(field.trim()); field = ""; closed = false; };
  const finishRow = () => { finishField(); if (row.some(Boolean)) rows.push(row); row = []; };
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else field += ch;
    } else if (ch === ",") finishField();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      finishRow();
    } else if (ch === '"') {
      if (field.trim() || closed) throw new Error("Unexpected quote in CSV field");
      field = ""; quoted = true;
    } else if (closed && ch.trim()) throw new Error("Unexpected text after quoted CSV field");
    else field += ch;
  }
  if (quoted) throw new Error("Unclosed quoted CSV field");
  finishRow();
  return rows;
}
