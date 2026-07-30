import type { Actor, InterviewSlot } from "./domain.js";
import { isAdmin } from "./domain.js";
import { assertCanConfirm, assertHr, assertTransition } from "./state-machine.js";
import { JsonStore } from "./store.js";
import {
  searchTalent, listApplicationsByTalent, getApplication, transferStage,
  listJobs, listInterviewsByApplication, listInterviewApplications,
  getTalentProfile, hireApplicationUrl, hireTalentUrl,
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

/** 用于在 updateSlotAtomic 的 updater 里区分"业务上的正常拒绝"和真正的异常 */
class NotScheduledError extends Error {}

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
      description: "面试官确认本周可约时间（建议中→可约），并在应用日历创建暂定占位、邀请面试官",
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
      description: "HR 先占住某个可约时间（正与候选人微信确认中），防止其他 HR 抢同一时间；对外可说「先占住」",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          candidateName: { type: "string", description: "候选人姓名" },
          minutes: { type: "number", description: "占住时长（分钟），默认 10" }
        },
        required: ["slotId", "candidateName"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "bind_candidate",
      description: "HR 确认候选人已同意该时间：绑定候选人与负责 HR（可约/占住中 → 候选人已确认待落单）。可选带上飞书招聘投递 ID",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          candidateName: { type: "string", description: "候选人姓名" },
          applicationId: { type: "string", description: "飞书招聘投递 ID（建议先 search_candidate 拿到）" }
        },
        required: ["slotId", "candidateName"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "finalize_schedule",
      description: "HR 正式落单：写入正式日历、创建视频会议并标记已正式约面。默认不同步飞书招聘；仅当 syncHire=true 时才推进招聘阶段",
      parameters: {
        type: "object",
        properties: {
          slotId: { type: "string", description: "场次 ID" },
          syncHire: { type: "boolean", description: "是否同步写入飞书招聘阶段，默认 false（安全）；仅对真实投递且明确要求时设为 true" }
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
      description: "在飞书招聘中按姓名搜索真实候选人，返回投递、阶段、学校摘要和投递详情链接。测试假名/「测试候选人」场景禁止调用本工具",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "候选人真实姓名" }
        },
        required: ["name"]
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "get_candidate_profile",
      description: "查询飞书招聘中某位真实候选人的基本信息（学校、学历、工作年限、意向城市、人才/投递链接）。可用于回答年龄/学校等；若无生日则说明无法推算年龄",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "候选人姓名；与 talentId 二选一" },
          talentId: { type: "string", description: "人才 ID；与 name 二选一" }
        },
        required: []
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "update_candidate_stage",
      description: "HR 推进真实候选人在飞书招聘中的投递阶段（写生产数据，需谨慎）",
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
      description: "查询当前在招的职位列表，可选按部门名称过滤",
      parameters: {
        type: "object",
        properties: {
          department: { type: "string", description: "部门名称关键词（如「创新业务」），不传则返回全部部门" }
        },
        required: []
      }
    }
  },
  {
    type: "function" as const,
    function: {
      name: "list_interview_pipeline",
      description: "查询当前在飞书招聘中处于面试阶段的候选人列表，可选按部门名称过滤",
      parameters: {
        type: "object",
        properties: {
          department: { type: "string", description: "部门名称关键词（如「创新业务」），不传则返回全部部门" }
        },
        required: []
      }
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
  proposed: "建议中（待面试官确认）",
  reserved: "可约",
  locked: "正与候选人确认中",
  pending: "候选人已确认，待落正式日程",
  scheduled: "已正式约面",
  released: "已释放",
  reschedule_requested: "申请改期中"
};

function formatSlotTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
    weekday: "short", hour: "2-digit", minute: "2-digit"
  });
}

function formatSlot(slot: InterviewSlot): string {
  const time = formatSlotTime(slot.startsAt);
  const emoji = STATUS_EMOJI[slot.status] ?? "•";
  const statusZh = STATUS_ZH[slot.status] ?? slot.status;
  const parts = [
    `${emoji} ${time} · ${slot.interviewerName}`,
    `状态：${statusZh}`,
    slot.candidateName ? `候选人：${slot.candidateName}` : "",
    slot.ownerHrName ? `负责HR：${slot.ownerHrName}` : "",
    slot.meetingUrl ? `会议：${slot.meetingUrl}` : "",
    `编号：${slot.id}`
  ].filter(Boolean);
  return parts.join("\n   ");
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
        case "bind_candidate":         return await this.bindCandidate(args.slotId as string, args.candidateName as string, args.applicationId as string | undefined);
        case "request_reschedule":     return await this.requestReschedule(args.slotId as string, args.requestedTime as string | undefined);
        case "add_slot":               return await this.addSlot(args);
        case "search_candidate":       return await this.searchCandidate(args.name as string);
        case "get_candidate_profile":  return await this.getCandidateProfile(args.name as string | undefined, args.talentId as string | undefined);
        case "update_candidate_stage": return await this.updateCandidateStage(args.applicationId as string, args.targetStage as string);
        case "list_hire_interviews":   return await this.listHireInterviews(args.applicationId as string);
        case "list_jobs":              return await this.listJobs(args.department as string | undefined);
        case "list_interview_pipeline":return await this.listInterviewPipeline(args.department as string | undefined);
        case "check_availability":     return await this.checkAvailability(args.interviewerOpenId as string, args.timeMin as string, args.timeMax as string);
        case "create_calendar_event":  return await this.createCalendarEvent(args.slotId as string, args.status as "tentative" | "confirmed");
        case "create_video_meeting":   return await this.createVideoMeeting(args.slotId as string);
        case "list_rooms":             return await this.listRooms(args.slotId as string);
        case "finalize_schedule":      return await this.finalizeSchedule(args.slotId as string, args.syncHire === true);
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
    const lines: string[] = [];
    for (const id of slotIds) {
      const slot = await this.store.updateSlotAtomic(id, (current) => {
        assertCanConfirm(this.actor, current);
        assertTransition(current, "reserved");
        return { ...current, status: "reserved", updatedAt: new Date().toISOString() };
      });

      const time = formatSlotTime(slot.startsAt);
      let calendarNote = "";
      try {
        const calendarId = await getPrimaryCalendarId();
        if (slot.calendarEventId) {
          await updateCalendarEvent(calendarId, slot.calendarEventId, {
            summary: `【暂定】面试预留 · ${slot.interviewerName}`,
            status: "tentative"
          });
          calendarNote = "日历暂定占位已更新";
        } else {
          const event = await createCalendarEvent({
            calendarId,
            summary: `【暂定】面试预留 · ${slot.interviewerName}`,
            description: `约面群可约时间（暂定占位，尚未绑定候选人）\n场次编号：${slot.id}`,
            startTime: slot.startsAt,
            endTime: slot.endsAt,
            status: "tentative",
            attendeeOpenIds: [slot.interviewerId],
          });
          await this.store.updateSlotAtomic(id, (current) => ({
            ...current,
            calendarEventId: event.eventId,
            updatedAt: new Date().toISOString()
          }));
          calendarNote = "已在应用日历创建暂定占位并邀请面试官";
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "日历写入失败";
        console.error(`[tools] confirm_slots 日历暂定失败 ${id}:`, msg);
        calendarNote = `本地已记为可约，但日历暂定占位失败：${msg}`;
      }

      lines.push(`✅ ${time}（${slot.interviewerName}）已记入本周可约\n   ${calendarNote}`);
    }
    return { ok: true, data: lines.join("\n\n") };
  }

  private async releaseSlot(slotId: string): Promise<ToolResult> {
    const before = await this.requireSlot(slotId);
    await this.store.updateSlotAtomic(slotId, (slot) => {
      if (!isAdmin(this.actor) && this.actor.id !== slot.interviewerId && this.actor.id !== slot.ownerHrId) {
        throw new Error(`只有面试官或负责HR可以释放该场次`);
      }
      assertTransition(slot, "released");
      return {
        ...slot,
        status: "released",
        calendarEventId: undefined,
        meetingId: undefined,
        meetingUrl: undefined,
        updatedAt: new Date().toISOString()
      };
    });

    if (before.calendarEventId) {
      try {
        const calendarId = await getPrimaryCalendarId();
        await deleteCalendarEvent(calendarId, before.calendarEventId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除失败";
        console.error(`[tools] release_slot 删除日历失败 ${slotId}:`, msg);
        return {
          ok: true,
          data: `${formatSlotTime(before.startsAt)} 已从可约池释放；日历事件删除失败：${msg}（请手动取消）`
        };
      }
    }
    return { ok: true, data: `${formatSlotTime(before.startsAt)}（${before.interviewerName}）已释放，不再用于约面` };
  }

  private async lockSlot(slotId: string, candidateName: string, minutes: number): Promise<ToolResult> {
    assertHr(this.actor);
    // updateSlotAtomic 保证"读取最新场次状态 → 校验可转换 → 写入锁定"在同一次独占访问里完成，
    // 两个 HR 同时锁定同一场次时，后进入的一方会读到前一方刚写入的 locked 状态而校验失败，
    // 不会出现两边都返回"锁定成功"、互相覆盖的情况。
    const slot = await this.store.updateSlotAtomic(slotId, (current) => {
      assertTransition(current, "locked");
      return {
        ...current,
        status: "locked",
        candidateName,
        ownerHrId: this.actor.id,
        ownerHrName: this.actor.name,
        lockedUntil: new Date(Date.now() + minutes * 60_000).toISOString(),
        updatedAt: new Date().toISOString()
      };
    });
    return {
      ok: true,
      data: `${formatSlotTime(slot.startsAt)} 已先占住给 ${candidateName}（${minutes} 分钟内有效）。候选人确认后请说「${candidateName}确认该时间」完成绑定。`
    };
  }

  private async bindCandidate(slotId: string, candidateName: string, applicationId?: string): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.store.updateSlotAtomic(slotId, (current) => {
      if (current.ownerHrId && current.ownerHrId !== this.actor.id && !isAdmin(this.actor)) {
        throw new Error(`该时间已由 ${current.ownerHrName ?? "其他HR"} 占用`);
      }
      assertTransition(current, "pending");
      return {
        ...current,
        status: "pending",
        candidateName,
        applicationId: applicationId ?? current.applicationId,
        ownerHrId: this.actor.id,
        ownerHrName: this.actor.name,
        lockedUntil: undefined,
        updatedAt: new Date().toISOString()
      };
    });
    const appHint = slot.applicationId
      ? `已关联投递 ${slot.applicationId}`
      : "尚未关联飞书招聘投递 ID（正式落单时将跳过招聘写入；建议先搜索候选人补上）";
    return {
      ok: true,
      data: `${candidateName} 已确认 ${formatSlotTime(slot.startsAt)}（面试官 ${slot.interviewerName}）。\n${appHint}\n下一步：发送「正式约面 ${slot.id}」写入日历、会议和招聘。`
    };
  }

  private async finalizeSchedule(slotId: string, syncHire = false): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    if (slot.ownerHrId !== this.actor.id && !isAdmin(this.actor)) {
      throw new Error(`只有负责HR ${slot.ownerHrName ?? ""} 可以确认正式约面`);
    }
    assertTransition(slot, "scheduled");

    const steps: string[] = [];
    const warnings: string[] = [];
    let calendarEventId = slot.calendarEventId;
    let meetingId = slot.meetingId;
    let meetingUrl = slot.meetingUrl;

    const scopeBits = [slot.scope, slot.round].filter(Boolean).join(" · ");
    const summary = `面试：${slot.candidateName ?? "候选人"} × ${slot.interviewerName}${scopeBits ? `（${scopeBits}）` : ""}`;

    // 1) 日历正式 —— 失败则整单不落 scheduled
    try {
      const calendarId = await getPrimaryCalendarId();
      const description = [
        `候选人：${slot.candidateName ?? "待定"}`,
        `面试官：${slot.interviewerName}`,
        `负责HR：${slot.ownerHrName ?? this.actor.name}`,
        slot.applicationId ? `投递ID：${slot.applicationId}` : "",
        `场次编号：${slot.id}`
      ].filter(Boolean).join("\n");

      if (calendarEventId) {
        await updateCalendarEvent(calendarId, calendarEventId, {
          summary,
          status: "confirmed",
          description
        });
        steps.push("日历已从暂定改为正式，并邀请面试官");
      } else {
        const event = await createCalendarEvent({
          calendarId,
          summary,
          description,
          startTime: slot.startsAt,
          endTime: slot.endsAt,
          status: "confirmed",
          attendeeOpenIds: [slot.interviewerId, this.actor.id].filter((v, i, a) => a.indexOf(v) === i),
        });
        calendarEventId = event.eventId;
        steps.push("已创建正式日历事件并邀请面试官/HR");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "日历写入失败";
      console.error(`[tools] finalize_schedule 日历失败 ${slotId}:`, msg);
      return {
        ok: false,
        error: `正式约面未完成：卡在日历写入（${msg}）。场次仍为「候选人已确认，待落正式日程」，修好后请重试「正式约面」。`
      };
    }

    // 2) 视频会议 —— 失败降级告警，不阻断
    if (slot.interviewType !== "onsite") {
      try {
        if (!meetingUrl) {
          const meeting = await createMeeting(
            summary,
            slot.startsAt,
            slot.endsAt,
            slot.interviewerId
          );
          meetingId = meeting.meetingId;
          meetingUrl = meeting.joinUrl;
        }
        steps.push(`视频会议已就绪：${meetingUrl}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "会议创建失败";
        console.error(`[tools] finalize_schedule 会议失败 ${slotId}:`, msg);
        warnings.push(`视频会议创建失败：${msg}（日历已正式，请手动补会议链接）`);
      }
    }

    // 3) 飞书招聘 —— 仅 syncHire=true 且有 applicationId 时才写生产数据
    if (syncHire && slot.applicationId) {
      try {
        const app = await getApplication(slot.applicationId);
        if (app.stageType === 4) {
          steps.push(`飞书招聘投递已在面试阶段（${app.stageName || "面试"}），未重复推进`);
        } else {
          const target = slot.round ?? "初试";
          const { stageName } = await transferStage(slot.applicationId, target);
          steps.push(`飞书招聘已推进到「${stageName}」`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "招聘写入失败";
        console.error(`[tools] finalize_schedule 招聘失败 ${slotId}:`, msg);
        warnings.push(`飞书招聘更新失败：${msg}（请HR在招聘后台手动核对）`);
      }
    } else if (syncHire && !slot.applicationId) {
      warnings.push("已要求同步招聘，但未关联投递ID，已跳过");
    } else {
      steps.push("未同步飞书招聘（默认安全模式；需同步时请明确说「同步招聘」）");
    }

    await this.store.updateSlotAtomic(slotId, (current) => {
      if (current.ownerHrId !== this.actor.id && !isAdmin(this.actor)) {
        throw new Error(`只有负责HR ${current.ownerHrName ?? ""} 可以确认正式约面`);
      }
      assertTransition(current, "scheduled");
      return {
        ...current,
        status: "scheduled",
        calendarEventId,
        meetingId,
        meetingUrl,
        updatedAt: new Date().toISOString()
      };
    });

    const time = formatSlotTime(slot.startsAt);
    const body = [
      `已正式约面`,
      `时间：${time}`,
      `候选人：${slot.candidateName ?? "待定"}`,
      `面试官：${slot.interviewerName}`,
      `负责HR：${slot.ownerHrName ?? this.actor.name}`,
      meetingUrl ? `入会链接：${meetingUrl}` : "",
      "",
      "完成步骤：",
      ...steps.map(s => `• ${s}`),
      ...(warnings.length ? ["", "需关注：", ...warnings.map(w => `• ${w}`)] : [])
    ].filter(line => line !== undefined).join("\n");

    return { ok: true, data: body };
  }

  private async requestReschedule(slotId: string, requestedTime?: string): Promise<ToolResult> {
    let ownerHrName: string | undefined;
    try {
      const updated = await this.store.updateSlotAtomic(slotId, (slot) => {
        if (slot.status !== "scheduled") {
          throw new NotScheduledError(`${slotId} 尚未正式约面，无需申请改期。如需调整请先释放后重新创建场次。`);
        }
        assertTransition(slot, "reschedule_requested");
        return { ...slot, status: "reschedule_requested", updatedAt: new Date().toISOString() };
      });
      ownerHrName = updated.ownerHrName;
    } catch (err) {
      if (err instanceof NotScheduledError) return { ok: false, error: err.message };
      throw err;
    }
    const timeHint = requestedTime ? `，希望改到：${requestedTime}` : "";
    return {
      ok: true,
      data: `${slotId} 已登记改期申请${timeHint}。负责HR：${ownerHrName ?? "待确认"}，请HR与候选人确认后操作。`
    };
  }

  // ── 新增场次 ──────────────────────────────────────────────────────────

  private async addSlot(args: Record<string, unknown>): Promise<ToolResult> {
    const { startsAt, endsAt, scope, interviewType, round } = args as {
      startsAt: string; endsAt: string; scope?: string;
      interviewType?: "online" | "onsite"; round?: string;
    };
    const slot = await this.store.addSlotWithNextId((id) => ({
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
    }));
    const time = new Date(startsAt).toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
      weekday: "short", hour: "2-digit", minute: "2-digit"
    });
    return { ok: true, data: `已创建场次 ${slot.id}（${time}），请发「确认 ${slot.id}」完成预留` };
  }

  // ── 飞书招聘相关 ───────────────────────────────────────────────────────

  private async searchCandidate(name: string): Promise<ToolResult> {
    const talents = await searchTalent(name);
    if (talents.length === 0) return { ok: false, error: `飞书招聘中未找到候选人「${name}」，请确认姓名是否正确` };

    const results: string[] = [];
    let totalApps = 0;
    for (const talent of talents.slice(0, 5)) {
      let schoolHint = "";
      try {
        const profile = await getTalentProfile(talent.id);
        const topEdu = profile.educations[0];
        if (topEdu?.school) schoolHint = `${topEdu.degree} · ${topEdu.school}${topEdu.major ? ` · ${topEdu.major}` : ""}`;
      } catch {
        // 详情失败不影响投递列表
      }

      const apps = await listApplicationsByTalent(talent.id);
      totalApps += apps.length;
      const header = [
        `${talent.name}`,
        schoolHint ? `学历：${schoolHint}` : "",
        `人才链接：${hireTalentUrl(talent.id)}`
      ].filter(Boolean).join("\n  ");

      if (apps.length === 0) {
        results.push(`${header}\n  （暂无投递）`);
        continue;
      }
      for (const app of apps.slice(0, 5)) {
        const stageHint = app.stageType === 7 ? "（已入职）" : "";
        results.push(
          `${header}\n  职位：${app.jobTitle || "未知职位"}\n  阶段：${app.stageName || "未知"}${stageHint}\n  投递ID：${app.id}\n  投递链接：${hireApplicationUrl(app.id)}`
        );
      }
    }
    if (results.length > 0) return { ok: true, data: results.join("\n\n") };
    if (totalApps === 0) {
      return { ok: false, error: `找到人才「${name}」，但该人才下没有任何投递记录（可能尚未创建投递）` };
    }
    return { ok: false, error: `找到人才「${name}」，投递详情拉取失败，请稍后重试` };
  }

  private async getCandidateProfile(name?: string, talentId?: string): Promise<ToolResult> {
    let id = talentId?.trim() || "";
    let displayName = name?.trim() || "";
    if (!id) {
      if (!displayName) return { ok: false, error: "请提供候选人姓名或人才 ID" };
      const talents = await searchTalent(displayName);
      if (talents.length === 0) return { ok: false, error: `飞书招聘中未找到「${displayName}」` };
      if (talents.length > 1) {
        return {
          ok: true,
          data: `搜到多位同名人才，请指定是哪一位：\n` + talents.map(t => `• ${t.name}（人才ID：${t.id}）`).join("\n")
        };
      }
      id = talents[0].id;
      displayName = talents[0].name;
    }

    const profile = await getTalentProfile(id);
    const apps = await listApplicationsByTalent(id);
    const eduLines = profile.educations.length
      ? profile.educations.slice(0, 3).map(e => `• ${e.degree} · ${e.school}${e.major ? ` · ${e.major}` : ""}${e.period ? `（${e.period}）` : ""}`).join("\n")
      : "• 未填写学历";
    const appLines = apps.length
      ? apps.slice(0, 5).map(a => `• ${a.jobTitle || "未知职位"} · ${a.stageName || "未知阶段"}\n  投递ID：${a.id}\n  链接：${hireApplicationUrl(a.id)}`).join("\n")
      : "• 暂无投递";

    const text = [
      `候选人：${profile.name || displayName || id}`,
      `工作年限：${profile.experienceYears != null ? `${profile.experienceYears} 年` : "未填写"}`,
      `意向城市：${profile.preferredCities.length ? profile.preferredCities.join("、") : "未填写"}`,
      `年龄：飞书人才档案未返回生日，无法推算`,
      `学历：`,
      eduLines,
      `人才详情：${profile.talentUrl}`,
      `投递：`,
      appLines,
      `（群内默认不展示完整手机/邮箱；如需请到飞书招聘详情页查看）`
    ].join("\n");

    return { ok: true, data: text };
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
      await this.store.updateSlotAtomic(linked.id, (current) => ({
        ...current,
        updatedAt: new Date().toISOString()
      }));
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

  private async listJobs(department?: string): Promise<ToolResult> {
    const jobs = await listJobs(department);
    if (jobs.length === 0) {
      return { ok: true, data: department ? `未找到部门「${department}」下的在招职位` : "当前暂无在招职位" };
    }
    return { ok: true, data: jobs.map(j => `${j.title}（${j.departmentName || "未知部门"} · ${j.status}）`).join("\n") };
  }

  private async listInterviewPipeline(department?: string): Promise<ToolResult> {
    const { total, apps, truncated } = await listInterviewApplications(department);
    if (total === 0) {
      return {
        ok: true,
        data: department ? `部门「${department}」下暂无处于面试阶段的候选人` : "当前飞书招聘中暂无处于面试阶段的候选人"
      };
    }
    const scope = department ? `部门「${department}」` : "";
    if (truncated) {
      return {
        ok: true,
        data: `${scope}面试阶段候选人共 ${total} 位（数量较多，未逐条列出姓名；如需按具体职位查看，可缩小范围重新提问）`
      };
    }
    return {
      ok: true,
      data: `${scope}面试阶段候选人共 ${total} 位：\n` + apps.map(a => `${a.talentName || a.talentId} · ${a.departmentName || "未知部门"} · ${a.stageName}`).join("\n")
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

    await this.store.updateSlotAtomic(slotId, (current) => ({
      ...current,
      calendarEventId: event.eventId,
      updatedAt: new Date().toISOString()
    }));
    return { ok: true, data: `日历事件已创建（${status === "confirmed" ? "正式" : "暂定"}）：${event.summary}` };
  }

  private async createVideoMeeting(slotId: string): Promise<ToolResult> {
    assertHr(this.actor);
    const slot = await this.requireSlot(slotId);
    const topic = `面试：${slot.candidateName ?? "待定"} × ${slot.interviewerName}`;
    const meeting = await createMeeting(topic, slot.startsAt, slot.endsAt, slot.interviewerId);
    await this.store.updateSlotAtomic(slotId, (current) => ({
      ...current,
      meetingId: meeting.meetingId,
      meetingUrl: meeting.joinUrl,
      updatedAt: new Date().toISOString()
    }));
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
