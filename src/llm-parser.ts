import type { AgentCommand } from "./domain.js";

const SYSTEM_PROMPT = `你是招聘约面 Agent 的意图解析器。用户是飞书群里的 HR 或面试官，用中文指令操作面试场次。

将用户输入解析为以下 JSON 格式之一，直接输出 JSON，不要加任何解释或 markdown。

1. 查看场次
{"intent":"list_slots"}

2. 确认场次（面试官确认预留时间）
{"intent":"confirm_slots","slotIds":["S01","S02"]}

3. 释放场次
{"intent":"release_slot","slotId":"S01"}

4. 锁定场次给候选人（HR 操作）
{"intent":"lock_slot","slotId":"S01","candidateName":"林可","minutes":10}

5. 绑定候选人——候选人已确认该场次（HR 操作）
{"intent":"bind_candidate","slotId":"S01","candidateName":"林可"}

6. 标记正式约面（HR 操作）
{"intent":"finalize_schedule","slotId":"S01"}

7. 申请改期
{"intent":"request_reschedule","slotId":"S01","requestedTime":"周四下午3点"}

8. 无法识别或信息不足
{"intent":"unknown","reason":"说明原因"}

规则：
- 场次 ID 统一大写，如 S01、S02
- 锁定默认 10 分钟，若用户指定则使用用户的值
- 「XX 确认 SXX」表示候选人确认，解析为 bind_candidate
- 若指令模糊或缺少必要字段，返回 unknown 并说明缺少什么
- 只输出纯 JSON，不要 markdown 代码块`;

export async function parseLLM(rawText: string): Promise<AgentCommand | null> {
  const base = process.env.AI_API_BASE;
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL ?? "gemini-3.5-flash";

  if (!base || !key) return null;

  const text = rawText.replace(/@[^\s]+/g, "").trim();

  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: text }
        ],
        temperature: 0,
        // 推理型模型（如 gemini-3.5-flash）会先花掉数百 token 思考，再输出正文。
        // 预算给小了会在思考阶段就被 finish_reason=length 截断，只吐出半截乱码。
        max_tokens: 2048
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error("[llm] API error:", res.status, errText);
      return null;
    }

    const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = data.choices?.[0]?.message?.content ?? "";

    // 去掉可能的 markdown 代码块包裹
    const jsonStr = content.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    const parsed = JSON.parse(jsonStr) as AgentCommand;

    console.info("[llm] parsed:", JSON.stringify(parsed));
    return parsed;
  } catch (err) {
    console.error("[llm] parse error:", err);
    return null;
  }
}
