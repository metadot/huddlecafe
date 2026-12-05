-- Whether an account counted against SIGNUP_DAILY_LIMIT, recorded when it is
-- created so that deleting its workspace or changing that workspace's cap later
-- cannot change the day's count. Accounts from before start uncounted. Plus the
-- indexes the sign-up counts and the refusal-mail cap read.
ALTER TABLE `users` ADD `signup_counted` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `users_created_at` ON `users` (`created_at`);--> statement-breakpoint
CREATE INDEX `mail_outbox_kind_created` ON `mail_outbox` (`kind`,`created_at`);