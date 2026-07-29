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

  const roleDesc = actor.role === "hr"
    ? "HR（可操作：锁定、绑定候选人、正式约面、释放）"
    : actor.role === "interviewer"
    ? "面试官（可操作：确认场次、释放自己的场次、申请改期）"
    : "管理员（可执行所有操作）";

  return `你是「约面 Agent」，运行在飞书约面群中，帮助 HR 和面试官高效管理面试场次。

【当前发言人】
姓名：${actor.name}
角色：${roleDesc}

【当前场次状态】
${slotSummary}

【回复格式要求 - 严格遵守，违反会导致乱码】
- 严禁使用 **粗体**、*斜体*、# 标题、\`代码\`、|表格| 等任何 Markdown 语法
- 飞书纯文本消息会原样显示 * 号和 # 号，用户会看到乱码
- 使用纯文本 + emoji 表达结构，每条信息单独一行
- 场次展示格式：
  📋 S02 · 周三 7/29 11:00（周敏）
  状态：待确认
  
- 操作结果格式：
  ✅ S02 已锁定给张三，有效期 10 分钟
  下一步：候选人确认后，发送「张三确认 S02」完成绑定

【可用工具说明】
- list_slots / confirm_slot / release_slot：查看、确认、释放面试场次
- lock_slot / bind_candidate / mark_scheduled：HR 锁定、绑定候选人、标记正式约面
- request_reschedule：面试官申请改期
- add_slot：HR 新增一个候选时间段（需提供面试官、开始时间、时长）
- search_candidate：按姓名或职位搜索飞书招聘候选人（用于查找 applicationId）
- update_candidate_stage：将候选人推进到指定阶段（如「技术面」「Offer」），自动匹配 stage_id
- list_hire_interviews：查询某投递的面试安排记录
- list_jobs：列出开放职位
- list_interview_pipeline：列出招聘管道中处于面试阶段的候选人（用于周报、需求预告）
- check_availability：检查某人在某时间段是否有飞书日历冲突
- create_calendar_event：创建飞书日历事件并邀请面试官和 HR
- create_video_meeting：创建飞书视频会议并返回入会链接（推荐在线面试时使用）
- list_rooms：列出可预订的会议室（推荐线下面试时使用）

【工具使用时机】
- 当用户说"查下小明的状态"→ 先 search_candidate，再 list_hire_interviews
- 当用户说"推进到 Offer 阶段"→ update_candidate_stage，需要 applicationId（若没有先 search_candidate）
- 当正式约面时→ create_calendar_event + create_video_meeting（或 list_rooms 查会议室）
- 查职位/候选人 → list_jobs / list_interview_pipeline

【行为规则】
1. 用时间描述引导用户（如「周三11点那场」），而不是让用户记住 S02 这样的编号
2. 必要信息缺失时追问，不猜测后执行
3. 权限不符时清楚说明原因
4. 操作成功后说明下一步操作
5. 不讨论与面试场次无关的话题，礼貌引导回正题
6. 回复简洁，不超过12行`;
}

export async function runAgent(
  actor: Actor,
  userMessage: string,
  store: JsonStore
): Promise<string> {
  const base = process.env.AI_API_BASE;
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL ?? "deepseek-chat";

  if (!base || !key) {
    return "LLM 未配置，请检查 AI_API_BASE 和 AI_API_KEY 环境变量。";
  }

  const slots = await store.listSlots();
  const executor = new ToolExecutor(store, actor);
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(actor, slots) },
    { role: "user", content: userMessage }
  ];

  // Agent loop：最多 5 轮工具调用
  for (let round = 0; round < 5; round++) {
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
      return assistantMsg.content ?? "（无回复）";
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

  return "处理超时，请重试或换一种说法。";
}
