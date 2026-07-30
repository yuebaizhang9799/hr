export type ActorRole = "hr" | "interviewer" | "admin";

export type SlotStatus =
  | "proposed"
  | "reserved"
  | "locked"
  | "pending"
  | "scheduled"
  | "released"
  | "reschedule_requested";

export interface Actor {
  id: string;
  name: string;
  /**
   * 主展示角色（兼容旧逻辑）：admin > hr > interviewer。
   * 鉴权请用 roles / hasRole / canActAsHr。
   */
  role: ActorRole;
  /** 一人可同时具备多个角色，如 HR + 面试官 */
  roles: ActorRole[];
  /** 消息来源群的 chat_id，私聊时为 undefined */
  chatId?: string;
}

export function normalizeRoles(roles?: ActorRole[], legacyRole?: ActorRole): ActorRole[] {
  const set = new Set<ActorRole>();
  for (const r of roles ?? []) set.add(r);
  if (legacyRole) set.add(legacyRole);
  if (set.size === 0) set.add("interviewer");
  return Array.from(set);
}

export function primaryRole(roles: ActorRole[]): ActorRole {
  if (roles.includes("admin")) return "admin";
  if (roles.includes("hr")) return "hr";
  return "interviewer";
}

export function actorRoles(actor: Actor): ActorRole[] {
  return actor.roles?.length ? actor.roles : normalizeRoles(undefined, actor.role);
}

export function hasRole(actor: Actor, role: ActorRole): boolean {
  return actorRoles(actor).includes(role);
}

export function isAdmin(actor: Actor): boolean {
  return hasRole(actor, "admin");
}

export function canActAsHr(actor: Actor): boolean {
  return isAdmin(actor) || hasRole(actor, "hr");
}

/** 从单角色或 roles 构造完整 Actor（本地模拟/测试入口用） */
export function makeActor(
  partial: Omit<Actor, "role" | "roles"> & { role?: ActorRole; roles?: ActorRole[] }
): Actor {
  const roles = normalizeRoles(partial.roles, partial.role);
  return {
    id: partial.id,
    name: partial.name,
    chatId: partial.chatId,
    roles,
    role: primaryRole(roles)
  };
}

export interface InterviewSlot {
  id: string;
  interviewerId: string;
  interviewerName: string;
  startsAt: string;
  endsAt: string;
  scope: string;
  status: SlotStatus;
  candidateName?: string;
  ownerHrId?: string;
  ownerHrName?: string;
  lockedUntil?: string;
  updatedAt: string;
  /** 飞书招聘投递 ID，绑定候选人后填入 */
  applicationId?: string;
  /** 飞书日历事件 ID，创建日历事件后填入 */
  calendarEventId?: string;
  /** 飞书视频会议 ID */
  meetingId?: string;
  /** 视频会议入会链接 */
  meetingUrl?: string;
  /** 会议室 ID */
  roomId?: string;
  /** 该场次所在的约面群 chat_id，用于定时提醒 */
  chatId?: string;
  /** 面试轮次，如「一面」「二面」 */
  round?: string;
  /** 面试形式：online / onsite */
  interviewType?: "online" | "onsite";
  /** 最近一次提醒时间 */
  lastReminderAt?: string;
}

export interface OperationLog {
  id: string;
  actor: Actor;
  rawText: string;
  intent: AgentCommand["intent"] | "unknown";
  slotIds: string[];
  result: "success" | "needs_confirmation" | "rejected" | "unknown";
  detail: string;
  createdAt: string;
}

export type AgentCommand =
  | { intent: "list_slots" }
  | { intent: "confirm_slots"; slotIds: string[] }
  | { intent: "release_slot"; slotId: string }
  | { intent: "lock_slot"; slotId: string; candidateName: string; minutes: number }
  | { intent: "bind_candidate"; slotId: string; candidateName: string }
  | { intent: "finalize_schedule"; slotId: string }
  | { intent: "request_reschedule"; slotId: string; requestedTime?: string }
  | { intent: "unknown"; reason: string };

export interface AgentReply {
  ok: boolean;
  text: string;
  command: AgentCommand;
  slots?: InterviewSlot[];
}
