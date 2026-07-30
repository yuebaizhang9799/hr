import { makeActor, type Actor, type AgentReply } from "./domain.js";
import { runAgent } from "./llm-agent.js";
import { parseCommand } from "./parser.js";
import { JsonStore } from "./store.js";
import { ToolExecutor } from "./tools.js";
import { randomUUID } from "node:crypto";

const AGENT_TIMEOUT_MS = 90_000;

class AgentTimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AgentTimeoutError(`处理超过 ${ms / 1000} 秒未完成`)), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); }
    );
  });
}

export class InterviewAgent {
  constructor(private readonly store: JsonStore) {}

  async handle(actor: Actor, rawText: string): Promise<AgentReply> {
    // 统一补齐 roles，兼容仅传 role 的旧入口
    actor = makeActor(actor);

    // LLM Agent 模式（有 API 配置时）
    if (process.env.AI_API_BASE && process.env.AI_API_KEY) {
      try {
        const text = await withTimeout(runAgent(actor, rawText, this.store), AGENT_TIMEOUT_MS);
        return { ok: true, text, command: { intent: "unknown", reason: "" } };
      } catch (err) {
        if (err instanceof AgentTimeoutError) {
          console.error("[agent] LLM agent timeout:", err.message);
          return {
            ok: false,
            text: "数据量较大，暂时没能在限定时间内统计完成，请稍后重试，或缩小查询范围（如指定职位/部门）。",
            command: { intent: "unknown", reason: "timeout" }
          };
        }
        console.error("[agent] LLM agent error, falling back:", err);
      }
    }

    // 降级：规则解析 + 直接执行
    const command = parseCommand(rawText);
    if (command.intent === "unknown") {
      return { ok: false, text: command.reason, command };
    }

    const executor = new ToolExecutor(this.store, actor);

    // 把旧 AgentCommand 映射到工具调用
    type Args = Record<string, unknown>;
    let toolName: string;
    let args: Args;

    switch (command.intent) {
      case "list_slots":       toolName = "list_slots"; args = {}; break;
      case "confirm_slots":    toolName = "confirm_slots"; args = { slotIds: command.slotIds }; break;
      case "release_slot":     toolName = "release_slot"; args = { slotId: command.slotId }; break;
      case "lock_slot":        toolName = "lock_slot"; args = { slotId: command.slotId, candidateName: command.candidateName, minutes: command.minutes }; break;
      case "bind_candidate":   toolName = "bind_candidate"; args = { slotId: command.slotId, candidateName: command.candidateName }; break;
      case "finalize_schedule":toolName = "finalize_schedule"; args = { slotId: command.slotId }; break;
      case "request_reschedule": toolName = "request_reschedule"; args = { slotId: command.slotId, requestedTime: command.requestedTime }; break;
      default: return { ok: false, text: "未知指令", command };
    }

    try {
      const result = await executor.execute(toolName as Parameters<typeof executor.execute>[0], args);
      await this.store.appendLog({
        id: randomUUID(),
        actor,
        rawText,
        intent: command.intent,
        slotIds: args.slotId ? [args.slotId as string] : (args.slotIds as string[] ?? []),
        result: result.ok ? "success" : "rejected",
        detail: result.ok ? String(result.data) : (result.error ?? ""),
        createdAt: new Date().toISOString()
      });
      return {
        ok: result.ok,
        text: result.ok ? String(result.data) : `未执行：${result.error}`,
        command
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "执行失败";
      return { ok: false, text: `未执行：${msg}`, command };
    }
  }
}
