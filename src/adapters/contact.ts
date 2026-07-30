/**
 * 飞书通讯录适配器
 * 查询部门成员，按职务自动识别 HR / 面试官角色，同步写入 members.json
 */

import { writeFile, readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getTenantToken } from "./hire.js";
import { normalizeRoles, primaryRole, type ActorRole } from "../domain.js";

const BASE = "https://open.feishu.cn/open-apis";

async function contactGet<T>(path: string, params?: Record<string, string>): Promise<T> {
  const token = await getTenantToken();
  const url = new URL(`${BASE}${path}`);
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json() as { code: number; msg: string; data: T };
  if (data.code !== 0) throw new Error(`[contact] GET ${path} 失败: ${data.msg} (code=${data.code})`);
  return data.data;
}

const HR_KEYWORDS = ["hr", "人事", "招聘", "hrbp", "人力资源", "talent"];

function inferRole(jobTitle: string): ActorRole {
  const t = jobTitle.toLowerCase();
  return HR_KEYWORDS.some(k => t.includes(k)) ? "hr" : "interviewer";
}

export interface MemberRecord {
  openId: string;
  name: string;
  /** 主展示角色（兼容旧字段） */
  role: ActorRole;
  /** 一人可多角色；同步通讯录时默认单角色，手动配置可写多个 */
  roles?: ActorRole[];
  jobTitle?: string;
  department?: string;
}

/** 按部门名称查询成员列表 */
async function getDepartmentId(name: string): Promise<string | null> {
  try {
    const data = await contactGet<{
      department_list?: Array<{ department_id: string; name: string }>;
    }>("/contact/v3/departments/search", { query: name, page_size: "10" });
    const dept = data.department_list?.find(d => d.name.includes(name));
    return dept?.department_id ?? null;
  } catch {
    return null;
  }
}

/** 列出某部门下所有成员 */
async function listDepartmentMembers(departmentId: string): Promise<MemberRecord[]> {
  const results: MemberRecord[] = [];
  let pageToken: string | undefined;

  do {
    const params: Record<string, string> = {
      department_id: departmentId,
      page_size: "50",
      user_id_type: "open_id",
    };
    if (pageToken) params.page_token = pageToken;

    const data = await contactGet<{
      has_more: boolean;
      page_token?: string;
      items?: Array<{
        open_id: string;
        name: string;
        job_title?: string;
        department_ids?: string[];
      }>;
    }>("/contact/v3/users", params);

    for (const u of data.items ?? []) {
      const role = inferRole(u.job_title ?? "");
      results.push({
        openId: u.open_id,
        name: u.name,
        role,
        roles: [role],
        jobTitle: u.job_title,
      });
    }
    pageToken = data.has_more ? data.page_token : undefined;
  } while (pageToken);

  return results;
}

/** 同步成员：查询指定部门通讯录，合并写入 members.json */
export async function syncMembers(departmentName?: string): Promise<{
  added: number;
  updated: number;
  total: number;
  members: MemberRecord[];
}> {
  const deptName = departmentName ?? process.env.SYNC_DEPARTMENT ?? "创新业务";
  const membersFile = process.env.MEMBERS_FILE ?? "./data/members.json";

  // 加载已有配置
  let existing: MemberRecord[] = [];
  try {
    existing = JSON.parse(await readFile(membersFile, "utf8")) as MemberRecord[];
  } catch { /* 文件不存在时忽略 */ }

  const existingMap = new Map(existing.map(m => [m.openId, m]));

  // 查询部门 ID
  const deptId = await getDepartmentId(deptName);
  if (!deptId) {
    // 如果找不到部门，尝试直接用 root department
    throw new Error(`未找到部门「${deptName}」，请检查部门名称或在 .env 中设置 SYNC_DEPARTMENT`);
  }

  const fetched = await listDepartmentMembers(deptId);
  fetched.forEach(m => m.department = deptName);

  let added = 0;
  let updated = 0;

  for (const m of fetched) {
    const prev = existingMap.get(m.openId);
    if (!prev) {
      existingMap.set(m.openId, m);
      added++;
    } else {
      // 仅更新姓名和职务，不覆盖手动设置的 role / roles
      const roles = normalizeRoles(prev.roles, prev.role);
      existingMap.set(m.openId, {
        ...prev,
        name: m.name,
        jobTitle: m.jobTitle,
        roles,
        role: primaryRole(roles)
      });
      updated++;
    }
  }

  const merged = Array.from(existingMap.values());
  await mkdir(dirname(membersFile), { recursive: true });
  await writeFile(membersFile, JSON.stringify(merged, null, 2), "utf8");

  console.info(`[contact] 同步完成：新增 ${added}，更新 ${updated}，共 ${merged.length} 条`);
  return { added, updated, total: merged.length, members: fetched };
}
