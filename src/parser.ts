import type { AgentCommand } from "./domain.js";

function slotIds(text: string): string[] {
  return [...new Set((text.toUpperCase().match(/S\d{1,4}/g) ?? []))];
}

export function parseCommand(rawText: string): AgentCommand {
  const text = rawText.replace(/@[^\s]+/g, " ").trim();
  const ids = slotIds(text);

  if (/^(查看|列出|显示).*(场次|时间)|本周.*(场次|时间)/.test(text)) {
    return { intent: "list_slots" };
  }

  if (/释放|取消预留/.test(text) && ids.length === 1) {
    return { intent: "release_slot", slotId: ids[0] };
  }

  const lock = text.match(/锁定\s*(S\d{1,4})\s*给\s*([^\s，,]+)(?:\s*(\d+)\s*分钟)?/i);
  if (lock) {
    return {
      intent: "lock_slot",
      slotId: lock[1].toUpperCase(),
      candidateName: lock[2],
      minutes: lock[3] ? Number(lock[3]) : 10
    };
  }

  const bindA = text.match(/([^\s，,]+)\s*确认\s*(S\d{1,4})/i);
  const bindB = text.match(/(?:绑定|安排)\s*([^\s，,]+)\s*(?:到|至|给)?\s*(S\d{1,4})/i);
  const bind = bindA ?? bindB;
  if (bind) {
    return {
      intent: "bind_candidate",
      candidateName: bind[1],
      slotId: bind[2].toUpperCase()
    };
  }

  if (/正式约面|确认创建面试/.test(text) && ids.length === 1) {
    return { intent: "finalize_schedule", slotId: ids[0] };
  }

  // 面试官确认场次：放在候选人绑定之后，避免「林可确认 S01」被误判
  if (/确认/.test(text) && ids.length > 0 && !/候选人|给/.test(text)) {
    return { intent: "confirm_slots", slotIds: ids };
  }

  if (/改期|调整|改到|换到/.test(text) && ids.length === 1) {
    return {
      intent: "request_reschedule",
      slotId: ids[0],
      requestedTime: text.replace(ids[0], "").trim()
    };
  }

  return {
    intent: "unknown",
    reason: "当前仅支持查看、确认、释放、锁定、绑定候选人和申请改期"
  };
}
