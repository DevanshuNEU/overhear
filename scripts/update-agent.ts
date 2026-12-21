// npm run update:agent [-- --dry-run | --example | --push]
import { isDeepStrictEqual } from "node:util";
import Retell from "retell-sdk";
import { buildAgentConfig, buildLlmConfig } from "@/retell/agent-config";

// Never print prompts, URLs, identifiers, tool payloads or caller vocabulary.
function describe(value: unknown) {
  if (Array.isArray(value)) return `[${value.length} entries]`;
  if (typeof value === "string") return `[text, ${value.length} characters]`;
  if (typeof value === "object" && value !== null) return "[object]";
  return String(value);
}

function changes(scope: string, live: object, desired: object) {
  const patch: Record<string, unknown> = {};
  for (const [key, next] of Object.entries(desired)) {
    const current = Reflect.get(live, key);
    if (isDeepStrictEqual(current, next)) continue;
    patch[key] = next;
    console.log(`${scope}.${key}  ${describe(current)} -> ${describe(next)}`);
  }
  return patch;
}

export async function updateAgent(args: string[]) {
  const [mode = "--dry-run"] = args;
  if (args.length > 1 || !["--push", "--dry-run", "--example"].includes(mode)) {
    throw new Error("usage");
  }
  const example = mode === "--example";
  const url = example ? "https://example.org" : process.env.APP_URL;
  const id = process.env.RETELL_AGENT_ID;
  const apiKey = process.env.RETELL_API_KEY;
  if (!url || new URL(url).origin !== url || !url.startsWith("https://")) throw new Error("origin");
  if (!example && (!apiKey || !id?.trim())) throw new Error("config");
  const client = example ? null : new Retell({ apiKey });
  const agent = client ? await client.agent.retrieve(id!) : {
    ...buildAgentConfig("example", url), max_call_duration_ms: 240000,
  };
  const engine = agent.response_engine;
  if (engine.type !== "retell-llm" || !engine.llm_id) throw new Error("engine");
  const llmId = engine.llm_id;
  const desired = buildLlmConfig(url);
  const llm = client ? await client.llm.retrieve(llmId) : { ...desired, general_tools: [] };
  // Keep the existing voice and engine binding. Provisioning uses a placeholder voice.
  const settings: Partial<ReturnType<typeof buildAgentConfig>> = buildAgentConfig(llmId, url);
  delete settings.voice_id;
  delete settings.response_engine;
  if (example) console.log("Offline example with simulated settings");
  const modelPatch = changes("llm", llm, desired);
  const agentPatch = changes("agent", agent, settings);
  const modelChanged = Object.keys(modelPatch).length > 0;
  const agentChanged = Object.keys(agentPatch).length > 0;
  if (!modelChanged && !agentChanged) console.log("No changes.");
  if (!client || mode !== "--push") return console.log("Dry run. No writes.");
  if (modelChanged) await client.llm.update(llmId, modelPatch);
  if (agentChanged) await client.agent.update(id!, agentPatch);
  console.log("Update complete.");
}

if (require.main === module) updateAgent(process.argv.slice(2)).catch(() => {
  console.error("Update stopped. Check flags, HTTPS APP_URL origin, RETELL_AGENT_ID and RETELL_API_KEY. Run a dry run before retrying.");
  process.exitCode = 1;
});
