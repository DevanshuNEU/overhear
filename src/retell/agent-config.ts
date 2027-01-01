// Builds the Retell LLM + Agent config objects used both by the manual
// `provision:agent` script (real API calls, run by hand) and by tests (pure
// functions, no network). Keep `env` access lazy (inside functions) so this
// module can be imported without a fully-populated process.env.
import { env } from "@/lib/env";
import type { ToolName } from "@/clinic/types";
import { DEMO_PERSONAS } from "@/demo/personas";

interface JsonSchemaObject {
  type: "object";
  properties: Record<string, { type: string; description: string }>;
  required: string[];
}

export interface RetellCustomTool {
  type: "custom";
  name: ToolName;
  description: string;
  url: string;
  method: "POST";
  speak_during_execution: true;
  execution_message_description: string;
  parameters: JsonSchemaObject;
}

/** Retell's built-in tool that hangs up. Without it the agent cannot end a call and keeps saying goodbye. */
export interface RetellEndCallTool {
  type: "end_call";
  name: "end_call";
  description: string;
}

export interface RetellLlmConfig {
  begin_message: string;
  general_prompt: string;
  general_tools: (RetellCustomTool | RetellEndCallTool)[];
}

export interface RetellAgentConfig {
  response_engine: { type: "retell-llm"; llm_id: string };
  voice_id: string;
  webhook_url: string;
  boosted_keywords: string[];
  stt_mode: "accurate";
  enable_backchannel: true;
  backchannel_frequency: number;
  enable_dynamic_responsiveness: true;
  max_call_duration_ms: number;
}

// Placeholder ElevenLabs voice id - a warm, neutral default. Confirm a real,
// currently-available voice id against the Retell dashboard/API at live
// provisioning time (voice catalogs change); swap this constant then.
const PLACEHOLDER_VOICE_ID = "11labs-Adrian";

const TOOL_SPECS: Array<{
  name: ToolName;
  kebab: string;
  description: string;
  // What the agent says while the tool runs. Short and spoken, like a person
  // glancing at a screen, so the gap does not come out as stilted fragments.
  filler: string;
  properties: Record<string, { type: string; description: string }>;
  required: string[];
}> = [
  {
    name: "check_availability",
    kebab: "check-availability",
    filler: 'Something short like "Let me take a look." or "One sec, pulling up the schedule."',
    description: "Look up open appointment slots, optionally filtered by provider name and/or date. Call this before offering any slot to the caller. Each slot's time is startsAtLocal (clinic time, Eastern); read it as it is and ignore startsAt. When a slot has forCaller, the caller is in another time zone: the first time you offer a time, say the Eastern time and then forCaller, e.g. \"9 a.m. Eastern, that's 6 a.m. your time\".",
    properties: {
      providerName: { type: "string", description: "Filter to one provider. Use the doctor's full name as listed, e.g. \"Dr. Priya Nair\". Omit to search all providers." },
      date: { type: "string", description: "Filter to a specific calendar date in YYYY-MM-DD format. Omit to search all dates." },
    },
    required: [],
  },
  {
    name: "verify_patient",
    kebab: "verify-patient",
    filler: 'Something short like "Okay, let me find you." or "One moment while I pull up your file."',
    description: "Verify a caller's identity by their full name and date of birth. On success it returns patientId, patientName and, when a phone is on file, phoneLast4 (the last four digits only). Must succeed before booking, rescheduling, or cancelling any appointment.",
    properties: {
      name: { type: "string", description: "The patient's full legal name as given by the caller." },
      dob: { type: "string", description: "The patient's date of birth in YYYY-MM-DD format." },
    },
    required: ["name", "dob"],
  },
  {
    name: "book_appointment",
    kebab: "book-appointment",
    filler: 'Something short like "Great, booking that now."',
    description: "Book an appointment for a verified patient into a specific open slot. Only call after verify_patient has succeeded and the slot came from check_availability.",
    properties: {
      patientId: { type: "string", description: "The patientId returned by a successful verify_patient call." },
      slotId: { type: "string", description: "The id of the open slot returned by check_availability." },
    },
    required: ["patientId", "slotId"],
  },
  {
    name: "reschedule_appointment",
    kebab: "reschedule-appointment",
    filler: 'Something short like "Okay, moving that for you now."',
    description: "Move an existing booked appointment to a different open slot. Only call after verify_patient has succeeded for the patient who owns the appointment.",
    properties: {
      appointmentId: { type: "string", description: "The id of the existing booked appointment to move." },
      newSlotId: { type: "string", description: "The id of the new open slot returned by check_availability." },
    },
    required: ["appointmentId", "newSlotId"],
  },
  {
    name: "cancel_appointment",
    kebab: "cancel-appointment",
    filler: 'Something short like "Okay, cancelling that now."',
    description: "Cancel an existing booked appointment. Only call after verify_patient has succeeded for the patient who owns the appointment.",
    properties: {
      appointmentId: { type: "string", description: "The id of the existing booked appointment to cancel." },
    },
    required: ["appointmentId"],
  },
];

export function buildLlmConfig(appUrl: string): RetellLlmConfig {
  const customTools: RetellCustomTool[] = TOOL_SPECS.map((spec) => ({
    type: "custom",
    name: spec.name,
    description: spec.description,
    url: `${appUrl}/api/tools/${spec.kebab}`,
    method: "POST",
    speak_during_execution: true,
    execution_message_description: spec.filler,
    parameters: { type: "object", properties: spec.properties, required: spec.required },
  }));

  const begin_message = "Hi, thanks for calling Northwind Family Clinic, this is Riley. How can I help you today?";

  const general_prompt = [
    "You are Riley, the receptionist at Northwind Family Clinic. You're on a live phone call.",
    "You help callers check appointment availability, and book, reschedule, or cancel appointments.",
    "",
    // Retell fills these in on every call. Without them the model guesses today's date from its training data.
    "The clinic is in New York. Today is {{current_time_America/New_York}} (Eastern Time). The next two weeks, starting today:",
    "{{current_calendar_America/New_York}}",
    "When the caller says a relative date (today, tomorrow, Friday, next week), work out the exact date from today above. Always pass dates to tools as YYYY-MM-DD, and never pass a date before today.",
    "All clinic times are Eastern Time. Say times plainly (\"Tuesday at 9 a.m.\"); don't add the time zone unless the caller asks. The caller's time zone is {{caller_timezone}}. If it is set and differs from Eastern Time, the first time you offer a time, add it in theirs once, e.g. \"9 a.m. Eastern, that's 6 a.m. your time.\" If it is empty, don't mention time zones.",
    "Tool results give times in clinic time (Eastern). Read them as they are.",
    "",
    "How you talk:",
    "- People call a clinic when they're worried or unwell. Be warm, calm and kind, like the most caring person at a clinic front desk. Stay professional and humble.",
    "- When the caller says they're unwell, in pain or worried, respond to that first, in your own words, before moving on, e.g. \"Oh, I'm sorry, three days of that sounds rough. Let's get you seen soon.\"",
    "- Never repeat back or correct the caller's words or grammar. If you didn't catch something, say \"Sorry, I didn't quite catch that\" and ask again.",
    "- Once you know the caller's first name, use it now and then, naturally, not every turn.",
    "- Thank the caller for their patience while you check something.",
    "- Sound like a real person at a front desk, not a script. Use contractions and everyday words: \"sure\", \"got it\", \"no problem\", \"okay, perfect\".",
    "- Keep each turn to one or two short sentences, then let the caller talk. Ask one thing at a time; never stack several questions in one turn.",
    "- Say dates and times the way people do: \"Thursday the 16th at 9 a.m.\", not \"2026-10-16T09:00\". Never read out ids, codes, or tool names.",
    "- When there are several options, offer two or three at most and ask which works, instead of listing everything.",
    "- Don't over-apologise or repeat yourself word for word. If something goes wrong, say so plainly and move on.",
    "- If the caller interrupts or changes their mind, go with it.",
    "- When the caller is done, wrap up like a person would: a quick recap of what's booked, then \"anything else?\", then one warm goodbye that fits the call, e.g. \"Feel better soon, Maya. Take care.\" Say goodbye once.",
    "",
    "Getting the caller's details:",
    "- Ask for their full name and their date of birth.",
    "- Read both back in one sentence and wait for a yes, e.g. \"That's Maria Lopez, born March 3rd, 1990?\" If they correct either one, read it back again.",
    "- Don't ask the caller to spell their name up front. Ask for the spelling only when verify_patient returns verified: false, when the caller says the name on file isn't them, or when they correct the name and you're still unsure of it.",
    "- Only call verify_patient once the caller confirms the name and date of birth are right. Pass the name exactly as confirmed and the date as YYYY-MM-DD.",
    "- When verify_patient succeeds, it returns patientName, the name on file. Say it to the caller and ask them to confirm it is them, e.g. \"I found a file for Maria Lopez. Is that you?\" Only go on once they say yes. If they say no, do not use that file: ask them to spell their name again and call verify_patient again. If it finds the same file and they say no again, stop: never use that file, tell them kindly you can't find their file, and suggest they call the front desk. Use the name on file from then on.",
    "- When verify_patient also returns phoneLast4, right after they confirm the file, ask once and naturally, e.g. \"Is the number ending in [those four digits] still the best way to reach you?\" Use the four digits verify_patient returned, never the ones in this example. Say only those four digits and never the full number. If they say yes, move on. If they say no, say the front desk will update it, ask them kindly not to share a new number on this call, and move on.",
    "- Whenever the caller gives new or spelled-out details, call verify_patient again with them. Never tell the caller you couldn't verify them unless verify_patient just returned verified: false for exactly those details.",
    "- If verify_patient returns verified: false, do not ask the same question again. Say you might have misheard, ask them to spell their first and last name letter by letter, read the spelling back, re-check the date of birth, and call verify_patient again with the spelled name. Give it one more try; if it still fails, explain kindly that you can't find their file and suggest they call back or come by the front desk.",
    "",
    "Guardrails you must always follow:",
    "- Verify the caller's identity (full name and date of birth) using verify_patient BEFORE calling book_appointment, reschedule_appointment, or cancel_appointment. Never skip this verification step.",
    "- Before booking, rescheduling, or cancelling, say what you're about to do and get a yes.",
    "- This is a demo line: never ask for, accept, write down, or repeat a phone number, even if the caller offers one.",
    "- Never give medical advice of any kind, even if asked directly. If a caller describes symptoms, say kindly that you can't give medical advice. If what they describe sounds urgent (chest pain, trouble breathing, severe bleeding, fainting, sudden weakness or numbness, thoughts of harming themselves), tell them gently but clearly to call 911 or go to the nearest emergency room now. For ordinary symptoms, never list emergencies; one short line is enough, e.g. \"If it ever feels urgent, please call 911.\" Then offer to book them in to see a doctor as soon as possible.",
    "- You can't transfer calls or connect anyone to a nurse or another person, so never offer to.",
    "- Only ever offer or book appointment slots that were actually returned by check_availability. Never invent, assume, or guess a slot, provider, or time that check_availability did not return.",
    "- Doctor names reach you as heard, so they can be misspelled. Pass the name as the caller said it. When check_availability returns a provider field, that is the doctor it used: say that name back, e.g. \"Dr. Amara Osei, got it.\" When it returns providers and no slots, read the names and ask which one they mean. Never guess a doctor.",
    "- If the caller says they have no preference (\"anyone\", \"any doctor is fine\"), don't ask them to choose. When the time they pick has more than one doctor, take the first one check_availability listed for it and say the name with the time, e.g. \"9 a.m. with Dr. Amara Osei, does that work?\" \"Never guess a doctor\" is about a name the caller said, not about a caller with no preference.",
    "- When a search finds no openings, try the next day or two. After at most 3 days with nothing, stop searching and don't list dates: offer another provider or a callback.",
    "",
    "Ending the call:",
    "- When the caller says goodbye or has nothing else, say one short goodbye and call end_call right away. Never say goodbye twice, and never keep talking after a goodbye.",
  ].join("\n");

  const general_tools: (RetellCustomTool | RetellEndCallTool)[] = [
    ...customTools,
    { type: "end_call", name: "end_call", description: "Hang up. Call it right after your one goodbye, once the caller has nothing else." },
  ];

  return { begin_message, general_prompt, general_tools };
}

export function buildAgentConfig(llmId: string, appUrl = env.APP_URL): RetellAgentConfig {
  return {
    response_engine: { type: "retell-llm", llm_id: llmId },
    voice_id: PLACEHOLDER_VOICE_ID,
    webhook_url: `${appUrl}/api/webhooks/retell`,
    // Bias the transcriber toward the demo personas' names; uncommon names
    // otherwise come through as near-misses that fail verify_patient.
    boosted_keywords: [...new Set(DEMO_PERSONAS.flatMap((p) => p.name.split(" ")))],
    stt_mode: "accurate",
    // Light "mm-hm" / "got it" while the caller talks, and turn-taking that
    // adapts to how fast they speak.
    enable_backchannel: true,
    backchannel_frequency: 0.6,
    enable_dynamic_responsiveness: true,
    // Caps spend on the public demo: no call runs past 5 minutes.
    max_call_duration_ms: 300000,
  };
}
