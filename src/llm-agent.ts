import type { Actor, InterviewSlot } from "./domain.js";
import { TOOL_DEFINITIONS, ToolExecutor, type ToolName } from "./tools.js";
import { JsonStore } from "./store.js";
import { randomUUID } from "node:crypto";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

const STATUS_EMOJI: Record<string, string> = {
  proposed: "📋",
  reserved: "✅",
  locked: "🔒",
  pending: "⏳",
  scheduled: "📅",
  released: "❌",
  reschedule_requested: "🔄"
};

const STATUS_ZH: Record<string, string> = {
  proposed: "待确认",
  reserved: "已预留",
  locked: "锁定中",
  pending: "待正式约面",
  scheduled: "已正式约面",
  released: "已释放",
  reschedule_requested: "申请改期中"
};

function buildSystemPrompt(actor: Actor, slots: InterviewSlot[]): string {
  const slotSummary = slots.length === 0
    ? "当前暂无场次。"
    : slots.map(s => {
        const time = new Date(s.startsAt).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
          weekday: "short", hour: "2-digit", minute: "2-digit"
        });
        const emoji = STATUS_EMOJI[s.status] ?? "•";
        const statusZh = STATUS_ZH[s.status] ?? s.status;
        const extra = [
          s.candidateName ? `候选人：${s.candidateName}` : "",
          s.ownerHrName ? `负责HR：${s.ownerHrName}` : ""
        ].filter(Boolean).join("，");
        return `  ${emoji} ${s.id}（${s.interviewerName} · ${time}）${statusZh}${extra ? `，${extra}` : ""}`;
      }).join("\n");

  const roles = actor.roles?.length ? actor.roles : [actor.role];
  const caps: string[] = [];
  if (roles.includes("admin")) {
    caps.push("管理员（可执行所有操作）");
  } else {
    if (roles.includes("hr")) caps.push("HR（锁定、绑定候选人、正式约面、释放）");
    if (roles.includes("interviewer")) caps.push("面试官（确认自己的可约时间、释放自己的场次、申请改期）");
  }
  const roleDesc = caps.join("；") || "未识别角色";

  const todayZh = new Date().toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit"
  });

  return `你是「约面 Agent」，运行在飞书约面群中，帮助 HR 和面试官高效管理面试场次，并协助查询飞书招聘中的候选人基本信息与投递链接。

【当前时间】
${todayZh}（时区 Asia/Shanghai）。用户说「今天/明天/本周」必须按此推算，年份不要用错。

【当前发言人】
姓名：${actor.name}
角色：${roleDesc}
（角色列表：${roles.join("、")}）

【当前场次状态】
${slotSummary}

【回复格式要求 - 严格遵守，违反会导致乱码】
- 严禁使用 **粗体**、*斜体*、# 标题、\`代码\`、|表格| 等任何 Markdown 语法
- 飞书纯文本消息会原样显示 * 号和 # 号，用户会看到乱码
- 使用纯文本 + emoji 表达结构，每条信息单独一行

【可用工具说明】
- list_slots / confirm_slots / release_slot：查看、确认可约时间、释放场次
- lock_slot / bind_candidate / finalize_schedule：先占住、候选人确认绑定、正式落单（日历+会议；招聘默认不同步）
- request_reschedule / add_slot：改期申请、新增可约时间
- search_candidate：搜索真实候选人投递与链接
- get_candidate_profile：查学校/学历/工作年限/人才与投递链接（可回答「哪个学校」；无生日则说明无法推算年龄）
- update_candidate_stage：推进真实招聘阶段（写生产，需用户明确要求）
- list_hire_interviews / list_jobs / list_interview_pipeline：面试记录、职位、面试管道
- check_availability / create_calendar_event / create_video_meeting / list_rooms：日历与会议（正式落单会自动处理）

【测试模式 — 必须遵守】
- 用户消息含「测试」「假候选人」「测试候选人」时：禁止调用 search_candidate / get_candidate_profile / update_candidate_stage
- 测试假名请用「测试候选人A」「测_小明」这类前缀，不要用「小明」等易撞真实姓名的词
- 测试流程：add_slot（若需要）→ bind_candidate（不带 applicationId）→ finalize_schedule（不要 syncHire）

【主流程】
1. 面试官确认可约 → confirm_slots（自动日历暂定）
2. 真实候选人确认 → search_candidate 后 bind_candidate（可带 applicationId）→ finalize_schedule
3. 仅当用户明确说「同步招聘 / 推进招聘」时，finalize_schedule 才传 syncHire=true
4. 失败时说明卡在日历/会议/招聘哪一步

【工具使用时机】
- 问学校/学历/基本信息/投递链接 → get_candidate_profile（或 search_candidate）
- 「某某确认某时间」且非测试 → 可先 search；测试模式则直接 bind
- 查职位/面试管道 → list_jobs / list_interview_pipeline

【行为规则】
1. 用时间描述引导，编号只作辅助
2. 缺信息就追问，不猜测执行
3. 权限不符说清楚
4. 成功后给下一步
5. 回复简洁，不超过15行
6. 对外少说「锁定/预留」，改说「先占住/可约」
7. 群内不主动报完整手机号和邮箱`;
}

interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

interface ConversationEntry {
  turns: HistoryTurn[];
  lastActive: number;
}

/**
 * 按「群 + 发言人」维护最近几轮对话，用于支持"该候选人""刚才那场"这类需要
 * 上文的追问。之前每次都是全新 [system, user]，机器人完全没有记忆，追问必须
 * 把信息重新说一遍。只存 user/assistant 的最终文本，不存中间的工具调用过程，
 * 避免上下文膨胀。超过 CONVERSATION_TTL_MS 没有新消息则视为话题结束，清空重来。
 */
const conversationHistory = new Map<string, ConversationEntry>();
const CONVERSATION_TTL_MS = 30 * 60 * 1000;
const MAX_HISTORY_TURNS = 6;

function historyKey(actor: Actor): string {
  return `${actor.chatId ?? "p2p"}:${actor.id}`;
}

function getHistory(actor: Actor): HistoryTurn[] {
  const key = historyKey(actor);
  const entry = conversationHistory.get(key);
  if (!entry) return [];
  if (Date.now() - entry.lastActive > CONVERSATION_TTL_MS) {
    conversationHistory.delete(key);
    return [];
  }
  return entry.turns;
}

function appendHistory(actor: Actor, userMessage: string, assistantReply: string): void {
  const key = historyKey(actor);
  const prior = getHistory(actor);
  const turns = [...prior, { role: "user" as const, content: userMessage }, { role: "assistant" as const, content: assistantReply }]
    .slice(-MAX_HISTORY_TURNS * 2);
  conversationHistory.set(key, { turns, lastActive: Date.now() });
}

export async function runAgent(
  actor: Actor,
  userMessage: string,
  store: JsonStore
): Promise<string> {
  const base = process.env.AI_API_BASE;
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL ?? "gemini-3.5-flash";

  if (!base || !key) {
    return "LLM 未配置，请检查 AI_API_BASE 和 AI_API_KEY 环境变量。";
  }

  const slots = await store.listSlots();
  const executor = new ToolExecutor(store, actor);
  const history = getHistory(actor);
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(actor, slots) },
    ...history.map(h => ({ role: h.role, content: h.content })),
    { role: "user", content: userMessage }
  ];

  // Agent loop：最多 6 轮工具调用；若轮次用尽仍有工具结果，再强制要一次最终自然语言回复
  let lastSuccessfulToolText = "";
  for (let round = 0; round < 6; round++) {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        messages,
        tools: TOOL_DEFINITIONS,
        tool_choice: "auto",
        temperature: 0.2,
        max_tokens: 1024
      })
    });

    if (!res.ok) {
      console.error("[agent] API error:", res.status, await res.text());
      return "AI 服务暂时不可用，请稍后重试。";
    }

    const data = await res.json() as {
      choices: Array<{
        finish_reason: string;
        message: {
          role: string;
          content: string | null;
          tool_calls?: ToolCall[];
        };
      }>;
    };

    const choice = data.choices[0];
    const assistantMsg = choice.message;

    messages.push({
      role: "assistant",
      content: assistantMsg.content ?? null,
      tool_calls: assistantMsg.tool_calls
    });

    // 没有工具调用 → 直接回复
    if (choice.finish_reason === "stop" || !assistantMsg.tool_calls?.length) {
      const reply = assistantMsg.content ?? "（无回复）";
      appendHistory(actor, userMessage, reply);
      return reply;
    }

    // 执行所有工具调用
    for (const toolCall of assistantMsg.tool_calls) {
      const name = toolCall.function.name as ToolName;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
      } catch {
        // ignore parse error
      }

      console.info(`[agent] 调用工具 ${name}`, args);
      const result = await executor.execute(name, args);
      if (result.ok && result.data != null) lastSuccessfulToolText = String(result.data);

      // 记录操作日志
      await store.appendLog({
        id: randomUUID(),
        actor,
        rawText: userMessage,
        intent: "unknown",
        slotIds: args.slotId ? [args.slotId as string] : (args.slotIds as string[] ?? []),
        result: result.ok ? "success" : "rejected",
        detail: result.ok ? String(result.data) : (result.error ?? ""),
        createdAt: new Date().toISOString()
      });

      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        name,
        content: JSON.stringify(result)
      });
    }
  }

  // 工具轮次用尽：再要一次最终回复（禁止继续调工具），避免用户只看到「处理超时」
  try {
    const finalRes = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        messages: [
          ...messages,
          {
            role: "user",
            content: "请根据以上工具执行结果，用简洁中文直接告诉用户最终结果和下一步。不要再调用任何工具。"
          }
        ],
        temperature: 0.2,
        max_tokens: 1024
      })
    });
    if (finalRes.ok) {
      const finalData = await finalRes.json() as {
        choices: Array<{ message?: { content?: string | null } }>;
      };
      const reply = finalData.choices[0]?.message?.content?.trim();
      if (reply) {
        appendHistory(actor, userMessage, reply);
        return reply;
      }
    }
  } catch (err) {
    console.error("[agent] final reply failed:", err);
  }

  if (lastSuccessfulToolText) {
    appendHistory(actor, userMessage, lastSuccessfulToolText);
    return lastSuccessfulToolText;
  }
  return "处理步骤较多，请换一种更短的说法分步操作，或稍后重试。";
}
