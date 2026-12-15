ALTER TABLE "login_attempts" ADD COLUMN "subject" text;--> statement-breakpoint
CREATE INDEX "login_attempts_reset_idx" ON "login_attempts" USING btree ("reset_at");--> statement-breakpoint
CREATE INDEX "login_attempts_subject_idx" ON "login_attempts" USING btree ("subject");