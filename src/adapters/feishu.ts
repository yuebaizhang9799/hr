import * as lark from "@larksuiteoapi/node-sdk";
import { readFile } from "node:fs/promises";
import {
  canActAsHr,
  normalizeRoles,
  primaryRole,
  type ActorRole
} from "../domain.js";
import { InterviewAgent } from "../agent.js";
import { syncMembers } from "./contact.js";

export interface FeishuOptions {
  appId: string;
  appSecret: string;
}

interface MemberConfig {
  openId: string;
  name: string;
  /** @deprecated 使用 roles；保留兼容旧 members.json */
  role?: ActorRole;
  roles?: ActorRole[];
}

function memberRoles(m: Pick<MemberConfig, "role" | "roles">): ActorRole[] {
  return normalizeRoles(m.roles, m.role);
}

function formatRoles(roles: ActorRole[]): string {
  return roles
    .map(r => (r === "hr" ? "HR" : r === "admin" ? "管理员" : "面试官"))
    .join(" + ");
}

/** 去除 LLM 可能输出的 Markdown 格式字符，飞书纯文本消息不支持 */
function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")   // **粗体** → 粗体
    .replace(/\*(.+?)\*/g, "$1")        // *斜体* → 斜体
    .replace(/`{1,3}([^`]+)`{1,3}/g, "$1") // `代码` → 代码
    .replace(/^#{1,6}\s+/gm, "")       // # 标题 → 标题
    .replace(/^\s*[-*]\s+/gm, "• ")    // - 列表 → • 列表（保留可读性）
    .replace(/\|[-:]+\|[-|\s:]+/g, "") // 表格分隔行
    .trim();
}

const HR_JOB_TITLE_KEYWORDS = ["hr", "人事", "招聘", "hrbp", "人力"];

function isHrTitle(title: string): boolean {
  return HR_JOB_TITLE_KEYWORDS.some(kw => title.toLowerCase().includes(kw));
}

function cleanText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: string };
    return (parsed.text ?? content).replace(/@_user_\d+/g, "").trim();
  } catch {
    return content;
  }
}

// ── 人员配置表（members.json） ──────────────────────────────────────────

let membersTable: Map<string, MemberConfig> | null = null;

async function loadMembersTable(): Promise<Map<string, MemberConfig>> {
  if (membersTable) return membersTable;
  const membersFile = process.env.MEMBERS_FILE ?? "./data/members.json";
  try {
    const raw = await readFile(membersFile, "utf8");
    const list = JSON.parse(raw) as MemberConfig[];
    membersTable = new Map(list.map(m => [m.openId, m]));
    console.info(`[feishu] 已加载人员表：${membersTable.size} 条`);
  } catch {
    membersTable = new Map();
  }
  return membersTable;
}

// ── 用户角色缓存 ────────────────────────────────────────────────────────

const roleCache = new Map<string, { roles: ActorRole[]; name: string; cachedAt: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

async function resolveUser(
  client: lark.Client,
  openId: string
): Promise<{ name: string; roles: ActorRole[] }> {
  const cached = roleCache.get(openId);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return { name: cached.name, roles: cached.roles };
  }

  // 1. 优先查本地人员表（支持一人多角色）
  const table = await loadMembersTable();
  const member = table.get(openId);
  if (member) {
    const roles = memberRoles(member);
    roleCache.set(openId, { roles, name: member.name, cachedAt: Date.now() });
    return { name: member.name, roles };
  }

  // 2. 次优：TEST_HR_OPEN_IDS 环境变量
  const manualHrs = (process.env.TEST_HR_OPEN_IDS ?? "").split(",").filter(Boolean);

  // 3. 再次：通讯录 API（职务推断只能得到单角色）
  try {
    const res = await client.contact.user.get({
      path: { user_id: openId },
      params: { user_id_type: "open_id" }
    });
    const user = res.data?.user;
    const name = user?.name ?? openId;
    const jobTitle = user?.job_title ?? "";
    const roles: ActorRole[] =
      manualHrs.includes(openId) || isHrTitle(jobTitle) ? ["hr"] : ["interviewer"];
    roleCache.set(openId, { roles, name, cachedAt: Date.now() });
    console.info(`[feishu] 用户 ${name}（${openId}）职务="${jobTitle}" → 角色=${roles.join(",")}`);
    return { name, roles };
  } catch {
    const roles: ActorRole[] = manualHrs.includes(openId) ? ["hr"] : ["interviewer"];
    return { name: openId, roles };
  }
}

// ── 群成员缓存（chat_id → 成员列表） ────────────────────────────────────

interface GroupMembers {
  hrOpenId: string;
  hrName: string;
  interviewerOpenId: string;
  interviewerName: string;
  cachedAt: number;
}

const groupCache = new Map<string, GroupMembers>();

async function resolveGroupMembers(
  client: lark.Client,
  chatId: string
): Promise<GroupMembers | null> {
  const cached = groupCache.get(chatId);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) return cached;

  try {
    // 拉群成员列表
    const res = await (client.im as any).chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: "open_id", page_size: 50 }
    }) as { data?: { items?: Array<{ member_id: string; member_type: string }> } };

    const members = (res.data?.items ?? []).filter(m => m.member_type !== "bot");
    const table = await loadMembersTable();
    const manualHrs = (process.env.TEST_HR_OPEN_IDS ?? "").split(",").filter(Boolean);

    let hrOpenId = "";
    let hrName = "";
    let interviewerOpenId = "";
    let interviewerName = "";

    for (const m of members) {
      const oid = m.member_id;
      const config = table.get(oid);
      const roles = config
        ? memberRoles(config)
        : manualHrs.includes(oid)
          ? (["hr"] as ActorRole[])
          : [];
      const isHr = roles.includes("hr") || roles.includes("admin") || manualHrs.includes(oid);
      const isInterviewer = roles.includes("interviewer") || roles.includes("admin");
      // 一人多角色时可同时填入 HR 与面试官槽位（方便单人验收）
      if (isHr && !hrOpenId) {
        hrOpenId = oid;
        hrName = config?.name ?? oid;
      }
      if (isInterviewer && !interviewerOpenId) {
        interviewerOpenId = oid;
        interviewerName = config?.name ?? oid;
      }
      // 未配置 roles 时：非 HR 默认当面试官
      if (!config && !manualHrs.includes(oid) && !interviewerOpenId) {
        interviewerOpenId = oid;
        interviewerName = oid;
      }
    }

    // 若无法从本地表区分，尝试通讯录
    if (!hrOpenId || !interviewerOpenId) {
      for (const m of members) {
        if (hrOpenId && interviewerOpenId) break;
        const info = await resolveUser(client, m.member_id);
        if (info.roles.includes("hr") && !hrOpenId) {
          hrOpenId = m.member_id;
          hrName = info.name;
        }
        if (info.roles.includes("interviewer") && !interviewerOpenId) {
          interviewerOpenId = m.member_id;
          interviewerName = info.name;
        }
        // 双角色且群里只有自己：两边都填自己
        if (info.roles.includes("hr") && info.roles.includes("interviewer")) {
          if (!hrOpenId) { hrOpenId = m.member_id; hrName = info.name; }
          if (!interviewerOpenId) { interviewerOpenId = m.member_id; interviewerName = info.name; }
        }
      }
    }

    if (!hrOpenId || !interviewerOpenId) {
      console.warn(`[feishu] 群 ${chatId} 无法识别 HR 和面试官，成员数=${members.length}`);
      return null;
    }

    const gm: GroupMembers = { hrOpenId, hrName, interviewerOpenId, interviewerName, cachedAt: Date.now() };
    groupCache.set(chatId, gm);
    console.info(`[feishu] 群 ${chatId} 识别：HR=${hrName}，面试官=${interviewerName}`);
    return gm;
  } catch (err) {
    console.warn("[feishu] 获取群成员失败:", err);
    return null;
  }
}

// ── 重复消息去重 ─────────────────────────────────────────────────────
// 飞书事件推送是"至少一次"语义，同一条消息可能被重复投递。用 message_id
// 做去重：见过的消息直接丢弃，不重复执行指令、不重复写审计日志。
// 用 Map 记录见到的时间，定期清理过期条目，避免长期运行内存无限增长。

const processedMessageIds = new Map<string, number>();
const DEDUPE_TTL_MS = 10 * 60 * 1000;

export function isDuplicateMessage(messageId: string): boolean {
  const nowMs = Date.now();
  for (const [id, seenAt] of processedMessageIds) {
    if (nowMs - seenAt > DEDUPE_TTL_MS) processedMessageIds.delete(id);
  }
  if (processedMessageIds.has(messageId)) return true;
  processedMessageIds.set(messageId, nowMs);
  return false;
}

// ── 全局 lark client，供 reminder.ts 等模块发送主动消息 ──────────────────

let globalClient: lark.Client | null = null;

export function getLarkClient(): lark.Client {
  if (!globalClient) throw new Error("Feishu 尚未初始化");
  return globalClient;
}

/** 向某群或用户发送文本消息（主动推送，用于提醒等） */
export async function sendMessage(receiveId: string, text: string, idType: "chat_id" | "open_id" = "chat_id"): Promise<void> {
  const client = getLarkClient();
  await client.im.message.create({
    params: { receive_id_type: idType },
    data: {
      receive_id: receiveId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    }
  });
}

// ── 启动入口 ─────────────────────────────────────────────────────────────

export function startFeishu(options: FeishuOptions, agent: InterviewAgent): void {
  const client = new lark.Client({ appId: options.appId, appSecret: options.appSecret });
  globalClient = client;

  const dispatcher = new lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (event: any) => {
      const message = event.message;
      if (!message || message.message_type !== "text") return;

      if (message.message_id && isDuplicateMessage(message.message_id)) {
        console.info(`[feishu] 重复消息 ${message.message_id}，已忽略`);
        return;
      }

      const openId: string = event.sender?.sender_id?.open_id;
      if (!openId) return;

      const chatId: string = message.chat_id;
      const chatType: string = message.chat_type; // "p2p" | "group"
      const text = cleanText(message.content);

      // 始终以人员表/通讯录解析完整 roles，避免群缓存把双角色压成单角色
      if (chatType === "group") {
        // 预热群成员缓存（失败不影响发言人角色）
        void resolveGroupMembers(client, chatId);
      }
      const info = await resolveUser(client, openId);
      const actor = {
        id: openId,
        name: info.name,
        roles: info.roles,
        role: primaryRole(info.roles),
        chatId
      };

      // 身份查询指令（调试用）
      if (/我是谁|whoami|身份|open.?id/i.test(text)) {
        await client.im.message.reply({
          path: { message_id: message.message_id },
          data: {
            content: JSON.stringify({
              text: `姓名：${actor.name}\nopen_id：${openId}\nchat_id：${chatId}\n角色：${formatRoles(actor.roles)}\n消息类型：${chatType}`
            }),
            msg_type: "text"
          }
        });
        return;
      }

      // 群成员缓存刷新指令
      if (/刷新群成员|refresh members/i.test(text) && canActAsHr(actor)) {
        groupCache.delete(chatId);
        await client.im.message.reply({
          path: { message_id: message.message_id },
          data: { content: JSON.stringify({ text: "群成员缓存已清除，下次消息时重新识别" }), msg_type: "text" }
        });
        return;
      }

      // 同步通讯录成员指令（HR 或 admin）
      if (/同步成员|sync members/i.test(text) && canActAsHr(actor)) {
        try {
          const deptMatch = text.match(/同步成员\s*(.+)/);
          const deptName = deptMatch?.[1]?.trim() || undefined;
          const result = await syncMembers(deptName);
          // 清空缓存，使新配置立即生效
          membersTable = null;
          roleCache.clear();
          groupCache.clear();
          const lines = result.members.slice(0, 10).map(m => {
            const roles = memberRoles(m);
            return `${m.name}（${m.jobTitle ?? "无职务"}）→ ${formatRoles(roles)}`;
          });
          await client.im.message.reply({
            path: { message_id: message.message_id },
            data: {
              content: JSON.stringify({
                text: `同步完成：新增 ${result.added} 人，更新 ${result.updated} 人，共 ${result.total} 条\n\n${lines.join("\n")}${result.members.length > 10 ? `\n...共 ${result.members.length} 人` : ""}`
              }),
              msg_type: "text"
            }
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "同步失败";
          await client.im.message.reply({
            path: { message_id: message.message_id },
            data: { content: JSON.stringify({ text: `同步失败：${msg}` }), msg_type: "text" }
          });
        }
        return;
      }

      const reply = await agent.handle(actor, text);

      await client.im.message.reply({
        path: { message_id: message.message_id },
        data: { content: JSON.stringify({ text: stripMarkdown(reply.text) }), msg_type: "text" }
      });
    }
  });

  const wsClient = new lark.WSClient({ appId: options.appId, appSecret: options.appSecret });
  void wsClient.start({ eventDispatcher: dispatcher });
  console.info("[feishu] 长连接已启动");
}
