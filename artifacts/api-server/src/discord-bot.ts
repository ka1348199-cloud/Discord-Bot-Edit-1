import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Events,
  Guild,
  GuildMember,
  ModalBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Interaction,
  type ModalSubmitInteraction,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import path from "node:path";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  discordSettings,
  discordTasks,
  memberStats,
  type DiscordTask,
  type TaskStatus,
} from "@workspace/db";
import { logger } from "./lib/logger";

const RECEIVE_CHANNEL = "📋・nhận-nhiệm-vụ";
const RUNNING_CHANNEL = "📋・đang-thực-hiện";
const HISTORY_CHANNEL = "📜・lịch-sử-nhiệm-vụ";
const CATEGORY_NAME = "🎯 HỆ THỐNG NHIỆM VỤ";
const INACTIVITY_MS = 2 * 24 * 60 * 60 * 1000;
const MAINTENANCE_MS = 15 * 60 * 1000;
const OVERDUE_REMINDER_CHANNEL_ID = "1438566884739121293";
const TASK_ILLUSTRATION_PATH = path.resolve(__dirname, "../assets/task-illustration.gif");
const TASK_ILLUSTRATION_NAME = "task-illustration.gif";

const STATUS_LABEL: Record<TaskStatus, string> = {
  PENDING: "⏳ CHỜ ADMIN DUYỆT",
  ACTIVE: "⏳ ĐANG THỰC HIỆN",
  COMPLETED: "✅ ĐÃ HOÀN THÀNH",
  FAILED: "❌ THẤT BẠI",
  OVERDUE: "⚠️ QUÁ HẠN",
  REJECTED: "❌ ĐÃ TỪ CHỐI",
  CANCELLED: "❌ ĐÃ HỦY",
};

function taskIdFrom(customId: string): number | null {
  const value = Number(customId.split(":").pop());
  return Number.isInteger(value) && value > 0 ? value : null;
}

function dateText(value: Date | null): string {
  return value ? `<t:${Math.floor(value.getTime() / 1000)}:D>` : "Chưa đặt";
}

function cleanChannelName(value: string, fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 75);
  return cleaned || fallback;
}

function parseDeadline(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const ddmmyyyy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  const parsed = ddmmyyyy
    ? new Date(`${ddmmyyyy[3]}-${ddmmyyyy[2].padStart(2, "0")}-${ddmmyyyy[1].padStart(2, "0")}T23:59:59`)
    : new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseMemberTokens(value: string): string[] {
  return [...value.matchAll(/<@!?(\d+)>/g)].map((match) => match[1]);
}

function isStaffMember(member: GuildMember | null): boolean {
  if (!member) return false;
  if (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild) ||
    member.permissions.has(PermissionFlagsBits.ManageChannels) ||
    member.permissions.has(PermissionFlagsBits.ManageMessages)
  ) {
    return true;
  }
  return member.roles.cache.some((role) => /admin|mod|moderator/i.test(role.name));
}

function isAdminMember(member: GuildMember | null, guild: Guild): boolean {
  if (!member) return false;
  return (
    member.id === guild.ownerId ||
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.roles.cache.some((role) => /\badmin\b/i.test(role.name))
  );
}

function staffRoleIds(guild: Guild): string[] {
  return guild.roles.cache
    .filter(
      (role) =>
        role.name !== "@everyone" &&
        (role.permissions.has(PermissionFlagsBits.Administrator) ||
          role.permissions.has(PermissionFlagsBits.ManageGuild) ||
          role.permissions.has(PermissionFlagsBits.ManageChannels) ||
          role.permissions.has(PermissionFlagsBits.ManageMessages) ||
          /admin|mod|moderator/i.test(role.name)),
    )
    .map((role) => role.id);
}

async function getSettings(guildId: string) {
  const [settings] = await db
    .select()
    .from(discordSettings)
    .where(eq(discordSettings.guildId, guildId))
    .limit(1);
  return settings;
}

async function getTask(id: number): Promise<DiscordTask | undefined> {
  const [task] = await db
    .select()
    .from(discordTasks)
    .where(eq(discordTasks.id, id))
    .limit(1);
  return task;
}

async function getTasksForGuild(guildId: string, statuses?: TaskStatus[]) {
  return db
    .select()
    .from(discordTasks)
    .where(
      statuses
        ? and(eq(discordTasks.guildId, guildId), inArray(discordTasks.status, statuses))
        : eq(discordTasks.guildId, guildId),
    )
    .orderBy(desc(discordTasks.createdAt));
}

async function ensureCategory(guild: Guild) {
  const existing = guild.channels.cache.find(
    (channel) => channel.type === ChannelType.GuildCategory && channel.name === CATEGORY_NAME,
  );
  return existing ?? guild.channels.create({ name: CATEGORY_NAME, type: ChannelType.GuildCategory });
}

async function ensureTextChannel(guild: Guild, name: string, parentId: string, privateForStaff = false) {
  const existing = guild.channels.cache.find(
    (channel) => channel.type === ChannelType.GuildText && channel.name === name,
  );
  if (existing?.type === ChannelType.GuildText) return existing;
  const permissionOverwrites = privateForStaff
    ? [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        ...staffRoleIds(guild).map((id) => ({
          id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        })),
      ]
    : undefined;
  return guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parentId,
    permissionOverwrites,
  });
}

function receiveEmbed() {
  return new EmbedBuilder()
    .setColor(0x8b5cf6)
    .setTitle("🎯 NHẬN NHIỆM VỤ")
    .setDescription(
      [
        "Bạn muốn tham gia một nhiệm vụ mới?",
        "",
        "1. Bấm nút bên dưới để bắt đầu.",
        "2. Điền đầy đủ thông tin đội và thành viên.",
        "3. Bot sẽ tạo ticket riêng để Admin/Mod kiểm tra.",
        "",
        "⏳ Nhiệm vụ chỉ bắt đầu sau khi được duyệt.",
      ].join("\n"),
    )
    .setImage(`attachment://${TASK_ILLUSTRATION_NAME}`);
}

function receiveRow() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("task-apply")
      .setLabel("🎯 NHẬN NHIỆM VỤ")
      .setStyle(ButtonStyle.Primary),
  );
}

function applicationModal() {
  return new ModalBuilder()
    .setCustomId("task-application")
    .setTitle("🎯 YÊU CẦU NHẬN NHIỆM VỤ")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("member-name")
          .setLabel("Tên thành viên")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(100),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("team-name")
          .setLabel("Tên đội")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(100),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("team-members")
          .setLabel("Thành viên trong đội (mention nếu có)")
          .setPlaceholder("@ThanhVienA, @ThanhVienB")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(1000),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("task-title")
          .setLabel("Nhiệm vụ muốn nhận")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(1000),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("availability")
          .setLabel("Thời gian có thể thực hiện")
          .setPlaceholder("Ví dụ: Tối các ngày trong tuần")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(500),
      ),
    );
}

function approvalModal(id: number) {
  return new ModalBuilder()
    .setCustomId(`task-approve-form:${id}`)
    .setTitle("✅ DUYỆT NHẬN NHIỆM VỤ")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("deadline")
          .setLabel("Deadline (YYYY-MM-DD hoặc DD/MM/YYYY)")
          .setPlaceholder("Để trống = 7 ngày từ hôm nay")
          .setStyle(TextInputStyle.Short)
          .setRequired(false),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("exp")
          .setLabel("EXP trao cho đội khi hoàn thành")
          .setValue("100")
          .setStyle(TextInputStyle.Short)
          .setRequired(true),
      ),
    );
}

function ticketReviewRow(id: number) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`task-approve:${id}`)
      .setLabel("✅ DUYỆT NHẬN NHIỆM VỤ")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`task-reject:${id}`)
      .setLabel("❌ TỪ CHỐI")
      .setStyle(ButtonStyle.Danger),
  );
}

function taskActionRow(id: number) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`task-complete:${id}`)
      .setLabel("✅ HOÀN THÀNH")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`task-progress:${id}`)
      .setLabel("⚠️ BÁO CÁO TIẾN ĐỘ")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`task-cancel:${id}`)
      .setLabel("❌ HỦY NHIỆM VỤ")
      .setStyle(ButtonStyle.Danger),
  );
}

function taskEmbed(task: DiscordTask) {
  return new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle("📋 NHIỆM VỤ")
    .setDescription(
      [
        "━━━━━━━━━━━━",
        `👥 **Đội:** ${task.teamName}`,
        `👤 **Thành viên:** ${task.memberNames.join(", ")}`,
        `📝 **Nội dung:** ${task.title}`,
        `📅 **Deadline:** ${dateText(task.deadline)}`,
        `⭐ **EXP:** ${task.exp}`,
        `⏳ **Trạng thái:** ${task.status === "OVERDUE" ? "QUÁ HẠN" : "ĐANG THỰC HIỆN"}`,
        "━━━━━━━━━━━━",
      ].join("\n"),
    );
}

function progressModal(id: number) {
  return new ModalBuilder()
    .setCustomId(`task-progress-form:${id}`)
    .setTitle("⚠️ BÁO CÁO TIẾN ĐỘ")
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("progress")
          .setLabel("Nội dung báo cáo")
          .setPlaceholder("Đội đã làm gì? Còn vướng mắc nào không?")
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(2000),
      ),
    );
}

async function resolveMemberIds(guild: Guild, requesterId: string, rawMembers: string) {
  const ids = [...new Set([requesterId, ...parseMemberTokens(rawMembers)])];
  const names: string[] = [];
  for (const id of ids) {
    try {
      const member = await guild.members.fetch(id);
      names.push(member.displayName);
    } catch {
      if (id === requesterId) names.push(id);
    }
  }
  const typedNames = rawMembers
    .replace(/<@!?\d+>/g, "")
    .split(/[,;\n]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return { ids, names: [...new Set([...names, ...typedNames])] };
}

async function sendHistory(guild: Guild, task: DiscordTask, status: TaskStatus) {
  const settings = await getSettings(guild.id);
  if (!settings?.historyChannelId) return;
  const channel = await guild.channels.fetch(settings.historyChannelId);
  if (!channel || channel.type !== ChannelType.GuildText) return;
  await channel.send({
    embeds: [
      new EmbedBuilder()
        .setColor(status === "COMPLETED" ? 0x57f287 : 0xed4245)
        .setTitle(`📜 LỊCH SỬ NHIỆM VỤ #${task.id}`)
        .setDescription(
          [
            `👥 **Đội:** ${task.teamName}`,
            `📋 **Nhiệm vụ:** ${task.title}`,
            `👤 **Thành viên:** ${task.memberNames.join(", ")}`,
            `📌 **Trạng thái:** ${STATUS_LABEL[status]}`,
            `⭐ **EXP:** ${status === "COMPLETED" ? task.exp : 0}`,
          ].join("\n"),
        ),
    ],
  });
}

async function refreshRunningBoard(guild: Guild) {
  const settings = await getSettings(guild.id);
  if (!settings?.runningChannelId) return;
  const channel = await guild.channels.fetch(settings.runningChannelId);
  if (!channel || channel.type !== ChannelType.GuildText) return;
  const tasks = await getTasksForGuild(guild.id, ["ACTIVE", "OVERDUE"]);
  const description =
    tasks.length === 0
      ? "Chưa có nhiệm vụ nào đang thực hiện."
      : tasks
          .map((task) => {
            const threadLink = task.threadId
              ? `[🔗 Thread nhiệm vụ](https://discord.com/channels/${guild.id}/${task.threadId})`
              : "Thread đang tạo";
            return [
              `👥 **${task.teamName}**`,
              `📋 ${task.title}`,
              `👤 ${task.memberNames.join(", ") || "Chưa cập nhật"}`,
              `${STATUS_LABEL[task.status]}`,
              `📅 Deadline: ${dateText(task.deadline)} · ⭐ EXP: ${task.exp}`,
              threadLink,
            ].join("\n");
          })
          .join("\n\n")
          .slice(0, 5900);
  const embed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle("📋 ĐANG THỰC HIỆN NHIỆM VỤ")
    .setDescription(description)
    .setFooter({ text: "Bot tự động cập nhật danh sách này" })
    .setTimestamp();
  let message = settings.runningMessageId
    ? await channel.messages.fetch(settings.runningMessageId).catch(() => null)
    : null;
  if (message) {
    await message.edit({ embeds: [embed] });
  } else {
    message = await channel.send({ embeds: [embed] });
    await db
      .update(discordSettings)
      .set({ runningMessageId: message.id, updatedAt: new Date() })
      .where(eq(discordSettings.guildId, guild.id));
  }
}

async function createTicket(guild: Guild, task: DiscordTask) {
  const settings = await getSettings(guild.id);
  if (!settings?.receiveChannelId) {
    throw new Error("Kênh nhận nhiệm vụ chưa được cấu hình.");
  }
  const parent = await guild.channels.fetch(settings.receiveChannelId);
  if (!parent || parent.type !== ChannelType.GuildText) {
    throw new Error("Kênh nhận nhiệm vụ không tồn tại hoặc không phải kênh text.");
  }
  const thread = await parent.threads.create({
    name: `ticket-${cleanChannelName(task.teamName, `task-${task.id}`)}`.slice(0, 100),
    type: ChannelType.PrivateThread,
    autoArchiveDuration: 10080,
    invitable: false,
    reason: `Ticket nhận nhiệm vụ #${task.id}`,
  });
  for (const memberId of task.memberIds) {
    await thread.members.add(memberId).catch(() => undefined);
  }
  const teamMentions = [...new Set(task.memberIds)].map((memberId) => `<@${memberId}>`).join(" ");
  const staffMentions = "<@&1438810610283577374>";
  await thread.send({
    content: [teamMentions || `<@${task.requesterId}>`, staffMentions].filter(Boolean).join(" "),
    embeds: [
      new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("🎯 YÊU CẦU NHẬN NHIỆM VỤ")
        .setDescription(
          [
            `👤 **Tên thành viên:** ${task.requesterTag}`,
            `👥 **Tên đội:** ${task.teamName}`,
            `👤 **Thành viên trong đội:** ${task.memberNames.join(", ")}`,
            `📋 **Nhiệm vụ muốn nhận:** ${task.title}`,
            `📅 **Thời gian có thể thực hiện:** ${task.availability}`,
            "",
            "⏳ **CHỜ ADMIN DUYỆT**",
          ].join("\n"),
        ),
    ],
    components: [ticketReviewRow(task.id)],
  });
  await db
    .update(discordTasks)
    .set({ ticketChannelId: thread.id, updatedAt: new Date() })
    .where(eq(discordTasks.id, task.id));
}

async function closeTicket(guild: Guild, task: DiscordTask, message: string) {
  if (!task.ticketChannelId) return;
  const channel = await guild.channels.fetch(task.ticketChannelId).catch(() => null);
  if (!channel || !(channel.type === ChannelType.GuildText || channel.isThread())) return;
  await channel.send({ content: message }).catch(() => undefined);
  setTimeout(() => void channel.delete("Ticket đã được xử lý").catch(() => undefined), 5000);
}

async function createTaskThread(guild: Guild, task: DiscordTask) {
  const settings = await getSettings(guild.id);
  if (!settings?.runningChannelId) throw new Error("Kênh đang thực hiện chưa được cấu hình.");
  const channel = await guild.channels.fetch(settings.runningChannelId);
  if (!channel || channel.type !== ChannelType.GuildText) throw new Error("Kênh đang thực hiện không tồn tại.");
  const thread = await channel.threads.create({
    name: `🏃・nv-${cleanChannelName(task.title, `task-${task.id}`)}`.slice(0, 100),
    autoArchiveDuration: 10080,
    type: ChannelType.PrivateThread,
    invitable: false,
    reason: `Nhiệm vụ #${task.id} được duyệt`,
  });
  for (const memberId of task.memberIds) {
    await thread.members.add(memberId).catch(() => undefined);
  }
  await thread.send({
    embeds: [taskEmbed(task)],
    components: [taskActionRow(task.id)],
  });
  await db
    .update(discordTasks)
    .set({ threadId: thread.id, lastActivityAt: new Date(), updatedAt: new Date() })
    .where(eq(discordTasks.id, task.id));
  return thread;
}

async function refreshTaskThread(guild: Guild, task: DiscordTask) {
  if (!task.threadId) return;
  const channel = await guild.channels.fetch(task.threadId).catch(() => null);
  if (!channel?.isThread()) return;
  const messages = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  if (!messages) return;
  const botId = guild.client.user?.id;
  const taskMessage = messages.find(
    (message) => message.author.id === botId && message.embeds[0]?.title === "📋 NHIỆM VỤ",
  );
  if (taskMessage) {
    await taskMessage.edit({ embeds: [taskEmbed(task)] }).catch(() => undefined);
  }
}

async function awardCompletion(task: DiscordTask) {
  for (const userId of task.memberIds) {
    const [existing] = await db
      .select()
      .from(memberStats)
      .where(and(eq(memberStats.guildId, task.guildId), eq(memberStats.userId, userId)))
      .limit(1);
    if (!existing) {
      await db.insert(memberStats).values({
        guildId: task.guildId,
        userId,
        exp: task.exp,
        completedCount: 1,
      });
    } else {
      await db
        .update(memberStats)
        .set({
          exp: sql`${memberStats.exp} + ${task.exp}`,
          completedCount: sql`${memberStats.completedCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(memberStats.id, existing.id));
    }
  }
}

async function completeTask(guild: Guild, task: DiscordTask, actor: string) {
  if (!["ACTIVE", "OVERDUE"].includes(task.status)) return false;
  await db
    .update(discordTasks)
    .set({ status: "COMPLETED", completedAt: new Date(), updatedAt: new Date() })
    .where(eq(discordTasks.id, task.id));
  await awardCompletion(task);
  const thread = task.threadId ? await guild.channels.fetch(task.threadId).catch(() => null) : null;
  if (thread?.isThread()) {
    await thread.send(`✅ Nhiệm vụ đã được Admin/Mod <@${actor}> xác nhận **ĐÃ HOÀN THÀNH**!`).catch(
      () => undefined,
    );
    await thread.delete("Nhiệm vụ đã hoàn thành").catch(() => undefined);
  }
  const updated = (await getTask(task.id)) ?? task;
  await sendHistory(guild, updated, "COMPLETED");
  await refreshRunningBoard(guild);
  return true;
}

async function finishTask(guild: Guild, task: DiscordTask, status: "FAILED" | "CANCELLED") {
  const settings = status === "FAILED" ? await getSettings(guild.id) : null;
  const failureExpPenalty = Math.min(Math.max(settings?.failureExpPenalty ?? 100, 100), 1000);
  await db
    .update(discordTasks)
    .set({ status, updatedAt: new Date() })
    .where(eq(discordTasks.id, task.id));
  if (status === "FAILED") {
    for (const userId of task.memberIds) {
      const [existing] = await db
        .select()
        .from(memberStats)
        .where(and(eq(memberStats.guildId, task.guildId), eq(memberStats.userId, userId)))
        .limit(1);
      if (!existing) {
        await db.insert(memberStats).values({
          guildId: task.guildId,
          userId,
          exp: 0,
          failedCount: 1,
        });
      } else {
        await db
          .update(memberStats)
          .set({
            exp: sql`GREATEST(${memberStats.exp} - ${failureExpPenalty}, 0)`,
            failedCount: sql`${memberStats.failedCount} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(memberStats.id, existing.id));
      }
    }
  }
  const thread = task.threadId ? await guild.channels.fetch(task.threadId).catch(() => null) : null;
  if (thread?.isThread()) {
    await thread
      .send(
        status === "FAILED"
          ? `❌ Nhiệm vụ thất bại do đội không có hoạt động hợp lệ trong 2 ngày. Đã trừ **${failureExpPenalty} EXP** cho mỗi thành viên.`
          : "❌ Nhiệm vụ đã bị hủy bởi Admin/Mod.",
      )
      .catch(() => undefined);
    if (status === "FAILED") {
      await thread.delete("Nhiệm vụ đã thất bại").catch(() => undefined);
    } else {
      await thread.setArchived(true).catch(() => undefined);
    }
  }
  await sendHistory(guild, { ...(await getTask(task.id) ?? task), status }, status);
  await refreshRunningBoard(guild);
}

async function recordMemberActivity(guildId: string, userId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const [existing] = await db
    .select()
    .from(memberStats)
    .where(and(eq(memberStats.guildId, guildId), eq(memberStats.userId, userId)))
    .limit(1);
  if (!existing) {
    await db.insert(memberStats).values({
      guildId,
      userId,
      messageCount: 1,
      activeDays: 1,
      lastActivityDay: today,
    });
    return;
  }
  await db
    .update(memberStats)
    .set({
      messageCount: sql`${memberStats.messageCount} + 1`,
      activeDays: existing.lastActivityDay === today ? existing.activeDays : sql`${memberStats.activeDays} + 1`,
      lastActivityDay: today,
      updatedAt: new Date(),
    })
    .where(eq(memberStats.id, existing.id));
}

async function runMaintenance(client: Client) {
  for (const guild of client.guilds.cache.values()) {
    const tasks = await getTasksForGuild(guild.id, ["ACTIVE", "OVERDUE"]);
    const now = Date.now();
    for (const task of tasks) {
      if (
        task.status === "ACTIVE" &&
        task.approvedAt &&
        now - task.approvedAt.getTime() >= INACTIVITY_MS &&
        (!task.lastActivityAt || now - task.lastActivityAt.getTime() >= INACTIVITY_MS)
      ) {
        await finishTask(guild, task, "FAILED");
        const systemChannel = guild.systemChannel;
        if (systemChannel?.isTextBased()) {
          await systemChannel
            .send(`❌ Nhiệm vụ #${task.id} của đội **${task.teamName}** đã thất bại do không hoạt động trong 2 ngày.`)
            .catch(() => undefined);
        }
        continue;
      }
      if (task.status === "ACTIVE" && task.deadline && task.deadline.getTime() < now) {
        await db
          .update(discordTasks)
          .set({ status: "OVERDUE", updatedAt: new Date() })
          .where(eq(discordTasks.id, task.id));
        const thread = task.threadId ? await guild.channels.fetch(task.threadId).catch(() => null) : null;
        if (thread?.isThread()) {
          await thread.send(`⚠️ Nhiệm vụ #${task.id} đã **QUÁ HẠN**. Admin/Mod cần kiểm tra.`).catch(() => undefined);
        }
        const reminderChannel = await guild.channels.fetch(OVERDUE_REMINDER_CHANNEL_ID).catch(() => null);
        if (reminderChannel?.isTextBased()) {
          await reminderChannel
            .send(`⚠️ Nhiệm vụ #${task.id} của đội **${task.teamName}** đã quá deadline.`)
            .catch(() => undefined);
        }
      }
    }
    await refreshRunningBoard(guild);
  }
}

async function ensureGuildSetup(guild: Guild) {
  const category = await ensureCategory(guild);
  const receive = await ensureTextChannel(guild, RECEIVE_CHANNEL, category.id);
  const running = await ensureTextChannel(guild, RUNNING_CHANNEL, category.id);
  const history = await ensureTextChannel(guild, HISTORY_CHANNEL, category.id);
  await history.permissionOverwrites
    .edit(guild.roles.everyone.id, {
      ViewChannel: true,
      ReadMessageHistory: true,
      SendMessages: false,
    })
    .catch(() => undefined);
  for (const roleId of staffRoleIds(guild)) {
    await history.permissionOverwrites
      .edit(roleId, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
      })
      .catch(() => undefined);
  }
  if (guild.client.user) {
    await history.permissionOverwrites
      .edit(guild.client.user.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        EmbedLinks: true,
      })
      .catch(() => undefined);
  }
  for (const roleId of staffRoleIds(guild)) {
    await running.permissionOverwrites
      .edit(roleId, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        ManageThreads: true,
      })
      .catch(() => undefined);
  }
  const [settings] = await db
    .insert(discordSettings)
    .values({
      guildId: guild.id,
      receiveChannelId: receive.id,
      runningChannelId: running.id,
      historyChannelId: history.id,
    })
    .onConflictDoUpdate({
      target: discordSettings.guildId,
      set: {
        receiveChannelId: receive.id,
        runningChannelId: running.id,
        historyChannelId: history.id,
        updatedAt: new Date(),
      },
    })
    .returning();
  const existingMessage = settings.receiveMessageId
    ? await receive.messages.fetch(settings.receiveMessageId).catch(() => null)
    : null;
  if (existingMessage) {
    await existingMessage.edit({
      embeds: [receiveEmbed()],
      components: [receiveRow()],
      files: [new AttachmentBuilder(TASK_ILLUSTRATION_PATH, { name: TASK_ILLUSTRATION_NAME })],
    });
  } else {
    const message = await receive.send({
      embeds: [receiveEmbed()],
      components: [receiveRow()],
      files: [new AttachmentBuilder(TASK_ILLUSTRATION_PATH, { name: TASK_ILLUSTRATION_NAME })],
    });
    await db
      .update(discordSettings)
      .set({ receiveMessageId: message.id, updatedAt: new Date() })
      .where(eq(discordSettings.guildId, guild.id));
  }
  await refreshRunningBoard(guild);
  logger.info(
    {
      guildId: guild.id,
      receiveChannel: receive.name,
      runningChannel: running.name,
      historyChannel: history.name,
    },
    "Discord task channels ready",
  );
}

function commandDefinitions() {
  return [
    new SlashCommandBuilder().setName("exp").setDescription("Xem EXP và cấp bậc"),
    new SlashCommandBuilder().setName("rank").setDescription("Xem cấp bậc"),
    new SlashCommandBuilder().setName("mytask").setDescription("Xem nhiệm vụ đang thực hiện"),
    new SlashCommandBuilder().setName("tasks").setDescription("Xem lịch sử nhiệm vụ"),
    new SlashCommandBuilder()
      .setName("assign")
      .setDescription("Admin tạo/giao nhiệm vụ")
      .addStringOption((option) => option.setName("title").setDescription("Tên nhiệm vụ").setRequired(true))
      .addStringOption((option) => option.setName("team").setDescription("Tên đội").setRequired(true))
      .addStringOption((option) => option.setName("members").setDescription("Thành viên (mention)").setRequired(true))
      .addStringOption((option) => option.setName("description").setDescription("Nội dung nhiệm vụ").setRequired(true))
      .addStringOption((option) => option.setName("deadline").setDescription("Deadline").setRequired(true))
      .addIntegerOption((option) => option.setName("exp").setDescription("EXP").setMinValue(1).setRequired(true)),
    new SlashCommandBuilder().setName("tasks-admin").setDescription("Xem toàn bộ nhiệm vụ"),
    new SlashCommandBuilder()
      .setName("task-info")
      .setDescription("Xem chi tiết nhiệm vụ")
      .addIntegerOption((option) => option.setName("id").setDescription("Mã nhiệm vụ").setRequired(true)),
    new SlashCommandBuilder()
      .setName("task-edit")
      .setDescription("Chỉnh sửa EXP thưởng của nhiệm vụ")
      .addIntegerOption((option) => option.setName("id").setDescription("Mã nhiệm vụ").setRequired(true))
      .addIntegerOption((option) => option.setName("exp").setDescription("EXP thưởng mới").setMinValue(1).setRequired(true)),
    new SlashCommandBuilder()
      .setName("task-settings")
      .setDescription("Admin cài đặt EXP bị trừ khi nhiệm vụ thất bại")
      .addIntegerOption((option) =>
        option
          .setName("failed-exp")
          .setDescription("Số EXP bị trừ, từ 100 đến 1000")
          .setMinValue(100)
          .setMaxValue(1000)
          .setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName("leaderboard")
      .setDescription("Admin xem bảng xếp hạng EXP toàn bộ thành viên")
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator.toString())
      .addIntegerOption((option) =>
        option.setName("page").setDescription("Trang muốn xem").setMinValue(1).setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("task-cancel")
      .setDescription("Hủy nhiệm vụ")
      .addIntegerOption((option) => option.setName("id").setDescription("Mã nhiệm vụ").setRequired(true)),
    new SlashCommandBuilder()
      .setName("addexp")
      .setDescription("Admin/Mod cộng EXP cho thành viên được tag")
      .addUserOption((option) => option.setName("user").setDescription("Thành viên được cộng EXP").setRequired(true))
      .addIntegerOption((option) =>
        option.setName("amount").setDescription("Số EXP muốn cộng").setMinValue(1).setRequired(true),
      )
      .addStringOption((option) =>
        option.setName("reason").setDescription("Lý do cộng EXP (tùy chọn)").setRequired(false),
      ),
  ].map((command) => command.toJSON());
}

async function handleCommand(interaction: ChatInputCommandInteraction) {
  if (!interaction.guild || !interaction.member || typeof interaction.member === "string") return;
  const guild = interaction.guild;
  const userId = interaction.user.id;
  if (interaction.commandName === "leaderboard" && !isAdminMember(interaction.member as GuildMember, guild)) {
    await interaction.reply({ content: "Chỉ Admin mới được sử dụng lệnh bảng xếp hạng.", ephemeral: true });
    return;
  }
  await interaction.deferReply({ ephemeral: interaction.commandName !== "leaderboard" });
  const stats = await db
    .select()
    .from(memberStats)
    .where(and(eq(memberStats.guildId, guild.id), eq(memberStats.userId, userId)))
    .limit(1);
  const stat = stats[0] ?? { exp: 0, completedCount: 0, failedCount: 0, messageCount: 0, activeDays: 0 };
  const level = Math.floor(stat.exp / 500) + 1;
  if (interaction.commandName === "exp" || interaction.commandName === "rank") {
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xf1c40f)
          .setTitle(interaction.commandName === "exp" ? "⭐ THỐNG KÊ EXP" : "🏆 CẤP BẬC")
          .setDescription(
            [
              `👤 **Thành viên:** ${interaction.user}`,
              `⭐ **EXP:** ${stat.exp}`,
              `🏆 **Cấp bậc:** Cấp ${level}`,
              `📋 **Đã hoàn thành:** ${stat.completedCount}`,
              `❌ **Thất bại:** ${stat.failedCount}`,
              `💬 **Tin nhắn:** ${stat.messageCount}`,
              `📅 **Ngày hoạt động:** ${stat.activeDays}`,
              `📈 **Mốc tiếp theo:** ${level * 500} EXP`,
            ].join("\n"),
          ),
      ],
    });
    return;
  }
  if (interaction.commandName === "mytask") {
    const tasks = await getTasksForGuild(guild.id, ["ACTIVE", "OVERDUE"]);
    const mine = tasks.filter((task) => task.memberIds.includes(userId));
    await interaction.editReply({
      content: mine.length
        ? mine.map((task) => `#${task.id} · ${task.title} · ${STATUS_LABEL[task.status]} · ${dateText(task.deadline)}`).join("\n")
        : "Bạn không có nhiệm vụ đang thực hiện.",
    });
    return;
  }
  if (interaction.commandName === "tasks") {
    const tasks = (await getTasksForGuild(guild.id)).filter((task) => task.memberIds.includes(userId)).slice(0, 15);
    await interaction.editReply({
      content: tasks.length
        ? tasks.map((task) => `#${task.id} · ${task.title} · ${STATUS_LABEL[task.status]}`).join("\n")
        : "Bạn chưa có lịch sử nhiệm vụ.",
    });
    return;
  }
  if (interaction.commandName === "leaderboard") {
    const member = interaction.member as GuildMember;
    if (!isAdminMember(member, guild)) {
      await interaction.editReply({ content: "Chỉ Admin mới được xem bảng xếp hạng." });
      return;
    }
    const pageSize = 20;
    const page = interaction.options.getInteger("page") ?? 1;
    const [guildMembers, stats] = await Promise.all([
      guild.members.fetch(),
      db.select().from(memberStats).where(eq(memberStats.guildId, guild.id)),
    ]);
    const statsByUserId = new Map(stats.map((stat) => [stat.userId, stat]));
    const ranking = guildMembers
      .filter((member) => !member.user.bot)
      .map((member) => {
        const stat = statsByUserId.get(member.id);
        return {
          member,
          exp: stat?.exp ?? 0,
          completedCount: stat?.completedCount ?? 0,
          failedCount: stat?.failedCount ?? 0,
        };
      })
      .sort(
        (left, right) =>
          right.exp - left.exp ||
          right.completedCount - left.completedCount ||
          left.member.displayName.localeCompare(right.member.displayName, "vi"),
      );
    const totalPages = Math.max(1, Math.ceil(ranking.length / pageSize));
    if (page > totalPages) {
      await interaction.editReply({ content: `Trang không hợp lệ. Bảng xếp hạng có ${totalPages} trang.` });
      return;
    }
    const offset = (page - 1) * pageSize;
    const rows = ranking.slice(offset, offset + pageSize);
    const medal = (rank: number) => (rank === 1 ? "🥇" : rank === 2 ? "🥈" : rank === 3 ? "🥉" : `**${rank}.**`);
    const updatedAt = Math.floor(Date.now() / 1000);
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xf1c40f)
          .setTitle("BẢNG XẾP HẠNG EXP")
          .setDescription(
            rows.length
              ? rows
                  .map(
                    ({ member, exp, completedCount, failedCount }, index) =>
                      `${medal(offset + index + 1)} ${member} · **${exp} EXP** · Cấp ${Math.floor(exp / 500) + 1} · Hoàn thành: ${completedCount} lần · Thất bại: ${failedCount} lần`,
                  )
                  .join("\n")
              : "Chưa có thành viên nào.",
          )
          .setFooter({
            text: `Trang ${page}/${totalPages} · Tổng ${ranking.length} thành viên · Cập nhật:`,
          })
          .addFields({
            name: "Thời gian cập nhật",
            value: `<t:${updatedAt}:F>`,
            inline: false,
          })
          .setTimestamp(),
      ],
    });
    return;
  }
  if (!isStaffMember(interaction.member as GuildMember)) {
    await interaction.editReply({ content: "Bạn cần quyền Admin/Mod để dùng lệnh này." });
    return;
  }
  if (interaction.commandName === "task-settings") {
    if (!isAdminMember(interaction.member as GuildMember, guild)) {
      await interaction.editReply({ content: "Chỉ Admin mới được thay đổi cài đặt EXP." });
      return;
    }
    const failureExpPenalty = interaction.options.getInteger("failed-exp", true);
    await db
      .update(discordSettings)
      .set({ failureExpPenalty, updatedAt: new Date() })
      .where(eq(discordSettings.guildId, guild.id));
    await interaction.editReply({
      content: `Đã cài đặt: nhiệm vụ thất bại sẽ trừ **${failureExpPenalty} EXP** cho mỗi thành viên.`,
    });
    return;
  }
  if (interaction.commandName === "assign") {
    const title = interaction.options.getString("title", true);
    const teamName = interaction.options.getString("team", true);
    const rawMembers = interaction.options.getString("members", true);
    const description = interaction.options.getString("description", true);
    const deadline = parseDeadline(interaction.options.getString("deadline", true));
    const exp = interaction.options.getInteger("exp", true);
    if (!deadline || !exp) {
      await interaction.editReply({ content: "Deadline không hợp lệ." });
      return;
    }
    const { ids, names } = await resolveMemberIds(guild, interaction.user.id, rawMembers);
    const now = new Date();
    const [task] = await db
      .insert(discordTasks)
      .values({
        guildId: guild.id,
        requesterId: interaction.user.id,
        requesterTag: interaction.user.tag,
        teamName,
        memberIds: ids,
        memberNames: names,
        title,
        description,
        availability: "Giao trực tiếp bởi Admin/Mod",
        deadline,
        exp,
        status: "ACTIVE",
        approvedAt: now,
        lastActivityAt: now,
      })
      .returning();
    await createTaskThread(guild, task);
    await refreshRunningBoard(guild);
    await interaction.editReply({ content: `Đã giao nhiệm vụ #${task.id} và tạo thread thực hiện.` });
    return;
  }
  if (interaction.commandName === "tasks-admin") {
    const tasks = (await getTasksForGuild(guild.id)).slice(0, 25);
    await interaction.editReply({
      content: tasks.length
        ? tasks.map((task) => `#${task.id} · ${task.teamName} · ${task.title} · ${STATUS_LABEL[task.status]}`).join("\n")
        : "Chưa có nhiệm vụ nào.",
    });
    return;
  }
  const id = interaction.options.getInteger("id");
  if (interaction.commandName === "task-edit" && id) {
    const task = await getTask(id);
    if (!task || task.guildId !== guild.id) {
      await interaction.editReply({ content: "Không tìm thấy nhiệm vụ." });
      return;
    }
    const exp = interaction.options.getInteger("exp", true);
    await db
      .update(discordTasks)
      .set({ exp, updatedAt: new Date() })
      .where(eq(discordTasks.id, id));
    const updatedTask = (await getTask(id)) ?? { ...task, exp };
    await refreshTaskThread(guild, updatedTask);
    await refreshRunningBoard(guild);
    await interaction.editReply({
      content: `Đã cập nhật nhiệm vụ #${id}. EXP thưởng mới: **${exp} EXP**.`,
    });
    return;
  }
  if (interaction.commandName === "task-info" && id) {
    const task = await getTask(id);
    if (!task || task.guildId !== guild.id) {
      await interaction.editReply({ content: "Không tìm thấy nhiệm vụ." });
      return;
    }
    await interaction.editReply({
      embeds: [
        new EmbedBuilder().setTitle(`📋 NHIỆM VỤ #${task.id}`).setDescription(
          [
            `👥 Đội: ${task.teamName}`,
            `👤 Thành viên: ${task.memberNames.join(", ")}`,
            `📝 Nội dung: ${task.description}`,
            `📌 Trạng thái: ${STATUS_LABEL[task.status]}`,
            `📅 Deadline: ${dateText(task.deadline)}`,
            `⭐ EXP: ${task.exp}`,
            `🕒 Hoạt động cuối: ${task.lastActivityAt ? `<t:${Math.floor(task.lastActivityAt.getTime() / 1000)}:R>` : "Chưa có"}`,
          ].join("\n"),
        ),
      ],
    });
    return;
  }
  if (interaction.commandName === "task-cancel" && id) {
    const task = await getTask(id);
    if (!task || task.guildId !== guild.id) {
      await interaction.editReply({ content: "Không tìm thấy nhiệm vụ." });
      return;
    }
    await finishTask(guild, task, "CANCELLED");
    await interaction.editReply({ content: `Đã hủy nhiệm vụ #${id}.` });
    return;
  }
  if (interaction.commandName === "addexp") {
    const targetUser = interaction.options.getUser("user", true);
    const amount = interaction.options.getInteger("amount", true);
    const reason = interaction.options.getString("reason") ?? "Không có lý do";
    if (targetUser.bot) {
      await interaction.editReply({ content: "Không thể cộng EXP cho bot." });
      return;
    }
    const [existing] = await db
      .select()
      .from(memberStats)
      .where(and(eq(memberStats.guildId, guild.id), eq(memberStats.userId, targetUser.id)))
      .limit(1);
    if (!existing) {
      await db.insert(memberStats).values({
        guildId: guild.id,
        userId: targetUser.id,
        exp: amount,
      });
    } else {
      await db
        .update(memberStats)
        .set({
          exp: sql`${memberStats.exp} + ${amount}`,
          updatedAt: new Date(),
        })
        .where(eq(memberStats.id, existing.id));
    }
    const newExp = existing ? existing.exp + amount : amount;
    const newLevel = Math.floor(newExp / 500) + 1;
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(0x57f287)
          .setTitle("⭐ CỘNG EXP THÀNH CÔNG")
          .setDescription(
            [
              `👤 **Thành viên:** ${targetUser}`,
              `➕ **EXP được cộng:** +${amount}`,
              `⭐ **Tổng EXP hiện tại:** ${newExp}`,
              `🏆 **Cấp bậc:** Cấp ${newLevel}`,
              `📝 **Lý do:** ${reason}`,
              `👮 **Bởi:** ${interaction.user}`,
            ].join("\n"),
          ),
      ],
    });
    return;
  }
}

async function handleButton(interaction: ButtonInteraction) {
  if (!interaction.guild) return;
  const guild = interaction.guild;
  if (interaction.customId === "task-apply") {
    await interaction.showModal(applicationModal());
    return;
  }
  const id = taskIdFrom(interaction.customId);
  if (!id) return;
  const member = interaction.member instanceof GuildMember ? interaction.member : null;
  if (interaction.customId.startsWith("task-approve:")) {
    if (!isStaffMember(member)) {
      await interaction.reply({ content: "Chỉ Admin/Mod được duyệt nhiệm vụ.", ephemeral: true });
      return;
    }
    await interaction.showModal(approvalModal(id));
    return;
  }
  if (interaction.customId.startsWith("task-progress:")) {
    if (!member) {
      await interaction.reply({ content: "Không xác định được thành viên.", ephemeral: true });
      return;
    }
    await interaction.showModal(progressModal(id));
    return;
  }

  await interaction.deferReply({ ephemeral: true });
  const task = await getTask(id);
  if (!task || task.guildId !== guild.id) {
    await interaction.editReply({ content: "Nhiệm vụ không tồn tại." });
    return;
  }
  if (interaction.customId.startsWith("task-reject:")) {
    if (!isStaffMember(member)) {
      await interaction.editReply({ content: "Chỉ Admin/Mod được từ chối nhiệm vụ." });
      return;
    }
    await db.update(discordTasks).set({ status: "REJECTED", updatedAt: new Date() }).where(eq(discordTasks.id, id));
    await interaction.editReply({ content: "Đã từ chối và thông báo cho member." });
    await closeTicket(guild, task, `❌ <@${task.requesterId}> Yêu cầu nhận nhiệm vụ đã bị từ chối.`);
    await sendHistory(guild, { ...task, status: "REJECTED" }, "REJECTED");
    return;
  }
  if (interaction.customId.startsWith("task-complete:")) {
    if (!isStaffMember(member)) {
      await interaction.editReply({ content: "Chỉ Admin/Mod được xác nhận hoàn thành." });
      return;
    }
    const done = await completeTask(guild, task, interaction.user.id);
    await interaction.editReply({ content: done ? "Đã xác nhận hoàn thành và cộng EXP." : "Nhiệm vụ không còn ở trạng thái có thể hoàn thành." });
    return;
  }
  if (interaction.customId.startsWith("task-cancel:")) {
    if (!isStaffMember(member)) {
      await interaction.editReply({ content: "Chỉ Admin/Mod được hủy nhiệm vụ." });
      return;
    }
    await finishTask(guild, task, "CANCELLED");
    await interaction.editReply({ content: "Đã hủy nhiệm vụ." });
  }
}

async function handleModal(interaction: ModalSubmitInteraction) {
  if (!interaction.guild) return;
  const guild = interaction.guild;
  await interaction.deferReply({ ephemeral: true });
  if (interaction.customId === "task-application") {
    const member = await guild.members.fetch(interaction.user.id);
    const rawMembers = interaction.fields.getTextInputValue("team-members");
    const { ids, names } = await resolveMemberIds(guild, interaction.user.id, rawMembers);
    const [task] = await db
      .insert(discordTasks)
      .values({
        guildId: guild.id,
        requesterId: interaction.user.id,
        requesterTag: member.user.tag,
        teamName: interaction.fields.getTextInputValue("team-name"),
        memberIds: ids,
        memberNames: names,
        title: interaction.fields.getTextInputValue("task-title"),
        description: interaction.fields.getTextInputValue("task-title"),
        availability: interaction.fields.getTextInputValue("availability"),
        status: "PENDING",
      })
      .returning();
    await createTicket(guild, task);
    await interaction.editReply({ content: `Đã tạo ticket nhận nhiệm vụ #${task.id}. Admin/Mod sẽ kiểm tra và phản hồi.` });
    return;
  }
  const id = taskIdFrom(interaction.customId);
  if (!id) return;
  const task = await getTask(id);
  if (!task || task.guildId !== guild.id) return;
  if (interaction.customId.startsWith("task-approve-form:")) {
    const member = interaction.member instanceof GuildMember ? interaction.member : null;
    if (!isStaffMember(member)) {
      await interaction.editReply({ content: "Chỉ Admin/Mod được duyệt nhiệm vụ." });
      return;
    }
    const deadline = parseDeadline(interaction.fields.getTextInputValue("deadline"));
    const exp = Number(interaction.fields.getTextInputValue("exp"));
    if (!deadline || !Number.isInteger(exp) || exp < 1) {
      await interaction.editReply({ content: "Deadline hoặc EXP không hợp lệ." });
      return;
    }
    const approvedAt = new Date();
    await db
      .update(discordTasks)
      .set({ status: "ACTIVE", approvedAt, lastActivityAt: approvedAt, deadline, exp, updatedAt: approvedAt })
      .where(eq(discordTasks.id, id));
    const approvedTask = (await getTask(id)) ?? task;
    await createTaskThread(guild, approvedTask);
    await interaction.editReply({ content: "Đã duyệt, tạo thread nhiệm vụ và đóng ticket." });
    await closeTicket(guild, approvedTask, `✅ <@${approvedTask.requesterId}> Nhiệm vụ đã được Admin duyệt!`);
    await refreshRunningBoard(guild);
    return;
  }
  if (interaction.customId.startsWith("task-progress-form:")) {
    if (!task.memberIds.includes(interaction.user.id)) {
      const member = interaction.member instanceof GuildMember ? interaction.member : null;
      if (!isStaffMember(member)) {
        await interaction.editReply({ content: "Bạn không thuộc đội nhiệm vụ này." });
        return;
      }
    }
    const progress = interaction.fields.getTextInputValue("progress");
    await db
      .update(discordTasks)
      .set({ lastActivityAt: new Date(), updatedAt: new Date() })
      .where(eq(discordTasks.id, id));
    const thread = task.threadId ? await guild.channels.fetch(task.threadId).catch(() => null) : null;
    if (thread?.isThread()) {
      await thread.send(`⚠️ **Báo cáo tiến độ từ ${interaction.user}:**\n${progress}`).catch(() => undefined);
    }
    await interaction.editReply({ content: "Đã ghi nhận báo cáo và cập nhật hoạt động của đội." });
  }
}

async function handleInteraction(interaction: Interaction) {
  try {
    if (interaction.isChatInputCommand()) await handleCommand(interaction);
    else if (interaction.isButton()) await handleButton(interaction);
    else if (interaction.isModalSubmit()) await handleModal(interaction);
  } catch (error) {
    logger.error({ err: error }, "Discord interaction failed");
    if (interaction.isRepliable()) {
      if (interaction.deferred) {
        await interaction.editReply({ content: "Đã xảy ra lỗi khi xử lý yêu cầu." }).catch(() => undefined);
      } else if (!interaction.replied) {
        await interaction.reply({ content: "Đã xảy ra lỗi khi xử lý yêu cầu.", ephemeral: true }).catch(() => undefined);
      }
    }
  }
}

async function registerCommands(guild: Guild) {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_BOT_TOKEN ?? "");
  await rest.put(Routes.applicationGuildCommands(guild.client.user?.id ?? "", guild.id), {
    body: commandDefinitions(),
  });
}

export async function startDiscordBot() {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    logger.warn("DISCORD_BOT_TOKEN chưa được cấu hình; bỏ qua Discord bot.");
    return;
  }
  const client = new Client({
    intents: [
      "Guilds",
      "GuildMembers",
      "GuildMessages",
      "MessageContent",
    ],
  });
  client.once(Events.ClientReady, async (readyClient) => {
    logger.info({ user: readyClient.user.tag, guilds: readyClient.guilds.cache.size }, "Discord bot đã đăng nhập");
    for (const guild of readyClient.guilds.cache.values()) {
      try {
        await registerCommands(guild);
        await ensureGuildSetup(guild);
      } catch (error) {
        logger.error({ err: error, guildId: guild.id }, "Không thể khởi tạo máy chủ Discord");
      }
    }
    setInterval(() => void runMaintenance(readyClient).catch((error) => logger.error({ err: error }, "Maintenance failed")), MAINTENANCE_MS);
    await runMaintenance(readyClient);
  });
  client.on(Events.InteractionCreate, (interaction) => void handleInteraction(interaction));
  client.on(Events.MessageCreate, (message) => {
    const guild = message.guild;
    if (!guild || message.author.bot) return;
    void (async () => {
      await recordMemberActivity(guild.id, message.author.id);
      const [task] = await db
        .select()
        .from(discordTasks)
        .where(and(eq(discordTasks.guildId, guild.id), eq(discordTasks.threadId, message.channel.id)))
        .limit(1);
      if (task && task.status === "ACTIVE" && task.memberIds.includes(message.author.id)) {
        await db
          .update(discordTasks)
          .set({ lastActivityAt: new Date(), updatedAt: new Date() })
          .where(eq(discordTasks.id, task.id));
      }
    })().catch((error) => logger.error({ err: error }, "Discord activity tracking failed"));
  });
  client.on(Events.Error, (error) => logger.error({ err: error }, "Discord client error"));
  await client.login(token);
}