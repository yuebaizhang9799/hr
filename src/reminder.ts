/**
 * 定时任务模块
 * 1. 搁置提醒：proposed 超 2 天轻提醒，超 5 天通知 HR
 * 2. 周一预告：每周一 10:00 查飞书招聘面试阶段候选人，向各约面群推送本周需求预告
 */

import { JsonStore } from "./store.js";
import { sendMessage } from "./adapters/feishu.js";
import { listInterviewApplications } from "./adapters/hire.js";

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 每 30 分钟检查一次

export function startReminder(store: JsonStore): void {
  // ── 搁置提醒 ──────────────────────────────────────────────────────────
  const runReminder = async () => {
    try { await checkAndRemind(store); }
    catch (err) { console.error("[reminder] 搁置提醒执行失败:", err); }
  };

  setTimeout(() => {
    void runReminder();
    setInterval(() => { void runReminder(); }, CHECK_INTERVAL_MS);
  }, 10_000);

  // ── 周一预告 ──────────────────────────────────────────────────────────
  scheduleWeeklyBrief(store);

  console.info("[reminder] 定时任务已启动（搁置提醒 + 周一预告）");
}

// ── 周一预告 ────────────────────────────────────────────────────────────────

function scheduleWeeklyBrief(store: JsonStore): void {
  const scheduleNext = () => {
    const now = new Date();
    const nextMonday = new Date(now);
    // 找下一个周一 10:00（Asia/Shanghai）
    const dayOfWeek = now.getDay(); // 0=日 1=一 ... 6=六
    const daysUntilMonday = dayOfWeek === 1
      ? (now.getHours() < 10 ? 0 : 7) // 今天是周一但还没到10点 → 今天；否则下周一
      : (8 - dayOfWeek) % 7 || 7;
    nextMonday.setDate(now.getDate() + daysUntilMonday);
    nextMonday.setHours(10, 0, 0, 0);

    const delay = nextMonday.getTime() - Date.now();
    console.info(`[reminder] 下次周一预告：${nextMonday.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（${Math.round(delay / 60000)} 分钟后）`);

    setTimeout(async () => {
      try { await sendWeeklyBrief(store); }
      catch (err) { console.error("[reminder] 周一预告发送失败:", err); }
      scheduleNext(); // 安排下一周
    }, delay);
  };

  scheduleNext();
}

async function sendWeeklyBrief(store: JsonStore): Promise<void> {
  // 查飞书招聘中处于面试阶段的候选人
  let pipeline: Awaited<ReturnType<typeof listInterviewApplications>> = [];
  try {
    pipeline = await listInterviewApplications();
  } catch (err) {
    console.warn("[reminder] 查招聘管道失败:", err);
  }

  // 收集所有有效约面群的 chat_id（去重）
  const slots = await store.listSlots();
  const chatIds = [...new Set(
    slots.filter(s => s.chatId && s.status !== "released").map(s => s.chatId!)
  )];

  if (chatIds.length === 0) {
    console.info("[reminder] 暂无约面群，跳过周一预告");
    return;
  }

  const count = pipeline.length;
  const briefLines: string[] = [
    `本周需求预告`,
    count > 0
      ? `飞书招聘中目前有 ${count} 位候选人处于面试阶段，本周可能需要安排面试`
      : `本周飞书招聘暂无处于面试阶段的候选人`,
    ``,
    `如有可用时间段，请回复「确认」预留，或直接告诉我你的可用时间`,
    `HR 将根据候选人确认情况分配面试`,
  ];
  const text = briefLines.join("\n");

  for (const chatId of chatIds) {
    try {
      await sendMessage(chatId, text, "chat_id");
      console.info(`[reminder] 周一预告已发送 → 群 ${chatId}`);
    } catch (err) {
      console.error(`[reminder] 周一预告发送失败 → 群 ${chatId}:`, err);
    }
  }
}

// ── 搁置提醒 ────────────────────────────────────────────────────────────────

async function checkAndRemind(store: JsonStore): Promise<void> {
  const slots = await store.listSlots();
  const now = Date.now();

  for (const slot of slots) {
    if (slot.status !== "proposed") continue;

    const updatedAt = new Date(slot.updatedAt).getTime();
    const age = now - updatedAt;

    // 上次提醒时间判断，避免重复发送
    const lastReminder = slot.lastReminderAt ? new Date(slot.lastReminderAt).getTime() : 0;
    const reminderAge = now - lastReminder;

    if (!slot.chatId) continue;

    // 搁置满 5 天：通知 HR
    if (age >= FIVE_DAYS_MS && reminderAge > FIVE_DAYS_MS) {
      const timeStr = new Date(slot.startsAt).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
        weekday: "short", hour: "2-digit", minute: "2-digit"
      });
      await sendMessage(
        slot.chatId,
        `⚠️ 场次 ${slot.id}（${timeStr}）已搁置 5 天，面试官 ${slot.interviewerName} 尚未确认时间。\n如需更换面试官，请 HR 回复「释放 ${slot.id}」并重新安排。`,
        "chat_id"
      );
      await store.updateSlot({ ...slot, lastReminderAt: new Date().toISOString(), updatedAt: slot.updatedAt });
      console.info(`[reminder] 5天提醒 → 群 ${slot.chatId}，场次 ${slot.id}`);
    }
    // 搁置满 2 天（但不到 5 天）：轻提醒
    else if (age >= TWO_DAYS_MS && age < FIVE_DAYS_MS && reminderAge > TWO_DAYS_MS) {
      const timeStr = new Date(slot.startsAt).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
        weekday: "short", hour: "2-digit", minute: "2-digit"
      });
      await sendMessage(
        slot.chatId,
        `提醒一下：场次 ${slot.id}（${timeStr}）还未确认预留。\n如果时间合适，回复「确认 ${slot.id}」即可完成预留。`,
        "chat_id"
      );
      await store.updateSlot({ ...slot, lastReminderAt: new Date().toISOString(), updatedAt: slot.updatedAt });
      console.info(`[reminder] 2天提醒 → 群 ${slot.chatId}，场次 ${slot.id}`);
    }
  }
}
