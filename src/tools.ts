import type { Actor, InterviewSlot } from "./domain.js";
import { assertCanConfirm, assertHr, assertTransition } from "./state-machine.js";
import { JsonStore } from "./store.js";
import {
  searchTalent, listApplicationsByTalent, getApplication, transferStage,
  listJobs, listInterviewsByApplication, listInterviewApplications,
} from "./adapters/hire.js";
import {
  createCalendarEvent, updateCalendarEvent, deleteCalendarEvent,
  getFreeBusy, createMeeting, listAvailableRooms, getPrimaryCalendarId,
} from "./adapters/calendar.js";

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

// OpenAI function calling 格式的工具定义
export const TOOL_DEFINITIONS = [
  {
    type: "function" as const,
    function: {
      name: "list_slots",
      description: "查看本周所有面试场次及其状态",
      parameters: { type: "object", properties: {}, required: [] }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "confirm_slots",
      description: "面试官确认预留一个或多个场次（proposed → reserved）",
      parameters: {
        type: "object",
        properties: {
          slotIds: {
            type: "array",
            items: { type: "string" },
            description: "要确认的场次 ID 列表，如 [\"S01\", \"S02\"]"
          }
        },
        required: ["slotIds"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "release_slot",
      description: "释放一个场次，使其不再可用",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID，如 S01" }
        },
        required: ["slotId"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "lock_slot",
      description: "HR 将场次临时锁定给某候选人，等候选人确认（reserved → locked）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          candidateName: { type: "string", description: "候选人姓名" },
          minutes: { type: "number", description: "锁定时长（分钟），默认 10" }
        },
        required: ["slotId", "candidateName"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "bind_candidate",
      description: "HR 确认候选人同意该场次，正式绑定（locked → pending）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          candidateName: { type: "string", description: "候选人姓名" }
        },
        required: ["slotId", "candidateName"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "finalize_schedule",
      description: "HR 将场次标记为正式约面（pending → scheduled）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" }
        },
        required: ["slotId"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "request_reschedule",
      description: "申请对已正式约面的场次进行改期",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          requestedTime: { type: "string", description: "希望改到的时间描述（可选）" }
        },
        required: ["slotId"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "add_slot",
      description: "面试官提出新的可用时间段，创建一个新场次",
      parameters: {
        type: "object",
        properties: {
          startsAt: { type: "string", description: "开始时间，ISO8601 格式，如 2026-07-30T14:00:00+08:00" },
          endsAt: { type: "string", description: "结束时间，ISO8601 格式" },
          scope: { type: "string", description: "面试范围/岗位描述，如「前端岗位」" },
          interviewType: { type: "string", enum: ["online", "onsite"], description: "面试形式：online 线上 / onsite 线下" },
          round: { type: "string", description: "面试轮次，如「一面」「二面」" }
        },
        required: ["startsAt", "endsAt"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "search_candidate",
      description: "在飞书招聘中按姓名搜索候选人，获取投递信息",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "候选人姓名" }
        },
        required: ["name"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "update_candidate_stage",
      description: "HR 推进候选人在飞书招聘中的投递阶段（如推进到面试、Offer、淘汰等）",
      parameters: {
        type: "object",
        properties: {
          applicationId: { type: "string", description: "飞书招聘投递 ID" },
          targetStage: { type: "string", description: "目标阶段名称，如「技术面」「Offer」「淘汰」" }
        },
        required: ["applicationId", "targetStage"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "list_hire_interviews",
      description: "查询飞书招聘中某候选人的面试记录",
      parameters: {
        type: "object",
        properties: {
          applicationId: { type: "string", description: "飞书招聘投递 ID" }
        },
        required: ["applicationId"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "list_jobs",
      description: "查询当前在招的职位列表",
      parameters: { type: "object", properties: {}, required: [] }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "list_interview_pipeline",
      description: "查询当前在飞书招聘中处于面试阶段的候选人列表",
      parameters: { type: "object", properties: {}, required: [] }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "check_availability",
      description: "查询面试官在某时间段的日历忙闲情况",
      parameters: {
        type: "object",
        properties: {
          interviewerOpenId: { type: "string", description: "面试官的 open_id" },
          timeMin: { type: "string", description: "查询开始时间 ISO8601" },
          timeMax: { type: "string", description: "查询结束时间 ISO8601" }
        },
        required: ["interviewerOpenId", "timeMin", "timeMax"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "create_calendar_event",
      description: "在飞书日历上创建面试事件（正式约面后调用）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID，用于关联" },
          status: { type: "string", enum: ["tentative", "confirmed"], description: "tentative=暂定 confirmed=正式" }
        },
        required: ["slotId", "status"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "create_video_meeting",
      description: "为面试创建飞书视频会议链接（线上面试时使用）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" }
        },
        required: ["slotId"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "list_rooms",
      description: "查询指定时间段内可用的会议室（线下面试时使用）",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID，用于获取时间范围" }
        },
        required: ["slotId"]
      }
    }
  }
] as const;

export type ToolName = typeof TOOL_DEFINITIONS[number]["function"]["name"];

const STATUS_EMOJI: Record<string, string> = {
  proposed: "📋", reserved: "✅", locked: "🔒", pending: "⏳",
  scheduled: "📅", released: "❌", reschedule_requested: "🔄"
};
const STATUS_ZH: Record<string, string> = {
  proposed: "待确认", reserved: "已预留", locked: "锁定中",
  pending: "待正式约面", scheduled: "已正式约面",
  released: "已释放", reschedule_requested: "申请改期中"
};

function formatSlot(slot: InterviewSlot): string {
  const time = new Date(slot.startsAt).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
    weekday: "short", hour: "2-digit", minute: "2-digit"
  });
  const emoji = STATUS_EMOJI[slot.status] ?? "•";
  const statusZh = STATUS_ZH[slot.status] ?? slot.status;
  const extra = [
    slot.candidateName ? `候选人：${slot.candidateName}` : "",
    slot.ownerHrName ? `负责HR：${slot.ownerHrName}` : ""
  ].filter(Boolean).join("，");
  return `${emoji} ${slot.id} · ${slot.interviewerName} · ${time}\n   状态：${statusZh}${extra ? `，${extra}` : ""}`;
}

export class ToolExecutor {
  constructor(
    private readonly store: JsonStore,
    private readonly actor: Actor
  ) {}

  async execute(name: ToolName, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      switch (name) {
        case "list_slots":             return await this.listSlots();
        case "confirm_slots":          return await this.confirmSlots(args.slotIds as string[]);
        case "release_slot":           return await this.releaseSlot(args.slotId as string);
        case "lock_slot":              return await this.lockSlot(args.slotId as string, args.candidateName as string, (args.minutes as number) ?? 10);
        case "bind_candidate":         return await this.bindCandidate(args.slotId as string, args.candidateName as string);
        case "finalize_schedule":      return await this.finalizeSchedule(args.slotId as string);
        case "request_reschedule":     return await this.requestReschedule(args.slotId as string, args.requestedTime as string | undefined);
        case "add_slot":               return await this.addSlot(args);
        case "search_candidate":       return await this.searchCandidate(args.name as string);
        case "update_candidate_stage": return await this.updateCandidateStage(args.applicationId as string, args.targetStage as string);
        case "list_hire_interviews":   return await this.listHireInterviews(args.applicationId as string);
        case "list_jobs":              return await this.listJobs();
        case "list_interview_pipeline":return await this.listInterviewPipeline();
        case "check_availability":     return await this.checkAvailability(args.interviewerOpenId as string, args.timeMin as string, args.timeMax as string);
        case "create_calendar_event":  return await this.createCalendarEvent(args.slotId as string, args.status as "tentative" | "confirmed");
        case "create_video_meeting":   return await this.createVideoMeeting(args.slotId as string);
        case "list_rooms":             return await this.listRooms(args.slotId as string);
        default: return { ok: false, error: "未知工具" };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "执行失败";
      console.error(`[tools] ${name} 执行错误:`, msg);
      return { ok: false, error: msg };
    }
  }

  private async listSlots(): Promise<ToolResult> {
    const slots = await this.store.listSlots();
    return {
      ok: true,
      data: slots.length > 0
        ? slots.map(formatSlot).join("\n")
        : "当前暂无场次"
    };
  }

  private async confirmSlots(slotIds: string[]): Promise<ToolResult> {
    const confirmed: string[] = [];
    for (const id of slotIds) {
      const slot = await this.requireSlot(id);
      assertCanConfirm(this.actor, slot);
      assertTransition(slot, "reserved");
      await this.store.updateSlot({ ...slot, status: "reserved", updatedAt: new Date().toISOString() });
      confirmed.push(id);
    }
    return { ok: true, data: `已确认预留：${confirmed.join("、")}` };
  }

  private async releaseSlot(slotId: string): Promise<ToolResult> {
    const slot = await this.requireSlot(slotId);
    if (this.actor.role !== "admin" && this.actor.id !== slot.interviewerId && this.actor.id !== slot.ownerHrId) {
      throw new Error(`只有面试官或负责HR可以释放 ${slotId}`);
    }
    assertTransition(slot, "released");
    await this.store.updateSlot({ ...slot, status: "released", updatedAt: new Date().toISOString() });
    return { ok: true, data: `已释放 ${slotId}` };
  }

  private async lockSlot(slotId: string, candidateName: string, minutes: number): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    assertTransition(slot, "locked");
    await this.store.updateSlot({
      ...slot,
      status: "locked",
      candidateName,
      ownerHrId: this.actor.id,
      ownerHrName: this.actor.name,
      lockedUntil: new Date(Date.now() + minutes * 60_000).toISOString(),
      updatedAt: new Date().toISOString()
    });
    return { ok: true, data: `${slotId} 已为 ${candidateName} 锁定 ${minutes} 分钟` };
  }

  private async bindCandidate(slotId: string, candidateName: string): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    if (slot.ownerHrId && slot.ownerHrId !== this.actor.id && this.actor.role !== "admin") {
      throw new Error(`${slotId} 已由 ${slot.ownerHrName ?? "其他HR"} 锁定`);
    }
    assertTransition(slot, "pending");
    await this.store.updateSlot({
      ...slot,
      status: "pending",
      candidateName,
      ownerHrId: this.actor.id,
      ownerHrName: this.actor.name,
      lockedUntil: undefined,
      updatedAt: new Date().toISOString()
    });
    return { ok: true, data: `${slotId} 已绑定候选人 ${candidateName}，待正式约面。` };
  }

  private async finalizeSchedule(slotId: string): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    if (slot.ownerHrId !== this.actor.id && this.actor.role !== "admin") {
      throw new Error(`只有负责HR ${slot.ownerHrName ?? ""} 可以确认正式约面`);
    }
    assertTransition(slot, "scheduled");
    await this.store.updateSlot({ ...slot, status: "scheduled", updatedAt: new Date().toISOString() });
    return { ok: true, data: `${slotId} 已标记为正式约面。MVP 阶段请HR手动在飞书招聘中创建正式面试。` };
  }

  private async requestReschedule(slotId: string, requestedTime?: string): Promise<ToolResult> {
    const slot = await this.requireSlot(slotId);
    if (slot.status !== "scheduled") {
      return { ok: false, error: `${slotId} 尚未正式约面，无需申请改期。如需调整请先释放后重新创建场次。` };
    }
    assertTransition(slot, "reschedule_requested");
    await this.store.updateSlot({ ...slot, status: "reschedule_requested", updatedAt: new Date().toISOString() });
    const timeHint = requestedTime ? `，希望改到：${requestedTime}` : "";
    return {
      ok: true,
      data: `${slotId} 已登记改期申请${timeHint}。负责HR：${slot.ownerHrName ?? "待确认"}，请HR与候选人确认后操作。`
    };
  }

  // ── 新增场次 ──────────────────────────────────────────────────────────

  private async addSlot(args: Record<string, unknown>): Promise<ToolResult> {
    const { startsAt, endsAt, scope, interviewType, round } = args as {
      startsAt: string; endsAt: string; scope?: string;
      interviewType?: "online" | "onsite"; round?: string;
    };
    const id = await this.store.nextSlotId();
    const slot: InterviewSlot = {
      id,
      interviewerId: this.actor.id,
      interviewerName: this.actor.name,
      startsAt,
      endsAt,
      scope: scope ?? "待确认岗位",
      status: "proposed",
      interviewType,
      round,
      chatId: this.actor.chatId,
      updatedAt: new Date().toISOString(),
    };
    await this.store.addSlot(slot);
    const time = new Date(startsAt).toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
      weekday: "short", hour: "2-digit", minute: "2-digit"
    });
    return { ok: true, data: `已创建场次 ${id}（${time}），请发「确认 ${id}」完成预留` };
  }

  // ── 飞书招聘相关 ───────────────────────────────────────────────────────

  private async searchCandidate(name: string): Promise<ToolResult> {
    const talents = await searchTalent(name);
    if (talents.length === 0) return { ok: false, error: `飞书招聘中未找到候选人「${name}」，请确认姓名是否正确` };

    const results: string[] = [];
    for (const talent of talents.slice(0, 5)) {
      const apps = await listApplicationsByTalent(talent.id);
      const activeApps = apps.filter(a => a.stageType !== 7 && a.stageType !== 8); // 排除已入职/其他
      for (const app of activeApps.slice(0, 3)) {
        results.push(`${talent.name}（talent:${talent.id}）\n  投递ID：${app.id}\n  当前阶段：${app.stageName}`);
      }
    }
    return results.length > 0
      ? { ok: true, data: results.join("\n\n") }
      : { ok: false, error: `找到人才「${name}」但暂无活跃投递记录` };
  }

  private async updateCandidateStage(applicationId: string, targetStage: string): Promise<ToolResult> {
    assertHr(this.actor);
    const app = await getApplication(applicationId);

    // 根据目标阶段名称模糊匹配 stage_id
    // 实际生产中应从 /hire/v1/recruitment_configs 获取流程配置
    // MVP 阶段：将阶段名称传递给 API，让 API 自行处理
    // 这里先记录意图，实际 transfer 需要真实 stage_id
    const { stageName: actualStage } = await transferStage(applicationId, targetStage);

    // 同步更新本地 slot 记录
    const slots = await this.store.listSlots();
    const linked = slots.find(s => s.applicationId === applicationId);
    if (linked) {
      await this.store.updateSlot({ ...linked, updatedAt: new Date().toISOString() });
    }

    return {
      ok: true,
      data: `${app.talentName || "候选人"}（${app.jobTitle}）已从「${app.stageName}」推进到「${actualStage}」，飞书招聘已更新`
    };
  }

  private async listHireInterviews(applicationId: string): Promise<ToolResult> {
    const records = await listInterviewsByApplication(applicationId);
    if (records.length === 0) return { ok: true, data: "该投递暂无面试记录" };
    const lines = records.map(r => {
      const begin = new Date(r.beginTime).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
      return `第${r.round}轮 · ${begin}`;
    });
    return { ok: true, data: lines.join("\n") };
  }

  private async listJobs(): Promise<ToolResult> {
    const jobs = await listJobs();
    if (jobs.length === 0) return { ok: true, data: "当前暂无在招职位" };
    return { ok: true, data: jobs.map(j => `${j.title}（${j.status}）`).join("\n") };
  }

  private async listInterviewPipeline(): Promise<ToolResult> {
    const apps = await listInterviewApplications();
    if (apps.length === 0) return { ok: true, data: "当前飞书招聘中暂无处于面试阶段的候选人" };
    return {
      ok: true,
      data: `面试阶段候选人共 ${apps.length} 位：\n` + apps.map(a => `${a.talentName || a.talentId} · ${a.stageName}`).join("\n")
    };
  }

  // ── 日历 / 会议室 / 视频会议 ─────────────────────────────────────────

  private async checkAvailability(openId: string, timeMin: string, timeMax: string): Promise<ToolResult> {
    const busy = await getFreeBusy([openId], timeMin, timeMax);
    const slots = busy[openId] ?? [];
    if (slots.length === 0) return { ok: true, data: `该时间段内面试官日历空闲` };
    const lines = slots.map(s => {
      const start = new Date(s.startTime).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" });
      const end = new Date(s.endTime).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" });
      return `${start}–${end} 有日程`;
    });
    return { ok: true, data: `面试官在该时间段有以下日程：\n${lines.join("\n")}` };
  }

  private async createCalendarEvent(slotId: string, status: "tentative" | "confirmed"): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    const calendarId = await getPrimaryCalendarId();

    const summary = status === "confirmed"
      ? `面试：${slot.candidateName ?? "候选人"} × ${slot.interviewerName}（${slot.scope}）`
      : `【暂定】面试预留 · ${slot.interviewerName}`;

    const event = await createCalendarEvent({
      calendarId,
      summary,
      startTime: slot.startsAt,
      endTime: slot.endsAt,
      status,
      attendeeOpenIds: [slot.interviewerId],
    });

    await this.store.updateSlot({ ...slot, calendarEventId: event.eventId, updatedAt: new Date().toISOString() });
    return { ok: true, data: `日历事件已创建（${status === "confirmed" ? "正式" : "暂定"}）：${event.summary}` };
  }

  private async createVideoMeeting(slotId: string): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    const topic = `面试：${slot.candidateName ?? "待定"} × ${slot.interviewerName}`;
    const meeting = await createMeeting(topic, slot.startsAt, slot.endsAt, slot.interviewerId);
    await this.store.updateSlot({ ...slot, meetingId: meeting.meetingId, updatedAt: new Date().toISOString() });
    return { ok: true, data: `视频会议已创建\n入会链接：${meeting.joinUrl}` };
  }

  private async listRooms(slotId: string): Promise<ToolResult> {
    const slot = await this.requireSlot(slotId);
    const rooms = await listAvailableRooms(slot.startsAt, slot.endsAt);
    if (rooms.length === 0) return { ok: true, data: "该时间段暂无可用会议室" };
    const lines = rooms.slice(0, 5).map(r => `${r.name}（容量${r.capacity}人${r.floorName ? `，${r.floorName}` : ""}）`);
    return { ok: true, data: `可用会议室：\n${lines.join("\n")}` };
  }

  private async requireSlot(id: string): Promise<InterviewSlot> {
    const slot = await this.store.getSlot(id);
    if (!slot) throw new Error(`场次 ${id} 不存在`);
    return slot;
  }
}
