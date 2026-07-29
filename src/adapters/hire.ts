/**
 * 飞书招聘 OpenAPI 适配器
 * 使用 tenant_access_token（应用身份权限）调用所有接口
 */

const BASE = "https://open.feishu.cn/open-apis";

interface TokenCache {
  token: string;
  expiresAt: number;
}

let tokenCache: TokenCache | null = null;

export async function getTenantToken(): Promise<string> {
  if (tokenCache && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }
  const res = await fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      app_id: process.env.FEISHU_APP_ID,
      app_secret: process.env.FEISHU_APP_SECRET,
    }),
  });
  const data = await res.json() as { tenant_access_token: string; expire: number; code: number; msg: string };
  if (data.code !== 0) throw new Error(`获取 token 失败: ${data.msg}`);
  tokenCache = { token: data.tenant_access_token, expiresAt: Date.now() + data.expire * 1000 };
  return tokenCache.token;
}

async function hireGet<T>(path: string, params?: Record<string, string>): Promise<T> {
  const token = await getTenantToken();
  const url = new URL(`${BASE}${path}`);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const raw = await res.json() as { code: number; msg: string; data: T; error?: unknown };
  if (raw.code !== 0) {
    console.error(`[hire] GET ${path} 失败:`, JSON.stringify({ code: raw.code, msg: raw.msg, error: raw.error }));
    throw new Error(`[hire] ${path} 失败: ${raw.msg} (code=${raw.code})`);
  }
  return raw.data;
}

async function hirePost<T>(path: string, body: unknown): Promise<T> {
  const token = await getTenantToken();
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json() as { code: number; msg: string; data: T; error?: unknown };
  if (data.code !== 0) {
    console.error(`[hire] POST ${path} 失败:`, JSON.stringify({ code: data.code, msg: data.msg, error: data.error }));
    throw new Error(`[hire] POST ${path} 失败: ${data.msg} (code=${data.code})`);
  }
  return data.data;
}

// ── 人才 ──────────────────────────────────────────────────────────────────

export interface TalentInfo {
  id: string;
  name: string;
  mobile?: string;
  email?: string;
}

/** 按姓名搜索人才，返回匹配列表（最多 10 条） */
export async function searchTalent(name: string): Promise<TalentInfo[]> {
  const data = await hireGet<{
    items?: Array<{
      talent_id: string;
      basic_info?: {
        name?: string;
        mobile_list?: Array<{ number?: string }>;
        email_list?: Array<{ email?: string }>;
      };
    }>;
  }>("/hire/v1/talents", { keyword: name, page_size: "10" });
  return (data.items ?? []).map(t => ({
    id: t.talent_id,
    name: t.basic_info?.name ?? name,
    mobile: t.basic_info?.mobile_list?.[0]?.number,
    email: t.basic_info?.email_list?.[0]?.email,
  }));
}

// ── 投递 ──────────────────────────────────────────────────────────────────

export interface ApplicationInfo {
  id: string;
  jobId: string;
  jobTitle: string;
  talentId: string;
  talentName: string;
  stageId: string;
  stageName: string;
  stageType: number;
}

/** 飞书招聘投递列表的 stage 字段（列表 API 用 current_stage，详情 API 用 stage） */
interface RawStage {
  id: string;
  zh_name?: string;
  name?: string; // 部分接口返回 name 而非 zh_name
  type?: number;
}

function parseStage(s?: RawStage): { id: string; name: string; type: number } {
  return {
    id: s?.id ?? "",
    name: s?.zh_name ?? s?.name ?? "",
    type: s?.type ?? 0,
  };
}

/** 获取投递详情（单条，包含职位和人才信息） */
export async function getApplication(applicationId: string): Promise<ApplicationInfo> {
  const data = await hireGet<{
    application?: {
      id: string;
      job_id: string;
      talent_id: string;
      // 详情 API 返回 stage
      stage?: RawStage;
      current_stage?: RawStage;
    };
    job?: { title: string };
    talent?: { basic_info?: { name?: string } };
  }>(`/hire/v1/applications/${applicationId}`, {
    user_id_type: "open_id",
  });
  const app = data.application!;
  const stage = parseStage(app.stage ?? app.current_stage);
  return {
    id: app.id,
    jobId: app.job_id,
    jobTitle: data.job?.title ?? "",
    talentId: app.talent_id,
    talentName: data.talent?.basic_info?.name ?? "",
    stageId: stage.id,
    stageName: stage.name,
    stageType: stage.type,
  };
}

/** 查询某人才下的投递列表（同样只返回 ID，逐个取详情） */
export async function listApplicationsByTalent(talentId: string): Promise<ApplicationInfo[]> {
  const data = await hireGet<{
    items?: string[];
    has_more?: boolean;
  }>("/hire/v1/applications", { talent_id: talentId, page_size: "20" });

  const ids = data.items ?? [];
  if (ids.length === 0) return [];

  const details = await Promise.allSettled(ids.slice(0, 10).map(id => getApplication(id)));
  return details.filter(r => r.status === "fulfilled").map(r => (r as PromiseFulfilledResult<ApplicationInfo>).value);
}

/** 查询当前处于面试阶段的投递列表
 *
 * 飞书招聘 /hire/v1/applications 列表 API 只返回 ID 数组（字符串），
 * 需逐个调详情接口获取 stage 信息，最多取前 20 条。
 */
export async function listInterviewApplications(): Promise<ApplicationInfo[]> {
  const data = await hireGet<{
    items?: string[]; // API 实际返回 application_id 字符串数组
    has_more?: boolean;
  }>("/hire/v1/applications", { page_size: "20" });

  const ids = data.items ?? [];
  console.info(`[hire] listInterviewApplications 获取 ${ids.length} 个投递 ID`);
  if (ids.length === 0) return [];

  // 并发获取详情（最多 10 条，避免并发过高）
  const batch = ids.slice(0, 10);
  const details = await Promise.allSettled(batch.map(id => getApplication(id)));

  const allApps = details
    .filter(r => r.status === "fulfilled")
    .map(r => (r as PromiseFulfilledResult<ApplicationInfo>).value);

  // 打印前3条的阶段分布，便于排查
  console.info("[hire] 投递阶段分布（前3条）:", allApps.slice(0, 3).map(a =>
    `${a.id.slice(-6)} → stageType=${a.stageType} stageName=${a.stageName || "(空)"}`
  ).join(" | "));

  const results = allApps.filter(a => a.stageType === 4);
  console.info(`[hire] 面试阶段投递：${results.length} 条（共拉取 ${allApps.length} 条详情）`);
  return results;
}

// ── 阶段推进 ──────────────────────────────────────────────────────────────

interface StageInfo { id: string; name: string; type: number }

const stageCache = new Map<string, { stages: StageInfo[]; cachedAt: number }>();
const STAGE_CACHE_TTL = 30 * 60 * 1000;

/** 获取某职位的招聘流程阶段列表 */
export async function getJobStages(jobId: string): Promise<StageInfo[]> {
  const cached = stageCache.get(jobId);
  if (cached && Date.now() - cached.cachedAt < STAGE_CACHE_TTL) return cached.stages;

  // 飞书招聘职位详情：GET /hire/v1/jobs/{job_id}
  // 阶段列表在 job.process_type_list 或通过单独的 /hire/v1/jobs/{job_id}/stages 接口
  const data = await hireGet<{
    job?: {
      id: string;
      process_type?: number;
      process_type_list?: Array<{ id: string; zh_name: string; type: number }>;
    };
  }>(`/hire/v1/jobs/${jobId}`);

  const stages: StageInfo[] = (data.job?.process_type_list ?? []).map(s => ({
    id: s.id,
    name: s.zh_name,
    type: s.type,
  }));

  console.info(`[hire] 职位 ${jobId} 阶段列表:`, stages.map(s => `${s.name}(type=${s.type})`).join(", ") || "（空）");
  stageCache.set(jobId, { stages, cachedAt: Date.now() });
  return stages;
}

/** 按名称模糊匹配阶段 ID */
export async function resolveStageId(jobId: string, targetName: string): Promise<string> {
  const stages = await getJobStages(jobId);
  const lower = targetName.toLowerCase();

  let match = stages.find(s => s.name === targetName);
  if (!match) match = stages.find(s => s.name.toLowerCase().includes(lower) || lower.includes(s.name.toLowerCase()));
  if (!match) {
    const keywords: Record<string, string[]> = {
      "offer": ["offer", "口头"],
      "淘汰": ["淘汰", "不合适", "未通过", "拒绝"],
      "入职": ["入职", "已入职", "onboard"],
    };
    for (const [key, kws] of Object.entries(keywords)) {
      if (kws.some(k => lower.includes(k))) {
        match = stages.find(s => s.name.toLowerCase().includes(key));
        if (match) break;
      }
    }
  }

  if (!match) {
    const available = stages.map(s => s.name).join("、") || "（无法获取，请检查职位流程配置）";
    throw new Error(`未找到阶段「${targetName}」，该职位可用阶段：${available}`);
  }
  return match.id;
}

/** 推进投递阶段（自动解析阶段名称 → stage_id） */
export async function transferStage(applicationId: string, targetStageName: string): Promise<{ stageName: string }> {
  const app = await getApplication(applicationId);
  const stageId = await resolveStageId(app.jobId, targetStageName);

  await hirePost(`/hire/v1/applications/${applicationId}/transfer_stage`, {
    stage_id: stageId,
  });

  const stages = await getJobStages(app.jobId);
  const matched = stages.find(s => s.id === stageId);
  return { stageName: matched?.name ?? targetStageName };
}

// ── 面试记录 ──────────────────────────────────────────────────────────────

export interface InterviewRecord {
  id: string;
  beginTime: number;
  endTime: number;
  round: number;
  interviewers: Array<{ userId: string; name?: string }>;
}

/** 获取某投递的面试记录 */
export async function listInterviewsByApplication(applicationId: string): Promise<InterviewRecord[]> {
  const data = await hireGet<{
    items?: Array<{
      id: string;
      begin_time: number;
      end_time: number;
      round: number;
      interview_record_list?: Array<{ user_id?: string }>;
    }>;
  }>("/hire/v1/interviews", { application_id: applicationId, page_size: "20" });
  return (data.items ?? []).map(item => ({
    id: item.id,
    beginTime: item.begin_time,
    endTime: item.end_time,
    round: item.round,
    interviewers: (item.interview_record_list ?? []).map(r => ({ userId: r.user_id ?? "" })),
  }));
}

// ── 职位 ─────────────────────────────────────────────────────────────────

export interface JobInfo {
  id: string;
  title: string;
  status: string;
}

/** 获取在招职位列表（page_size 上限 20） */
export async function listJobs(): Promise<JobInfo[]> {
  const data = await hireGet<{
    items?: Array<{ id: string; title: string; active_status?: number }>;
    has_more?: boolean;
  }>("/hire/v1/jobs", { page_size: "20" });
  return (data.items ?? []).map(j => ({
    id: j.id,
    title: j.title,
    status: j.active_status === 1 ? "招募中" : "暂停",
  }));
}
