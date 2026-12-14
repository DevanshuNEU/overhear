/* eslint-disable @typescript-eslint/no-explicit-any -- Retell's tool-call payload's `args` shape
 * varies per tool (each `ClinicService` method has its own args type), and the raw webhook body
 * is untyped JSON off the wire. Narrowing happens inside each ClinicService method; this shared
 * dispatcher intentionally stays untyped at that boundary. */
import { NextResponse } from "next/server";
import { verifyRetellSignature } from "@/retell/verify";
import { makeClinicService, type ClinicService } from "@/clinic/service";
import { db } from "@/db/client";
import { inFlightToolCallId } from "@/retell/tool-call-id";

// Every ClinicService method resolves `{ result: R }` (see `Out<R>` in
// `@/clinic/service`). Retell's tool-call webhook expects the flat `R`
// payload back, so this is where that one wrapper layer is stripped -
// keeping each thin route a one-line passthrough to its service method.
type Handler = (ctx: { callId: string; args: any; svc: ClinicService; callerTimeZone?: string }) => Promise<{ result: unknown }>;

export function makeToolRoute(handler: Handler) {
  return async function POST(req: Request) {
    let tool = "unknown";
    try {
      return await run(req, (name) => { tool = name; });
    } catch (err) {
      // Never the args, the payload or the message: a database error quotes the caller's name and date of birth.
      console.error("tool route failed", { tool, error: err instanceof Error ? err.name : "unknown" });
      return NextResponse.json({ error: "unavailable" }, { status: 500 });
    }
  };

  async function run(req: Request, named: (tool: string) => void) {
    const raw = await req.text(); // raw body - required for signature verification
    if (!(await verifyRetellSignature(raw, req.headers.get("x-retell-signature")))) {
      return NextResponse.json({ error: "invalid signature" }, { status: 401 });
    }
    const body = JSON.parse(raw) as {
      name: string;
      call?: { call_id?: string; transcript_with_tool_calls?: unknown[]; retell_llm_dynamic_variables?: Record<string, unknown> };
      // A text chat with the same agent (Retell chat agents) sends `chat` in place of `call`. Used to test the agent without a microphone.
      chat?: { chat_id?: string; retell_llm_dynamic_variables?: Record<string, unknown> };
      args?: any;
    };
    if (typeof body.name === "string") named(body.name);
    const session = body.call ?? body.chat;
    const callId = body.call?.call_id ?? body.chat?.chat_id;
    if (typeof callId !== "string" || callId === "") return NextResponse.json({ error: "bad request" }, { status: 400 });
    // Whether Retell sends the in-flight id is read off this log line after a live call.
    const toolCallId = inFlightToolCallId(body);
    console.info("tool_call_id", { tool: body.name, found: toolCallId !== null });
    const svc = makeClinicService(db, undefined, { toolCallId });
    // The caller's time zone, when the demo page sent it with the call (it is validated where it is used).
    const tz = session?.retell_llm_dynamic_variables?.caller_timezone;
    const { result } = await handler({ callId, args: body.args ?? {}, svc, callerTimeZone: typeof tz === "string" ? tz : undefined });
    const json = JSON.stringify(result);
    if (json.length > 15000) {
      // Slicing the raw JSON string can cut valid JSON mid-token. Return a
      // valid fallback object instead so the caller always gets parseable JSON.
      console.warn("tool route: response too large, returning fallback", { length: json.length });
      return NextResponse.json({ error: "response too large" });
    }
    return new NextResponse(json, { headers: { "content-type": "application/json" } });
  }
}
