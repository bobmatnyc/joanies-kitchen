CREATE TABLE "user_suspensions" (
	"id" text PRIMARY KEY NOT NULL,
	"suspended_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"suspended_at" timestamp NOT NULL,
	"suspended_by" text NOT NULL,
	"lifted_at" timestamp,
	"lifted_by" text,
	"lift_reason" text,
	"google_id_hash" text,
	"email_hash" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "user_suspensions_in_force_unique" ON "user_suspensions" USING btree ("suspended_user_id") WHERE "user_suspensions"."lifted_at" is null;