/**
 * 飞书日历 + 视频会议 + 会议室 适配器
 */

import { getTenantToken } from "./hire.js";
export { getTenantToken };

// ── 主日历 ID 自动获取 ───────────────────────────────────────────────────

let primaryCalendarId: string | null = null;

/** 获取应用日历 ID（优先读环境变量；bot 使用 tenant_access_token 只能操作自身的应用日历）
 *
 * 飞书日历说明：
 * - tenant_access_token 只能访问「应用日历」（type = "application"），不能访问用户个人主日历
 * - 如需操作用户日历须用 user_access_token（MVP 暂不实现）
 * - 推荐在 .env 中设置 FEISHU_CALENDAR_ID，值为开发者后台「应用日历」的 ID
 */
export async function getPrimaryCalendarId(): Promise<string> {
  if (process.env.FEISHU_CALENDAR_ID) return process.env.FEISHU_CALENDAR_ID;
  if (primaryCalendarId) return primaryCalendarId;

  const data = await calGet<{
    calendar_list?: Array<{ calendar_id: string; type: string; summary: string }>;
  }>("/calendar/v4/calendars");

  // bot 的日历列表中 type 可能是 "application" 或 "primary"（若已被授权）
  const appCal = data.calendar_list?.find(c => c.type === "application" || c.type === "primary");
  if (!appCal) {
    throw new Error(
      "未找到可用日历。请在飞书开发者后台为应用创建「应用日历」，或在 .env 中设置 FEISHU_CALENDAR_ID"
    );
  }
  primaryCalendarId = appCal.calendar_id;
  console.info(`[calendar] 应用日历 ID：${primaryCalendarId}（${appCal.summary}，type=${appCal.type}）`);
  return primaryCalendarId;
}

const BASE = "https://open.feishu.cn/open-apis";

async function calGet<T>(path: string, params?: Record<string, string>): Promise<T> {
  const token = await getTenantToken();
  const url = new URL(`${BASE}${path}`);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let data: { code: number; msg: string; data: T };
  try {
    data = JSON.parse(text) as { code: number; msg: string; data: T };
  } catch {
    throw new Error(`[cal] GET ${path} 返回非JSON: ${text.slice(0, 200)}`);
  }
  if (data.code !== 0) throw new Error(`[cal] GET ${path} 失败: ${data.msg} (code=${data.code})`);
  return data.data;
}

async function calPost<T>(path: string, body: unknown, method = "POST"): Promise<T> {
  const token = await getTenantToken();
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: { code: number; msg: string; data: T };
  try {
    data = JSON.parse(text) as { code: number; msg: string; data: T };
  } catch {
    throw new Error(`[cal] ${method} ${path} 返回非JSON: ${text.slice(0, 200)}`);
  }
  if (data.code !== 0) throw new Error(`[cal] ${method} ${path} 失败: ${data.msg} (code=${data.code})`);
  return data.data;
}

// ── 日历事件 ────────────────────────────────────────────────────────────

export interface CalendarEventInput {
  calendarId: string;
  summary: string;
  description?: string;
  startTime: string; // ISO8601
  endTime: string;
  attendeeOpenIds?: string[];
  /** "tentative" 暂定 | "confirmed" 正式 */
  status?: "tentative" | "confirmed";
  location?: string;
}

export interface CalendarEvent {
  eventId: string;
  summary: string;
  startTime: string;
  endTime: string;
}

/** 创建日历事件（暂定或正式） */
export async function createCalendarEvent(input: CalendarEventInput): Promise<CalendarEvent> {
  const data = await calPost<{ event?: { event_id: string; summary: string; start_time?: { timestamp: string }; end_time?: { timestamp: string } } }>(
    `/calendar/v4/calendars/${input.calendarId}/events`,
    {
      summary: input.summary,
      description: input.description ?? "",
      start_time: { timestamp: String(Math.floor(new Date(input.startTime).getTime() / 1000)), timezone: "Asia/Shanghai" },
      end_time: { timestamp: String(Math.floor(new Date(input.endTime).getTime() / 1000)), timezone: "Asia/Shanghai" },
      status: input.status ?? "tentative",
      location: input.location ? { name: input.location } : undefined,
      attendee_ability: "can_see_others",
    }
  );
  const ev = data.event!;
  // Add attendees if provided
  if (input.attendeeOpenIds?.length) {
    await calPost(
      `/calendar/v4/calendars/${input.calendarId}/events/${ev.event_id}/attendees`,
      {
        attendees: input.attendeeOpenIds.map(id => ({ type: "user", user_id: id })),
        user_id_type: "open_id",
      }
    );
  }
  return {
    eventId: ev.event_id,
    summary: ev.summary,
    startTime: input.startTime,
    endTime: input.endTime,
  };
}

/** 更新日历事件状态或摘要 */
export async function updateCalendarEvent(
  calendarId: string,
  eventId: string,
  patch: { summary?: string; status?: "tentative" | "confirmed"; description?: string }
): Promise<void> {
  await calPost(
    `/calendar/v4/calendars/${calendarId}/events/${eventId}`,
    patch,
    "PATCH"
  );
}

/** 删除日历事件 */
export async function deleteCalendarEvent(calendarId: string, eventId: string): Promise<void> {
  const token = await getTenantToken();
  const res = await fetch(`${BASE}/calendar/v4/calendars/${calendarId}/events/${eventId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json() as { code: number; msg: string };
  if (data.code !== 0) throw new Error(`[cal] DELETE events/${eventId} 失败: ${data.msg} (code=${data.code})`);
}

/** 查询某用户指定时间段的忙闲 */
export async function getFreeBusy(
  userOpenIds: string[],
  timeMin: string,
  timeMax: string
): Promise<Record<string, Array<{ startTime: string; endTime: string }>>> {
  const data = await calPost<{
    free_busy_list?: Array<{
      user_id: string;
      free_busy?: Array<{ start_time: string; end_time: string }>;
    }>;
  }>("/calendar/v4/freebusy/list", {
    time_min: timeMin,
    time_max: timeMax,
    user_id_type: "open_id",
    user_ids: userOpenIds,
  });
  const result: Record<string, Array<{ startTime: string; endTime: string }>> = {};
  for (const item of data.free_busy_list ?? []) {
    result[item.user_id] = (item.free_busy ?? []).map(fb => ({
      startTime: fb.start_time,
      endTime: fb.end_time,
    }));
  }
  return result;
}

// ── 视频会议 ────────────────────────────────────────────────────────────

export interface MeetingInfo {
  meetingId: string;
  joinUrl: string;
  password?: string;
}

/** 预约飞书视频会议
 *
 * 正确接口是 POST /vc/v1/reserves/apply（不是 /vc/v1/reserves）。
 * 使用 tenant_access_token 时必须传 owner_id（会议归属人 open_id）。
 */
export async function createMeeting(
  topic: string,
  startTime: string,
  endTime: string,
  hostOpenId: string
): Promise<MeetingInfo> {
  const endSec = String(Math.floor(new Date(endTime).getTime() / 1000));
  const data = await calPost<{
    reserve?: {
      id?: string;
      url?: string;
      join_url?: string;
      password?: string;
      meeting_no?: string;
    };
  }>("/vc/v1/reserves/apply?user_id_type=open_id", {
    end_time: endSec,
    owner_id: hostOpenId,
    meeting_settings: {
      topic,
      join_meeting_permission: "anyone_can_join",
    },
  });
  const reserve = data.reserve;
  if (!reserve?.id) throw new Error("视频会议接口未返回 reserve.id");
  const joinUrl = reserve.url ?? reserve.join_url;
  if (!joinUrl) throw new Error("视频会议接口未返回入会链接");
  return {
    meetingId: reserve.id,
    joinUrl,
    password: reserve.password,
  };
}

// ── 会议室 ──────────────────────────────────────────────────────────────

export interface RoomInfo {
  roomId: string;
  name: string;
  capacity: number;
  floorName?: string;
}

/** 查询指定时间段内可用的会议室
 *
 * 飞书会议室 API 说明：
 * - 先用 /meeting_room/v1/rooms 列出所有会议室（需要权限 meeting_room:room:readonly）
 * - 再用 /meeting_room/v1/freebusy/batch_get 查询忙闲，过滤出空闲的
 * - 此处简化为直接返回会议室列表，忙闲判断留待后续实现
 */
export async function listAvailableRooms(
  _startTime: string,
  _endTime: string,
  buildingId?: string
): Promise<RoomInfo[]> {
  const params: Record<string, string> = { page_size: "20" };
  if (buildingId) params.building_id = buildingId;

  const data = await calGet<{
    rooms?: Array<{
      room_id: string;
      name: string;
      capacity: number;
      floor_name?: string;
      building_name?: string;
    }>;
    items?: Array<{
      room_id: string;
      name: string;
      capacity: number;
      floor_name?: string;
    }>;
  }>("/meeting_room/v1/rooms", params);

  const list = data.rooms ?? data.items ?? [];
  return list.map(r => ({
    roomId: r.room_id,
    name: r.name,
    capacity: r.capacity,
    floorName: r.floor_name,
  }));
}

/** 预订会议室 */
export async function bookRoom(
  roomId: string,
  calendarId: string,
  eventId: string
): Promise<void> {
  await calPost(
    `/calendar/v4/calendars/${calendarId}/events/${eventId}/attendees`,
    {
      attendees: [{ type: "resource", room_id: roomId }],
    }
  );
}

