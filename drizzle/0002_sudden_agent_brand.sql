CREATE TABLE "od_write_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "od_apt_num" integer;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "od_pat_num" integer;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "od_tag" text;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "od_pat_num" integer;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "od_prov_num" integer;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "od_op" integer;--> statement-breakpoint
CREATE INDEX "od_write_attempts_created_at" ON "od_write_attempts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "od_write_attempts_call_id" ON "od_write_attempts" USING btree ("call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_od_apt_num_booked" ON "appointments" USING btree ("od_apt_num") WHERE "appointments"."status" = 'booked' and "appointments"."od_apt_num" is not null;