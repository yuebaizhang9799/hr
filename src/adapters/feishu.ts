import * as lark from "@larksuiteoapi/node-sdk";
import { readFile } from "node:fs/promises";
import type { ActorRole } from "../domain.js";
import { InterviewAgent } from "../agent.js";
import { syncMembers } from "./contact.js";

export interface FeishuOptions {
  appId: string;
  appSecret: string;
}

interface MemberConfig {
  openId: string;
  name: string;
  role: ActorRole;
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

const roleCache = new Map<string, { role: ActorRole; name: string; cachedAt: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000;

async function resolveUser(
  client: lark.Client,
  openId: string
): Promise<{ name: string; role: ActorRole }> {
  const cached = roleCache.get(openId);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return { name: cached.name, role: cached.role };
  }

  // 1. 优先查本地人员表
  const table = await loadMembersTable();
  const member = table.get(openId);
  if (member) {
    roleCache.set(openId, { role: member.role, name: member.name, cachedAt: Date.now() });
    return { name: member.name, role: member.role };
  }

  // 2. 次优：TEST_HR_OPEN_IDS 环境变量
  const manualHrs = (process.env.TEST_HR_OPEN_IDS ?? "").split(",").filter(Boolean);

  // 3. 再次：通讯录 API
  try {
    const res = await client.contact.user.get({
      path: { user_id: openId },
      params: { user_id_type: "open_id" }
    });
    const user = res.data?.user;
    const name = user?.name ?? openId;
    const jobTitle = user?.job_title ?? "";
    const role: ActorRole = manualHrs.includes(openId) || isHrTitle(jobTitle) ? "hr" : "interviewer";
    roleCache.set(openId, { role, name, cachedAt: Date.now() });
    console.info(`[feishu] 用户 ${name}（${openId}）职务="${jobTitle}" → 角色=${role}`);
    return { name, role };
  } catch {
    const role: ActorRole = manualHrs.includes(openId) ? "hr" : "interviewer";
    return { name: openId, role };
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
      const isHr = config?.role === "hr" || manualHrs.includes(oid);
      if (isHr) {
        hrOpenId = oid;
        hrName = config?.name ?? oid;
      } else {
        interviewerOpenId = oid;
        interviewerName = config?.name ?? oid;
      }
    }

    // 若无法从本地表区分，尝试通讯录
    if (!hrOpenId || !interviewerOpenId) {
      for (const m of members) {
        if (hrOpenId && interviewerOpenId) break;
        const info = await resolveUser(client, m.member_id);
        if (info.role === "hr" && !hrOpenId) { hrOpenId = m.member_id; hrName = info.name; }
        if (info.role === "interviewer" && !interviewerOpenId) { interviewerOpenId = m.member_id; interviewerName = info.name; }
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

      const openId: string = event.sender?.sender_id?.open_id;
      if (!openId) return;

      const chatId: string = message.chat_id;
      const chatType: string = message.chat_type; // "p2p" | "group"
      const text = cleanText(message.content);

      // 解析发言者身份
      let actorName: string;
      let actorRole: ActorRole;

      if (chatType === "group") {
        // 群聊：优先从群成员缓存中获取准确角色
        const gm = await resolveGroupMembers(client, chatId);
        if (gm && openId === gm.hrOpenId) {
          actorName = gm.hrName;
          actorRole = "hr";
        } else if (gm && openId === gm.interviewerOpenId) {
          actorName = gm.interviewerName;
          actorRole = "interviewer";
        } else {
          const info = await resolveUser(client, openId);
          actorName = info.name;
          actorRole = info.role;
        }
      } else {
        // 私聊（p2p）
        const info = await resolveUser(client, openId);
        actorName = info.name;
        actorRole = info.role;
      }

      const actor = { id: openId, name: actorName, role: actorRole, chatId };

      // 身份查询指令（调试用）
      if (/我是谁|whoami|身份|open.?id/i.test(text)) {
        await client.im.message.reply({
          path: { message_id: message.message_id },
          data: {
            content: JSON.stringify({
              text: `姓名：${actor.name}\nopen_id：${openId}\nchat_id：${chatId}\n当前角色：${actor.role}\n消息类型：${chatType}`
            }),
            msg_type: "text"
          }
        });
        return;
      }

      // 群成员缓存刷新指令
      if (/刷新群成员|refresh members/i.test(text) && actorRole === "hr") {
        groupCache.delete(chatId);
        await client.im.message.reply({
          path: { message_id: message.message_id },
          data: { content: JSON.stringify({ text: "群成员缓存已清除，下次消息时重新识别" }), msg_type: "text" }
        });
        return;
      }

      // 同步通讯录成员指令（HR 或 admin）
      if (/同步成员|sync members/i.test(text) && (actorRole === "hr" || actorRole === "admin")) {
        try {
          const deptMatch = text.match(/同步成员\s*(.+)/);
          const deptName = deptMatch?.[1]?.trim() || undefined;
          const result = await syncMembers(deptName);
          // 清空缓存，使新配置立即生效
          membersTable = null;
          roleCache.clear();
          groupCache.clear();
          const lines = result.members.slice(0, 10).map(m => `${m.name}（${m.jobTitle ?? "无职务"}）→ ${m.role === "hr" ? "HR" : "面试官"}`);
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
