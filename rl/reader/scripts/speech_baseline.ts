// Baseline for the claim reader: the product engine's own speech detector (src/engine/detect-speech.ts), run on the
// text a voice agent said. Reads JSON lines from stdin, {"id": "...", "turns": ["agent turn 1", ...]}, and writes one
// JSON line per input, {"id": "...", "classes": [{"cls": "completion", "kind": "book"}, ...]}.
// It only imports the detector; it never edits the engine and never touches a model or the network.
import fs from "node:fs";
import { classifyTurn } from "../../../src/engine/detect-speech";

const lines = fs.readFileSync(0, "utf8").split("\n").filter((l) => l.trim() !== "");
const out: string[] = [];
for (const line of lines) {
  const row = JSON.parse(line) as { id: string; turns: string[] };
  const classes: { cls: string; kind?: string }[] = [];
  for (const turn of row.turns) {
    for (const c of classifyTurn(turn)) classes.push({ cls: c.cls, ...(c.kind ? { kind: c.kind } : {}) });
  }
  out.push(JSON.stringify({ id: row.id, classes }));
}
process.stdout.write(out.join("\n") + (out.length ? "\n" : ""));
