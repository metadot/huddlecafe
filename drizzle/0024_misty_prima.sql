CREATE TABLE `deleted_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`deleted_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `instance_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`install_id` text NOT NULL,
	`signup_policy` text DEFAULT 'invite_only' NOT NULL,
	`allowed_domains` text DEFAULT '[]' NOT NULL,
	`allowed_emails` text DEFAULT '[]' NOT NULL,
	`blocked_domains` text DEFAULT '[]' NOT NULL,
	`workspace_creation` text DEFAULT 'admins' NOT NULL,
	`signup_contact` text,
	`waitlist_url` text,
	`recreated_at` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "instance_settings_single_row" CHECK("instance_settings"."id" = 1),
	CONSTRAINT "instance_settings_signup_policy" CHECK("instance_settings"."signup_policy" IN ('invite_only', 'domains', 'open')),
	CONSTRAINT "instance_settings_workspace_creation" CHECK("instance_settings"."workspace_creation" IN ('everyone', 'admins'))
);
--> statement-breakpoint
CREATE TABLE `mail_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`to_address` text NOT NULL,
	`subject` text NOT NULL,
	`text_body` text NOT NULL,
	`html_body` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`sent_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mail_outbox_unsent` ON `mail_outbox` (`sent_at`,`created_at`);--> statement-breakpoint
CREATE TABLE `user_notices` (
	`user_id` text NOT NULL,
	`notice` text NOT NULL,
	`seen_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `notice`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `workspace_call_days` (
	`workspace_id` text NOT NULL,
	`day` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `day`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `chat_images` ADD `workspace_id` text REFERENCES workspaces(id) ON DELETE cascade;--> statement-breakpoint
CREATE INDEX `chat_images_workspace` ON `chat_images` (`workspace_id`);--> statement-breakpoint
ALTER TABLE `magic_links` ADD `invite_code` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text NOT NULL,
	`avatar_url` text,
	`status_text` text,
	`status_emoji` text,
	`status_expires_at` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`deactivated_at` integer,
	`instance_admin_source` text,
	`signup_source` text,
	`signup_workspace_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`signup_workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "users_status" CHECK("__new_users"."status" IN ('active', 'deactivated')),
	CONSTRAINT "users_instance_admin_source" CHECK("__new_users"."instance_admin_source" IS NULL OR "__new_users"."instance_admin_source" IN ('bootstrap', 'granted')),
	CONSTRAINT "users_signup_source" CHECK("__new_users"."signup_source" IS NULL OR "__new_users"."signup_source" IN ('open', 'domain', 'allowed', 'invite', 'env_admin', 'bootstrap'))
);
--> statement-breakpoint
INSERT INTO `__new_users`("id", "email", "name", "avatar_url", "status_text", "status_emoji", "status_expires_at", "status", "deactivated_at", "instance_admin_source", "signup_source", "signup_workspace_id", "created_at") SELECT "id", "email", "name", "avatar_url", "status_text", "status_emoji", "status_expires_at", 'active', NULL, NULL, NULL, NULL, "created_at" FROM `users`;--> statement-breakpoint
DROP TABLE `users`;--> statement-breakpoint
ALTER TABLE `__new_users` RENAME TO `users`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `__new_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`invite_code` text NOT NULL,
	`access_mode` text DEFAULT 'invite_only' NOT NULL,
	`theme` text DEFAULT 'tokyo-night' NOT NULL,
	`default_tenancy` text DEFAULT 'tenant' NOT NULL,
	`owner_id` text NOT NULL,
	`created_by` text,
	`default_office_id` text,
	`member_limit` integer,
	`notice_text` text,
	`notice_link_url` text,
	`notice_link_label` text,
	`rooms_closed_at` integer,
	`suspended_at` integer,
	`suspended_reason` text,
	`max_participants` integer,
	`upload_quota_mb` integer,
	`invite_signups_per_day` integer,
	`entitlement_generation` integer DEFAULT 0 NOT NULL,
	`last_active_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`default_office_id`) REFERENCES `offices`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "workspaces_limits" CHECK(("__new_workspaces"."member_limit" IS NULL OR "__new_workspaces"."member_limit" >= 1)
    AND ("__new_workspaces"."max_participants" IS NULL OR "__new_workspaces"."max_participants" >= 1)
    AND ("__new_workspaces"."upload_quota_mb" IS NULL OR "__new_workspaces"."upload_quota_mb" >= 1)
    AND ("__new_workspaces"."invite_signups_per_day" IS NULL OR "__new_workspaces"."invite_signups_per_day" >= 1)),
	CONSTRAINT "workspaces_notice_length" CHECK("__new_workspaces"."notice_text" IS NULL OR length("__new_workspaces"."notice_text") <= 140)
);
--> statement-breakpoint
INSERT INTO `__new_workspaces`("id", "name", "slug", "invite_code", "access_mode", "theme", "default_tenancy", "owner_id", "created_by", "default_office_id", "member_limit", "notice_text", "notice_link_url", "notice_link_label", "rooms_closed_at", "suspended_at", "suspended_reason", "max_participants", "upload_quota_mb", "invite_signups_per_day", "entitlement_generation", "last_active_at", "created_at") SELECT "id", "name", "slug", "invite_code", "access_mode", "theme", "default_tenancy", "owner_id", NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, "created_at" FROM `workspaces`;--> statement-breakpoint
DROP TABLE `workspaces`;--> statement-breakpoint
ALTER TABLE `__new_workspaces` RENAME TO `workspaces`;--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_slug_unique` ON `workspaces` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_invite_code_unique` ON `workspaces` (`invite_code`);