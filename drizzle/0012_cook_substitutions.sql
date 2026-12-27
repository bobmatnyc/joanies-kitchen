CREATE TABLE "cook_substitutions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"ingredient" text NOT NULL,
	"ingredient_key" text NOT NULL,
	"substitute" text NOT NULL,
	"ratio" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"review_note" text,
	"reviewed_by" text,
	"reviewed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cook_substitutions" ADD CONSTRAINT "cook_substitutions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cook_substitutions_status_key_idx" ON "cook_substitutions" USING btree ("status","ingredient_key");--> statement-breakpoint
CREATE INDEX "cook_substitutions_user_id_idx" ON "cook_substitutions" USING btree ("user_id");