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

/**
 * 翻页拉取某个列表接口的全部条目，直到 has_more 为 false。
 * 飞书招聘的列表接口每页最多返回 page_size 条，超过部分必须用 page_token 继续翻页，
 * 不能只取第一页就当作全量——这是之前"面试阶段人数明显偏少"的根源。
 * 不同接口的 page_size 上限不同（如 /hire/v1/jobs 最大只支持 20，其余多数为 100），
 * 调用方需按接口文档传入正确的 pageSize，否则会报 field validation failed。
 * MAX_PAGES 只是防止分页游标异常时死循环的安全阀，正常情况不会触达。
 */
async function hireGetAllPages<T>(
  path: string,
  params: Record<string, string> = {},
  pageSize = 100
): Promise<T[]> {
  const results: T[] = [];
  let pageToken: string | undefined;
  const MAX_PAGES = 200;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query: Record<string, string> = { page_size: String(pageSize), ...params };
    if (pageToken) query.page_token = pageToken;
    const data = await hireGet<{ items?: T[]; has_more?: boolean; page_token?: string }>(path, query);
    results.push(...(data.items ?? []));
    if (!data.has_more || !data.page_token) return results;
    pageToken = data.page_token;
  }
  console.warn(`[hire] ${path} 翻页超过 ${MAX_PAGES} 页仍未结束，已强制停止，数据可能不完整`);
  return results;
}

/**
 * 限制并发数地批量执行异步任务，避免几千个详情请求同时打过去触发飞书限流。
 * 单个任务失败不影响其他任务，返回结果里能看出哪些失败了。
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const current = cursor++;
      try {
        results[current] = { status: "fulfilled", value: await fn(items[current]) };
      } catch (reason) {
        results[current] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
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

export interface TalentProfile extends TalentInfo {
  experienceYears?: number;
  preferredCities: string[];
  educations: Array<{ school: string; major: string; degree: string; period: string }>;
  talentUrl: string;
}

const DEGREE_ZH: Record<number, string> = {
  1: "小学", 2: "初中", 3: "高中", 4: "中专", 5: "大专",
  6: "本科", 7: "硕士", 8: "博士", 9: "其他"
};

/** 飞书招聘后台深链（租户内打开；若打不开可用 ID 在招聘里搜索） */
export function hireTalentUrl(talentId: string): string {
  return `https://hire.feishu.cn/hire/candidates/all/talent/detail/${talentId}`;
}

export function hireApplicationUrl(applicationId: string): string {
  return `https://hire.feishu.cn/hire/candidates/all/application/detail/${applicationId}`;
}

/** 按姓名搜索人才，返回匹配列表（最多 10 条）
 *
 * 飞书 /hire/v1/talents 列表项的主键字段是 `id`（不是 `talent_id`），
 * basic_info 里手机/邮箱也是扁平字段（mobile / email），不是 mobile_list。
 * 之前读错字段会导致「找到人但 talent.id 为空 → 查投递永远返回空」的假阴性。
 */
export async function searchTalent(name: string): Promise<TalentInfo[]> {
  const data = await hireGet<{
    items?: Array<{
      id?: string;
      talent_id?: string;
      basic_info?: {
        name?: string;
        mobile?: string;
        email?: string;
        mobile_list?: Array<{ number?: string }>;
        email_list?: Array<{ email?: string }>;
      };
    }>;
  }>("/hire/v1/talents", { keyword: name, page_size: "10" });
  return (data.items ?? [])
    .map(t => ({
      id: t.id ?? t.talent_id ?? "",
      name: t.basic_info?.name ?? name,
      mobile: t.basic_info?.mobile ?? t.basic_info?.mobile_list?.[0]?.number,
      email: t.basic_info?.email ?? t.basic_info?.email_list?.[0]?.email,
    }))
    .filter(t => t.id);
}

/** 获取人才详情：学历、学校、工作年限等（年龄依赖生日字段，多数人才可能没有） */
export async function getTalentProfile(talentId: string): Promise<TalentProfile> {
  const data = await hireGet<{
    talent?: {
      id?: string;
      basic_info?: {
        name?: string;
        mobile?: string;
        email?: string;
        experience_years?: number;
        birthday?: number | string;
        preferred_city_list?: Array<{ zh_name?: string }>;
      };
      education_list?: Array<{
        school?: string;
        field_of_study?: string;
        degree?: number;
        start_time?: string;
        end_time?: string;
      }>;
    };
  }>(`/hire/v1/talents/${talentId}`);

  const t = data.talent;
  if (!t?.id) throw new Error(`未找到人才 ${talentId}`);
  const basic = t.basic_info ?? {};
  return {
    id: t.id,
    name: basic.name ?? "",
    mobile: basic.mobile,
    email: basic.email,
    experienceYears: basic.experience_years,
    preferredCities: (basic.preferred_city_list ?? []).map(c => c.zh_name ?? "").filter(Boolean),
    educations: (t.education_list ?? []).map(e => ({
      school: e.school ?? "",
      major: e.field_of_study ?? "",
      degree: DEGREE_ZH[e.degree ?? 0] ?? "未知学历",
      period: [e.start_time, e.end_time].filter(Boolean).join(" ~ "),
    })),
    talentUrl: hireTalentUrl(t.id),
  };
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
  departmentName?: string;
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

/** 获取投递详情（单条）
 *
 * /hire/v1/applications/:id 只返回 application 对象（含 job_id / talent_id / stage），
 * 不会嵌套返回 job / talent。职位名从本地职位缓存补齐，避免再打一次职位详情接口。
 */
export async function getApplication(applicationId: string): Promise<ApplicationInfo> {
  const data = await hireGet<{
    application?: {
      id: string;
      job_id: string;
      talent_id: string;
      stage?: RawStage;
      current_stage?: RawStage;
    };
  }>(`/hire/v1/applications/${applicationId}`, {
    user_id_type: "open_id",
  });
  const app = data.application!;
  const stage = parseStage(app.stage ?? app.current_stage);
  const jobTitle = await resolveJobTitle(app.job_id);
  return {
    id: app.id,
    jobId: app.job_id,
    jobTitle,
    talentId: app.talent_id,
    talentName: "",
    stageId: stage.id,
    stageName: stage.name,
    stageType: stage.type,
  };
}

/** 从职位缓存里解析职位名；缓存未命中时再单独拉一条职位详情兜底 */
async function resolveJobTitle(jobId: string): Promise<string> {
  if (!jobId) return "";
  try {
    const jobs = await fetchAllJobs();
    const hit = jobs.find(j => j.id === jobId);
    if (hit?.title) return hit.title;
  } catch {
    // 缓存拉取失败时走单条兜底
  }
  try {
    const data = await hireGet<{ job?: { title?: string } }>(`/hire/v1/jobs/${jobId}`);
    return data.job?.title ?? "";
  } catch {
    return "";
  }
}

/** 查询某人才下的投递列表（同样只返回 ID，逐个取详情；已翻页取全量） */
export async function listApplicationsByTalent(talentId: string): Promise<ApplicationInfo[]> {
  const ids = await hireGetAllPages<string>("/hire/v1/applications", { talent_id: talentId });
  if (ids.length === 0) return [];

  const settled = await mapWithConcurrency(ids, 8, id => getApplication(id));
  return settled
    .filter((r): r is PromiseFulfilledResult<ApplicationInfo> => r.status === "fulfilled")
    .map(r => r.value);
}

interface JobProcessStage {
  id: string;
  zh_name?: string;
  type?: number;
}

interface JobProcess {
  id: string;
  stage_list?: JobProcessStage[];
}

const INTERVIEW_STAGE_IDS_TTL = 30 * 60 * 1000;
let interviewStageIdsCache: { ids: string[]; cachedAt: number } | null = null;
let interviewStageIdsInFlight: Promise<string[]> | null = null;

/**
 * 拿到全租户所有招聘流程下"面试型"（stage type=4）阶段的 stage_id 集合。
 * 结果会缓存 30 分钟——招聘流程配置极少变化，不需要每次查询都重新拉取。
 *
 * 用 in-flight promise 去重：群里短时间内连续问好几个问题时，如果不去重，
 * 每条消息都会各自触发一次全量拉取，等于把同一份数据重复请求好几遍，
 * 白白增加飞书接口压力和响应时间。
 */
async function getInterviewStageIds(): Promise<string[]> {
  if (interviewStageIdsCache && Date.now() - interviewStageIdsCache.cachedAt < INTERVIEW_STAGE_IDS_TTL) {
    return interviewStageIdsCache.ids;
  }
  if (interviewStageIdsInFlight) return interviewStageIdsInFlight;

  interviewStageIdsInFlight = (async () => {
    const startedAt = Date.now();
    const processes = await hireGetAllPages<JobProcess>("/hire/v1/job_processes");
    const ids = new Set<string>();
    for (const p of processes) {
      for (const s of p.stage_list ?? []) {
        if (s.type === 4 && s.id) ids.add(s.id);
      }
    }
    const list = [...ids];
    interviewStageIdsCache = { ids: list, cachedAt: Date.now() };
    console.info(`[hire] 招聘流程共 ${processes.length} 个，面试型阶段 ${list.length} 个，耗时 ${Date.now() - startedAt}ms`);
    return list;
  })();

  try {
    return await interviewStageIdsInFlight;
  } finally {
    interviewStageIdsInFlight = null;
  }
}

export interface InterviewPipelineResult {
  /** 实际处于面试阶段的投递总数（永远准确，不受下面 apps 是否截断的影响） */
  total: number;
  /** 候选人明细（含姓名、职位、部门）；数量太大时为空数组，避免为了拿名字挨个查详情拖垮响应 */
  apps: ApplicationInfo[];
  /** true 表示 total 很大，出于性能考虑没有逐条拉取详情，apps 为空 */
  truncated: boolean;
}

/** 明细拉取的数量上限：超过这个数就只给总数，不逐条查详情人名，
 *  否则几千条详情请求会拖慢响应甚至撞飞书接口频率限制。 */
const DETAIL_FETCH_LIMIT = 60;

/** 查询当前处于面试阶段的投递列表
 *
 * 早期实现是"拉全部活跃投递 ID 再逐个查详情判断阶段"——但该租户活跃投递高达
 * 8000+ 条，逐条查详情会在几分钟内把 /hire/v1/applications/:id 接口的频率限制
 * （1000次/分钟）打爆，导致后续所有请求（包括无关的查职位）全部失败。
 *
 * 正确做法分两步：
 * 1. 先查招聘流程配置拿到"面试型"阶段的 stage_id，用 stage_id（+ 可选 job_id）
 *    直接过滤投递列表接口——服务端已经按阶段/职位筛好了，总数是准确的，且完全
 *    不需要查详情。
 * 2. 只有在候选人数量不多时，才逐条查详情拿姓名用于展示；数量很大时只给总数，
 *    不做详情拉取，避免几千次请求拖垮响应。
 *
 * departmentKeyword：按部门名称过滤。投递列表接口本身不支持部门筛选，但支持
 * job_id 筛选，所以这里先按部门找出职位 ID 列表，再按 job_id + stage_id 精确
 * 过滤——不需要为了判断部门而挨个查详情。
 */
export async function listInterviewApplications(departmentKeyword?: string): Promise<InterviewPipelineResult> {
  const startedAt = Date.now();
  const stageIds = await getInterviewStageIds();
  if (stageIds.length === 0) {
    console.warn("[hire] 未找到任何面试型阶段配置，请检查 hire:job_process:readonly 权限");
    return { total: 0, apps: [], truncated: false };
  }

  let ids: string[];
  if (departmentKeyword) {
    const jobs = await listJobs(departmentKeyword);
    if (jobs.length === 0) return { total: 0, apps: [], truncated: false };
    const pairs = jobs.flatMap(j => stageIds.map(stageId => ({ jobId: j.id, stageId })));
    const idLists = await mapWithConcurrency(pairs, 10, ({ jobId, stageId }) =>
      hireGetAllPages<string>("/hire/v1/applications", { job_id: jobId, stage_id: stageId, active_status: "1" })
    );
    ids = [...new Set(
      idLists.filter((r): r is PromiseFulfilledResult<string[]> => r.status === "fulfilled").flatMap(r => r.value)
    )];
  } else {
    const idLists = await Promise.all(
      stageIds.map(stageId => hireGetAllPages<string>("/hire/v1/applications", { stage_id: stageId, active_status: "1" }))
    );
    ids = [...new Set(idLists.flat())];
  }

  console.info(`[hire] listInterviewApplications 按 ${stageIds.length} 个面试型阶段${departmentKeyword ? `+部门「${departmentKeyword}」` : ""}过滤，共 ${ids.length} 条投递 ID`);
  if (ids.length === 0) return { total: 0, apps: [], truncated: false };

  if (ids.length > DETAIL_FETCH_LIMIT) {
    console.info(`[hire] 候选人数量 ${ids.length} 超过明细拉取上限 ${DETAIL_FETCH_LIMIT}，仅返回总数`);
    return { total: ids.length, apps: [], truncated: true };
  }

  const [settled, departmentMap] = await Promise.all([
    mapWithConcurrency(ids, 5, id => getApplication(id)),
    getJobDepartmentMap(),
  ]);
  const apps = settled
    .filter((r): r is PromiseFulfilledResult<ApplicationInfo> => r.status === "fulfilled")
    .map(r => ({ ...r.value, departmentName: departmentMap.get(r.value.jobId) ?? "" }))
    .filter(a => a.stageType === 4);
  const failedCount = settled.length - apps.length;
  if (failedCount > 0) {
    console.warn(`[hire] ${failedCount} 条投递详情拉取失败或阶段不符，已跳过`);
  }

  const costMs = Date.now() - startedAt;
  console.info(`[hire] 面试阶段投递：${apps.length} 条明细（共 ${ids.length} 条候选，耗时 ${costMs}ms）`);
  return { total: ids.length, apps, truncated: false };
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
  departmentName: string;
}

interface RawJob {
  id: string;
  title: string;
  active_status?: number;
  department?: { id?: string; zh_name?: string };
}

const JOBS_CACHE_TTL = 10 * 60 * 1000;
let jobsCache: { jobs: JobInfo[]; cachedAt: number } | null = null;
let jobsInFlight: Promise<JobInfo[]> | null = null;

/**
 * /hire/v1/jobs 不支持按部门/状态筛选，只能全量翻页（page_size 上限 20），
 * 该租户有几百个历史职位，全量拉一次要十来秒。用 in-flight promise 去重，
 * 避免群里连续几条消息同时触发好几次重复的全量拉取。
 */
async function fetchAllJobs(): Promise<JobInfo[]> {
  if (jobsCache && Date.now() - jobsCache.cachedAt < JOBS_CACHE_TTL) return jobsCache.jobs;
  if (jobsInFlight) return jobsInFlight;

  jobsInFlight = (async () => {
    const startedAt = Date.now();
    const jobs = await hireGetAllPages<RawJob>("/hire/v1/jobs", {}, 20);
    const mapped = jobs.map(j => ({
      id: j.id,
      title: j.title,
      status: j.active_status === 1 ? "招募中" : "暂停",
      departmentName: j.department?.zh_name ?? "",
    }));
    jobsCache = { jobs: mapped, cachedAt: Date.now() };
    console.info(`[hire] 职位全量拉取完成，共 ${mapped.length} 条，耗时 ${Date.now() - startedAt}ms`);
    return mapped;
  })();

  try {
    return await jobsInFlight;
  } finally {
    jobsInFlight = null;
  }
}

/** 获取在招职位列表，可选按部门名称模糊过滤（如"创新业务"） */
export async function listJobs(departmentKeyword?: string): Promise<JobInfo[]> {
  const jobs = await fetchAllJobs();
  if (!departmentKeyword) return jobs;
  const kw = departmentKeyword.toLowerCase();
  return jobs.filter(j => j.departmentName.toLowerCase().includes(kw));
}

/** 职位 ID → 部门名称的映射，供投递按部门过滤复用（避免重复拉取职位列表） */
async function getJobDepartmentMap(): Promise<Map<string, string>> {
  const jobs = await fetchAllJobs();
  return new Map(jobs.map(j => [j.id, j.departmentName]));
}
