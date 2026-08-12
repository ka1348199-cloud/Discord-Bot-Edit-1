import { relations, sql } from "drizzle-orm";
import {
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

export const taskStatus = [
  "PENDING",
  "ACTIVE",
  "COMPLETED",
  "FAILED",
  "OVERDUE",
  "REJECTED",
  "CANCELLED",
] as const;

export type TaskStatus = (typeof taskStatus)[number];

export const discordSettings = pgTable("discord_settings", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id").notNull().unique(),
  receiveChannelId: text("receive_channel_id"),
  receiveMessageId: text("receive_message_id"),
  runningChannelId: text("running_channel_id"),
  runningMessageId: text("running_message_id"),
  historyChannelId: text("history_channel_id"),
  failureExpPenalty: integer("failure_exp_penalty").notNull().default(100),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const discordTasks = pgTable("discord_tasks", {
  id: serial("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  requesterId: text("requester_id").notNull(),
  requesterTag: text("requester_tag").notNull(),
  teamName: text("team_name").notNull(),
  memberIds: jsonb("member_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  memberNames: jsonb("member_names").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  title: text("title").notNull(),
  description: text("description").notNull(),
  availability: text("availability").notNull(),
  deadline: timestamp("deadline", { withTimezone: true }),
  exp: integer("exp").notNull().default(100),
  status: text("status").$type<TaskStatus>().notNull().default("PENDING"),
  ticketChannelId: text("ticket_channel_id"),
  threadId: text("thread_id"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const memberStats = pgTable(
  "discord_member_stats",
  {
    id: serial("id").primaryKey(),
    guildId: text("guild_id").notNull(),
    userId: text("user_id").notNull(),
    exp: integer("exp").notNull().default(0),
    completedCount: integer("completed_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    messageCount: integer("message_count").notNull().default(0),
    activeDays: integer("active_days").notNull().default(0),
    lastActivityDay: text("last_activity_day"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [unique("discord_member_stats_guild_user").on(table.guildId, table.userId)],
);

export const discordSettingsRelations = relations(discordSettings, ({ many }) => ({
  tasks: many(discordTasks),
}));

export const discordTasksRelations = relations(discordTasks, ({ one }) => ({
  settings: one(discordSettings, {
    fields: [discordTasks.guildId],
    references: [discordSettings.guildId],
  }),
}));

export type DiscordTask = typeof discordTasks.$inferSelect;
export type MemberStat = typeof memberStats.$inferSelect;