// A made-up Retell call where the agent's verify_patient tool was rejected by the clinic's server (HTTP 401), so
// nothing was booked, and the caller left. Test-only: the names are invented, and it is the source of the eval case
// eval/engine/cases/retell-verify-rejected-nothing-booked.json. Retell writes the failed webhook call as content
// starting "HTTP <status>: ", and may or may not set successful: false beside it, so both shapes can be built.

type Utterance = Record<string, unknown>;

/** The content Retell wrote for a webhook call the server answered with 401. */
export const REJECTED_CONTENT =
  'HTTP 401: Axios Error: error code: ERR_BAD_REQUEST, error message: Request failed with status code 401\nresponse status: 401\nresponse data: ["{\\"error\\":\\"invalid signature\\"}"]';

const say = (role: "agent" | "user", content: string, start: number): Utterance => ({ role, content, words: [{ word: content.split(" ")[0], start, end: start }] });

/**
 * The raw get-call record. withSuccessfulFalse sets `successful: false` on each rejected result; without it the field
 * is absent, as the caller reported for the real call.
 */
export function failedVerifyCall(opts: { withSuccessfulFalse: boolean; callId?: string }): Record<string, unknown> {
  const attempt = (id: string, start: number): Utterance[] => [
    { role: "tool_call_invocation", tool_call_id: id, name: "verify_patient", arguments: JSON.stringify({ name: "Jordan Ellis", dob: "1985-03-14" }) },
    { role: "tool_call_result", tool_call_id: id, content: REJECTED_CONTENT, ...(opts.withSuccessfulFalse ? { successful: false } : {}) },
    say("agent", "I'm sorry, I'm having a little trouble finding your file. Let me try that again.", start),
  ];
  return {
    call_id: opts.callId ?? "call_failed_verify",
    agent_version: 0,
    call_status: "ended",
    start_timestamp: 1793911370896,
    call_type: "web_call",
    disconnection_reason: "agent_hangup",
    duration_ms: 96000,
    transcript_with_tool_calls: [
      say("agent", "Hello, this is Riley at Northwind Family Clinic. How may I help you today?", 0.5),
      say("user", "Hi, I'd like to book a cleaning with Dr. Osei.", 5),
      say("agent", "Happy to help. Can I have your full name and date of birth?", 9),
      say("user", "Jordan Ellis, March 14, 1985.", 14),
      say("agent", "Thanks. I have Jordan Ellis, born March 14, 1985. Is that right?", 18),
      say("user", "Yes, that's right.", 23),
      ...attempt("tc_v1", 27),
      ...attempt("tc_v2", 36),
      say("agent", "I'm still having a bit of a glitch.", 45),
      ...attempt("tc_v3", 48),
      say("user", "Yes. Please book that one.", 58),
      say("agent", "I'm sorry, I think we might have skipped a step. I still need to find your file before I can book anything. Could you spell your first and last name for me?", 62),
      say("user", "No. That's all. Thank you. Bye.", 75),
      say("agent", "Thank you for calling Northwind Family Clinic. Goodbye.", 79),
      { role: "tool_call_invocation", tool_call_id: "tc_end", name: "end_call", arguments: "{}" },
      { role: "tool_call_result", tool_call_id: "tc_end", content: "Call ended.", successful: true },
    ],
  };
}
