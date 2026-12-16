-- 卡包四层：季度包 / 年度总包 / 标签包 / 基础包（星尘合成）
CREATE TYPE "public"."card_pack_layer" AS ENUM('season', 'year', 'tag', 'craft');--> statement-breakpoint
CREATE TYPE "public"."card_pack_source" AS ENUM('checkin', 'watch', 'craft', 'admin');--> statement-breakpoint
CREATE TYPE "public"."card_tier" AS ENUM('N', 'R', 'SR', 'SSR', 'UR');--> statement-breakpoint
CREATE TYPE "public"."card_weight_mode" AS ENUM('sqrt', 'equal');--> statement-breakpoint
CREATE TABLE "card_pack_defs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"layer" "card_pack_layer" NOT NULL,
	"layer_weight" smallint DEFAULT 0 NOT NULL,
	"weight_mode" "card_weight_mode" DEFAULT 'sqrt' NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"title" varchar(24) NOT NULL,
	"subtitle" varchar(32) NOT NULL,
	"theme_hue" smallint DEFAULT 210 NOT NULL,
	"pattern" varchar(16) NOT NULL,
	"tier_weights" jsonb NOT NULL,
	"max_tier" "card_tier" DEFAULT 'UR' NOT NULL,
	"card_count" smallint DEFAULT 1 NOT NULL,
	"min_pool" smallint DEFAULT 5 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_pack_defs_title_unique" UNIQUE("title")
);
--> statement-breakpoint
CREATE TABLE "card_packs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"def_id" uuid NOT NULL,
	"source" "card_pack_source" NOT NULL,
	"resolved_filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"opened_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "checkins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"pack_id" uuid,
	"streak" smallint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkins_user_day_unique" UNIQUE("user_id","day")
);
--> statement-breakpoint
CREATE TABLE "pack_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"pack_id" uuid NOT NULL,
	"anime_id" uuid NOT NULL,
	"tier" "card_tier" NOT NULL,
	"is_new" boolean DEFAULT false NOT NULL,
	"ordinal" smallint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "play_positions" (
	"user_id" uuid NOT NULL,
	"video_id" uuid NOT NULL,
	"last_time" real DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "play_positions_user_id_video_id_pk" PRIMARY KEY("user_id","video_id")
);
--> statement-breakpoint
CREATE TABLE "user_cards" (
	"user_id" uuid NOT NULL,
	"anime_id" uuid NOT NULL,
	"tier" "card_tier" NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_cards_user_id_anime_id_tier_pk" PRIMARY KEY("user_id","anime_id","tier")
);
--> statement-breakpoint
CREATE TABLE "user_wallet" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"dust" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "watch_days" (
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"seconds" integer DEFAULT 0 NOT NULL,
	"checks" smallint DEFAULT 0 NOT NULL,
	"drops" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "watch_days_user_id_day_pk" PRIMARY KEY("user_id","day")
);
--> statement-breakpoint
ALTER TABLE "card_packs" ADD CONSTRAINT "card_packs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_packs" ADD CONSTRAINT "card_packs_def_id_card_pack_defs_id_fk" FOREIGN KEY ("def_id") REFERENCES "public"."card_pack_defs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkins" ADD CONSTRAINT "checkins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkins" ADD CONSTRAINT "checkins_pack_id_card_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."card_packs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_items" ADD CONSTRAINT "pack_items_pack_id_card_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."card_packs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_items" ADD CONSTRAINT "pack_items_anime_id_anime_id_fk" FOREIGN KEY ("anime_id") REFERENCES "public"."anime"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_positions" ADD CONSTRAINT "play_positions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "play_positions" ADD CONSTRAINT "play_positions_video_id_videos_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."videos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_cards" ADD CONSTRAINT "user_cards_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_cards" ADD CONSTRAINT "user_cards_anime_id_anime_id_fk" FOREIGN KEY ("anime_id") REFERENCES "public"."anime"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_wallet" ADD CONSTRAINT "user_wallet_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_days" ADD CONSTRAINT "watch_days_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_pack_defs_layer_idx" ON "card_pack_defs" USING btree ("layer","enabled");--> statement-breakpoint
CREATE INDEX "card_packs_user_opened_idx" ON "card_packs" USING btree ("user_id","opened_at");--> statement-breakpoint
CREATE INDEX "card_packs_def_acquired_idx" ON "card_packs" USING btree ("def_id","acquired_at");--> statement-breakpoint
CREATE INDEX "card_packs_user_source_idx" ON "card_packs" USING btree ("user_id","source","acquired_at");--> statement-breakpoint
CREATE INDEX "card_packs_user_unopened_idx" ON "card_packs" USING btree ("user_id","def_id") WHERE "card_packs"."opened_at" IS NULL;--> statement-breakpoint
CREATE INDEX "pack_items_pack_idx" ON "pack_items" USING btree ("pack_id");--> statement-breakpoint
CREATE INDEX "user_cards_user_idx" ON "user_cards" USING btree ("user_id");