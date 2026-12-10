ALTER TABLE "appointments" ADD COLUMN "od_apt_num" integer;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "od_pat_num" integer;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "od_prov_num" integer;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "od_op" integer;