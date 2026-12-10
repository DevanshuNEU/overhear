CREATE TABLE "schedule_reads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_id" text NOT NULL,
	"for_seq" integer NOT NULL,
	"ref" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	"item" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "schedule_reads_call_id" ON "schedule_reads" USING btree ("call_id");--> statement-breakpoint
CREATE INDEX "schedule_reads_read_at" ON "schedule_reads" USING btree ("read_at");