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
  role: ActorRole;
  /** 消息来源群的 chat_id，私聊时为 undefined */
  chatId?: string;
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
