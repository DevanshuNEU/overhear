// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { buildAgentConfig, buildLlmConfig } from "@/retell/agent-config";
import { updateAgent } from "./update-agent";

const writes = vi.hoisted(() => ({ agent: vi.fn(), llm: vi.fn() }));
const url = "https://example.org";
vi.mock("retell-sdk", () => ({
  default: class {
    agent = {
      retrieve: async () => ({ ...buildAgentConfig("linked", url), voice_id: "custom", max_call_duration_ms: 1 }),
      update: writes.agent,
    };
    llm = {
      retrieve: async () => ({ ...buildLlmConfig(url), begin_message: "private greeting" }),
      update: writes.llm,
    };
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("previews by default and only writes changed fields on explicit push", async () => {
  vi.stubEnv("RETELL_AGENT_ID", "target");
  vi.stubEnv("RETELL_API_KEY", "fixture");
  vi.stubEnv("APP_URL", url);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await updateAgent([]);
  await updateAgent(["--dry-run"]);
  await expect(updateAgent(["--example", "--push"])).rejects.toThrow();
  expect(writes.agent).not.toHaveBeenCalled();
  expect(writes.llm).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain("private greeting");
  await updateAgent(["--push"]);
  expect(writes.agent).toHaveBeenCalledWith("target", { max_call_duration_ms: 300000 });
  expect(writes.llm).toHaveBeenCalledWith("linked", { begin_message: buildLlmConfig(url).begin_message });
});
