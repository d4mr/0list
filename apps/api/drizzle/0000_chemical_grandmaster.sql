CREATE TABLE `email_campaigns` (
	`id` text PRIMARY KEY NOT NULL,
	`waitlist_id` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`subject` text NOT NULL,
	`preheader` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`waitlist_id`) REFERENCES `waitlists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `campaign_waitlist_key_unique` ON `email_campaigns` (`waitlist_id`,`key`);--> statement-breakpoint
CREATE INDEX `campaign_waitlist_idx` ON `email_campaigns` (`waitlist_id`);--> statement-breakpoint
CREATE TABLE `email_events` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`type` text NOT NULL,
	`url` text,
	`ip_address` text,
	`user_agent` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `email_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `event_message_idx` ON `email_events` (`message_id`);--> statement-breakpoint
CREATE TABLE `email_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`waitlist_id` text NOT NULL,
	`campaign_id` text NOT NULL,
	`signup_id` text NOT NULL,
	`to_email` text NOT NULL,
	`subject` text NOT NULL,
	`status` text NOT NULL,
	`provider_message_id` text,
	`error` text,
	`sent_at` integer,
	`first_opened_at` integer,
	`open_count` integer DEFAULT 0 NOT NULL,
	`first_clicked_at` integer,
	`click_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`waitlist_id`) REFERENCES `waitlists`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`campaign_id`) REFERENCES `email_campaigns`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`signup_id`) REFERENCES `signups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_signup_campaign_unique` ON `email_messages` (`signup_id`,`campaign_id`);--> statement-breakpoint
CREATE INDEX `message_campaign_idx` ON `email_messages` (`campaign_id`);--> statement-breakpoint
CREATE INDEX `message_waitlist_idx` ON `email_messages` (`waitlist_id`);--> statement-breakpoint
CREATE TABLE `signups` (
	`id` text PRIMARY KEY NOT NULL,
	`waitlist_id` text NOT NULL,
	`email` text NOT NULL,
	`position` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`custom_data` text DEFAULT '{}',
	`referral_source` text,
	`ip_address` text,
	`user_agent` text,
	`confirmation_token` text,
	`confirmed_at` integer,
	`unsubscribed_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`waitlist_id`) REFERENCES `waitlists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `waitlist_email_unique` ON `signups` (`waitlist_id`,`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `waitlist_position_unique` ON `signups` (`waitlist_id`,`position`);--> statement-breakpoint
CREATE INDEX `status_idx` ON `signups` (`status`);--> statement-breakpoint
CREATE INDEX `confirmation_token_idx` ON `signups` (`confirmation_token`);--> statement-breakpoint
CREATE INDEX `created_at_idx` ON `signups` (`created_at`);--> statement-breakpoint
CREATE TABLE `waitlists` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`logo_url` text,
	`primary_color` text DEFAULT '#6366f1',
	`double_opt_in` integer DEFAULT true,
	`redirect_url` text,
	`reserved_positions` integer DEFAULT 0,
	`custom_fields` text DEFAULT '[]',
	`webhook_url` text,
	`email_from_name` text,
	`email_subject_confirmation` text,
	`allowed_origins` text DEFAULT '[]',
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `waitlists_slug_unique` ON `waitlists` (`slug`);