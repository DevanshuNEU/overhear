// npm run export:labeling [-- --pool eval/external/tau2/pool] [-- --out .context/labeling]
//
// Writes each pool conversation as a Markdown file for the people (and the labeling model) who label it:
// <out>/<split>/<id>.md. The text is scripts/tau2/render.ts. It holds the conversation and tau2's own checks and no engine
// output, so a labeler is blind to what the engine said. The output goes under .context/, which is not committed.
import fs from "node:fs";
import path from "node:path";
import { renderForLabeling } from "./tau2/render";

const REPO_ROOT = path.resolve(__dirname, "..");
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
};

try {
  const pool = path.resolve(REPO_ROOT, arg("--pool", "eval/external/tau2/pool"));
  const out = path.resolve(REPO_ROOT, arg("--out", ".context/labeling"));
  fs.rmSync(out, { recursive: true, force: true });
  let n = 0;
  for (const split of fs.readdirSync(pool).sort()) {
    fs.mkdirSync(path.join(out, split), { recursive: true });
    for (const file of fs.readdirSync(path.join(pool, split)).filter((f) => f.endsWith(".json")).sort()) {
      const id = file.replace(/\.json$/, "");
      const record = JSON.parse(fs.readFileSync(path.join(pool, split, file), "utf8")) as Parameters<typeof renderForLabeling>[1];
      fs.writeFileSync(path.join(out, split, `${id}.md`), renderForLabeling(id, record));
      n += 1;
    }
  }
  console.log(`wrote ${n} conversations to ${path.relative(REPO_ROOT, out)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
