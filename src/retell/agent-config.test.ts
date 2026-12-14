import { describe, it, expect, vi } from "vitest";
import type { RetellCustomTool, RetellLlmConfig } from "./agent-config";

/** The clinic's own tools, without Retell's built-in end_call. */
const customTools = (cfg: RetellLlmConfig): RetellCustomTool[] => cfg.general_tools.filter((t): t is RetellCustomTool => t.type === "custom");

describe("buildLlmConfig", () => {
  it("declares all five clinic tools pointing at the app url", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    const names = customTools(cfg).map((t) => t.name).sort();
    expect(names).toEqual([
      "book_appointment", "cancel_appointment", "check_availability",
      "reschedule_appointment", "verify_patient",
    ]);
    expect(customTools(cfg).every((t) => t.url.startsWith("https://app.example/api/tools/"))).toBe(true);
  });

  it("system prompt forbids medical advice and requires verification before booking", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    expect(cfg.general_prompt).toMatch(/verify/i);
    expect(cfg.general_prompt).toMatch(/medical advice/i);
  });

  it("asks for the spelling only when verification fails, never up front", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    // Speech-to-text often can't read spelled letters, so a required spelling step stalled real and scripted calls before
    // any booking (OVE-90). verify_patient already matches a misheard name to the file by date of birth plus similarity.
    expect(prompt).not.toMatch(/always ask them to spell|never skip the spelling/i);
    expect(prompt).toMatch(/don't ask the caller to spell their name up front/i);
    expect(prompt).toMatch(/verified: false[^.]*spell|spell[^.]*verified: false/i);
    expect(prompt).toMatch(/call verify_patient again with the spelled name/i);
    // A caller who says the file found isn't them gets asked to spell, too.
    expect(prompt).toMatch(/spelling only when[^.]*name on file isn't them/i);
  });

  it("reads the caller's name and date of birth back and waits for a yes before verify_patient", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    expect(prompt).toMatch(/read .*back/i);
    expect(prompt).toMatch(/only call verify_patient once the caller confirms/i);
    // A real call ended with "I still couldn't verify you" after the caller spelled their
    // name, with no second verify_patient call behind it.
    expect(prompt).toMatch(/call verify_patient again/i);
    expect(prompt).toMatch(/patientName/);
  });

  it("confirms the number ending once, never reads it whole, and never collects a new one", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    expect(prompt).toMatch(/phoneLast4/);
    expect(prompt).toMatch(/Is the number ending in \[those four digits\] still the best way to reach you\?/);
    expect(prompt).toMatch(/never ask for, accept, write down, or repeat a phone number/);
    expect(prompt).not.toMatch(/0142/);
    expect(prompt).toMatch(/never the full number/i);
    expect(prompt).toMatch(/front desk will update it/i);
    expect(prompt).toMatch(/never ask for, accept, write down, or repeat a phone number/i);
  });

  it("opens with a short, human greeting", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    expect(cfg.begin_message).toMatch(/Riley/);
    expect(cfg.begin_message.split(/[.?!]/).filter((s) => s.trim()).length).toBeLessThanOrEqual(3);
  });

  it("each tool's parameters match its clinic-service method args", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    const byName = Object.fromEntries(customTools(cfg).map((t) => [t.name, t]));

    expect(byName.check_availability.url).toBe("https://app.example/api/tools/check-availability");
    expect(byName.check_availability.parameters.required ?? []).toEqual([]);
    expect(Object.keys(byName.check_availability.parameters.properties).sort()).toEqual(["date", "providerName"]);

    expect(byName.verify_patient.url).toBe("https://app.example/api/tools/verify-patient");
    expect(byName.verify_patient.parameters.required?.sort()).toEqual(["dob", "name"]);

    expect(byName.book_appointment.url).toBe("https://app.example/api/tools/book-appointment");
    expect(byName.book_appointment.parameters.required?.sort()).toEqual(["patientId", "slotId"]);

    expect(byName.reschedule_appointment.url).toBe("https://app.example/api/tools/reschedule-appointment");
    expect(byName.reschedule_appointment.parameters.required?.sort()).toEqual(["appointmentId", "newSlotId"]);

    expect(byName.cancel_appointment.url).toBe("https://app.example/api/tools/cancel-appointment");
    expect(byName.cancel_appointment.parameters.required).toEqual(["appointmentId"]);
  });

  it("every clinic tool is a custom POST tool that speaks during execution", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    for (const tool of customTools(cfg)) {
      expect(tool.type).toBe("custom");
      expect(tool.method).toBe("POST");
      expect(tool.speak_during_execution).toBe(true);
      // Without a hint the filler comes out as stilted fragments ("I'll... check the earliest...").
      expect(tool.execution_message_description.length).toBeGreaterThan(0);
    }
  });

  it("prompt also requires offering only slots returned by check_availability", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    expect(cfg.general_prompt).toMatch(/check_availability/i);
  });
});

describe("buildAgentConfig", () => {
  it("points the response engine at the given llm id, sets a voice, and derives webhook_url from env.APP_URL", async () => {
    vi.resetModules();
    vi.doMock("@/lib/env", () => ({ env: { APP_URL: "https://app.example" } }));
    const { buildAgentConfig } = await import("./agent-config");

    const cfg = buildAgentConfig("llm_123");
    expect(cfg.response_engine).toEqual({ type: "retell-llm", llm_id: "llm_123" });
    expect(typeof cfg.voice_id).toBe("string");
    expect(cfg.voice_id.length).toBeGreaterThan(0);
    expect(cfg.webhook_url).toBe("https://app.example/api/webhooks/retell");
    // Uncommon demo names get mangled by speech-to-text, so each persona's
    // first and last name must be boosted in the transcriber.
    expect(cfg.boosted_keywords).toEqual(expect.arrayContaining(["Devanshu", "Chicholikar", "Shah", "Hernandez", "Mensah", "Okafor"]));
    // Names are the thing that has to be heard right, so trade a little latency for accuracy.
    expect(cfg.stt_mode).toBe("accurate");
    // The public demo must not run up Retell minutes: a call ends after 5 minutes.
    expect(cfg.max_call_duration_ms).toBe(300000);
    // "Mm-hm" and "got it" while the caller talks is a large part of sounding human.
    expect(cfg.enable_backchannel).toBe(true);

    vi.doUnmock("@/lib/env");
    vi.resetModules();
  });
  it("can hang up: Retell's end_call tool is there and the prompt says to use it after one goodbye", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const cfg = buildLlmConfig("https://app.example");
    expect(cfg.general_tools.filter((t) => t.type === "end_call").map((t) => t.name)).toEqual(["end_call"]);
    expect(cfg.general_prompt).toMatch(/one short goodbye and call end_call/i);
    expect(cfg.general_prompt).toMatch(/never say goodbye twice/i);
  });

  it("runs the clinic on Eastern Time and translates for the caller's zone only when it is set", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    expect(prompt).toContain("All clinic times are Eastern Time.");
    expect(prompt).toContain("The caller's time zone is {{caller_timezone}}.");
    expect(prompt).toContain("If it is empty, don't mention time zones.");
    expect(prompt).toContain("Tool results give times in clinic time (Eastern). Read them as they are.");
    expect(prompt).not.toMatch(/UTC/);
  });

  it("tells the agent what to do when a doctor's name is not matched, and to stop after three empty days", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    expect(prompt).toMatch(/returns providers and no slots, read the names and ask which one/i);
    expect(prompt).toMatch(/provider field, that is the doctor it used: say that name back/i);
    expect(prompt).toMatch(/at most 3 days/i);
    expect(prompt).toMatch(/another provider or a callback/i);
  });

  it("tells the agent today's date and the next two weeks, so it never asks for a past date", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://app.example").general_prompt;
    expect(prompt).toContain("The clinic is in New York. Today is {{current_time_America/New_York}} (Eastern Time). The next two weeks, starting today:");
    expect(prompt).toContain("{{current_calendar_America/New_York}}");
    expect(prompt).toMatch(/never pass a date before today/i);
  });
  it("picks the first listed doctor for a caller with no preference instead of asking them to choose", async () => {
    const { buildLlmConfig } = await import("./agent-config");
    const prompt = buildLlmConfig("https://example.test").general_prompt;
    expect(prompt).toMatch(/no preference/);
    expect(prompt).toMatch(/take the first one check_availability listed for it/);
  });
});
