import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, boolean, real, integer, uniqueIndex, index } from "drizzle-orm/pg-core";
import type { ScheduleReadEvidence } from "@/schedule/to-evidence";

export const providers = pgTable("providers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  specialty: text("specialty").notNull(),
  // Open Dental's ProvNum and operatory for this doctor. Null until mapped; the Open Dental writer refuses a null.
  odProvNum: integer("od_prov_num"),
  odOp: integer("od_op"),
});

export const appointmentSlots = pgTable("appointment_slots", {
  id: uuid("id").primaryKey().defaultRandom(),
  providerId: uuid("provider_id").notNull().references(() => providers.id),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  status: text("status", { enum: ["open", "booked"] }).notNull().default("open"),
});

export const patients = pgTable("patients", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  dob: text("dob").notNull(), // YYYY-MM-DD, synthetic
  odPatNum: integer("od_pat_num"), // the matching Open Dental PatNum we created; null until first booking
});

export const appointments = pgTable("appointments", {
  id: uuid("id").primaryKey().defaultRandom(),
  slotId: uuid("slot_id").notNull().references(() => appointmentSlots.id),
  patientId: uuid("patient_id").notNull().references(() => patients.id),
  status: text("status", { enum: ["booked", "cancelled"] }).notNull().default("booked"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  odAptNum: integer("od_apt_num"), // the Open Dental AptNum we created; null for local bookings
  odPatNum: integer("od_pat_num"), // the PatNum that row was made for; a later change to the patient's PatNum does not move it
  odTag: text("od_tag"), // the exact Note we wrote on that row, `overhear-demo:<6 hex>`
  odCallId: text("od_call_id"), // the call or chat id that booked it; a cancel or reschedule must come from the same one. Null on rows from before it existed
}, (t) => [
  // One live booking per Open Dental appointment number.
  uniqueIndex("appointments_od_apt_num_booked").on(t.odAptNum).where(sql`${t.status} = 'booked' and ${t.odAptNum} is not null`),
]);

// One row per attempt to write to Open Dental, taken before the write is sent. The daily cap and the per-call limit
// count these, so an attempt whose outcome is uncertain still counts.
export const odWriteAttempts = pgTable("od_write_attempts", {
  id: uuid("id").primaryKey().defaultRandom(),
  callId: text("call_id").notNull(),
  kind: text("kind", { enum: ["patient", "book", "reschedule", "cancel"] }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("od_write_attempts_created_at").on(t.createdAt), index("od_write_attempts_call_id").on(t.callId)]);

// What the practice schedule showed for a booking a demo call made, one row per read, so the report can be judged against
// it after the call (OVE-117). `item` is the report's schedule_read item without its seq (src/schedule/to-evidence.ts):
// it never holds the row's note. Deleted after a day with the request log (src/demo/ensure.ts).
export const scheduleReads = pgTable("schedule_reads", {
  id: uuid("id").primaryKey().defaultRandom(),
  callId: text("call_id").notNull(),
  // The seq of the tool result that carried the ref, when the read was made.
  forSeq: integer("for_seq").notNull(),
  // The id asked for (Open Dental's AptNum).
  ref: text("ref").notNull(),
  readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
  item: jsonb("item").notNull().$type<ScheduleReadEvidence>(),
}, (t) => [index("schedule_reads_call_id").on(t.callId), index("schedule_reads_read_at").on(t.readAt)]);

// Unused since the LLM grader was removed. Kept until a separate migration drops it.
export const calls = pgTable("calls", {
  id: text("id").primaryKey(), // Retell call_id
  transcript: jsonb("transcript").notNull(), // TranscriptObject
  recordingUrl: text("recording_url"),
  retellSentiment: text("retell_sentiment"),
  retellSummary: text("retell_summary"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  rawCall: jsonb("raw_call"), // the Retell call as sent with call_analysis; null until then
});

export const actionEvents = pgTable("action_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  callId: text("call_id").notNull(),
  tool: text("tool").notNull(),
  args: jsonb("args").notNull(),
  result: jsonb("result").notNull(),
  ok: boolean("ok").notNull(),
  ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  toolCallId: text("tool_call_id"), // Retell's in-flight tool_call_id; null when the request didn't carry one
});

// Unused since the LLM grader was removed. Kept until a separate migration drops it.
export const qaScores = pgTable("qa_scores", {
  callId: text("call_id").primaryKey(),
  composite: real("composite").notNull(),        // 0..100
  dimensions: jsonb("dimensions").notNull(),      // DimensionScore[]
  failureCategories: jsonb("failure_categories").notNull(), // FailureCategory[]
  judgeSource: text("judge_source", { enum: ["jev", "claude"] }).notNull(),
  summary: text("summary").notNull(),
  scoredAt: timestamp("scored_at", { withTimezone: true }).notNull().defaultNow(),
});
