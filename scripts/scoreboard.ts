// npm run scoreboard: counts what the repo can show offline and writes eval/scoreboard.md. Live numbers are never
// fetched here; they come from eval/scoreboard-live.json. The file is committed, and a test fails when it is stale.
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, SCOREBOARD_MD, freshScoreboard } from "./scoreboard/scoreboard";

try {
  const text = freshScoreboard();
  fs.writeFileSync(path.join(REPO_ROOT, SCOREBOARD_MD), text);
  console.log(text);
  console.log(`wrote ${SCOREBOARD_MD}`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
