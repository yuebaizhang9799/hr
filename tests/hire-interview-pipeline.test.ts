import { describe, expect, it, vi, afterEach } from "vitest";

function jsonResponse(body: unknown): Response {
  return { json: async () => body } as Response;
}

/**
 * 回归测试：早期实现"拉全部活跃投递再逐条查详情判断阶段"，在候选人数量很大的
 * 租户上会打出几千个详情请求，把飞书接口频率限制打爆（真实事故）。
 * 这里验证新逻辑在候选人数量超过 DETAIL_FETCH_LIMIT 时，只统计总数、
 * 完全不调用详情接口。
 */
describe("hire.ts listInterviewApplications", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetModules();
  });

  it("候选人数量超过明细上限时只返回总数，不逐条查详情（避免打爆频率限制）", async () => {
    let detailCallCount = 0;

    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "fake-token", expire: 3600 });
      }
      if (url.includes("/hire/v1/job_processes")) {
        return jsonResponse({
          code: 0, msg: "ok",
          data: {
            items: [{ id: "proc1", stage_list: [{ id: "stage-interview", zh_name: "面试阶段", type: 4 }] }],
            has_more: false
          }
        });
      }
      if (url.includes("/hire/v1/applications") && !url.match(/applications\/[^/?]+/)) {
        // 列表接口：模拟 100 条处于面试阶段的活跃投递，远超 DETAIL_FETCH_LIMIT
        const ids = Array.from({ length: 100 }, (_, i) => `app-${i}`);
        return jsonResponse({ code: 0, msg: "ok", data: { items: ids, has_more: false } });
      }
      if (url.match(/\/hire\/v1\/applications\/[^/?]+/)) {
        detailCallCount++;
        return jsonResponse({ code: 0, msg: "ok", data: { application: { id: "x", job_id: "j1", talent_id: "t1", stage: { id: "stage-interview", zh_name: "面试阶段", type: 4 } } } });
      }
      throw new Error(`测试里出现了未预期的请求：${url}`);
    }) as unknown as typeof fetch;

    const { listInterviewApplications } = await import("../src/adapters/hire.js");
    const result = await listInterviewApplications();

    expect(result.total).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.apps).toHaveLength(0);
    expect(detailCallCount).toBe(0);
  });

  it("候选人数量不多时正常拉取明细", async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "fake-token", expire: 3600 });
      }
      if (url.includes("/hire/v1/job_processes")) {
        return jsonResponse({
          code: 0, msg: "ok",
          data: { items: [{ id: "proc1", stage_list: [{ id: "stage-interview", zh_name: "面试阶段", type: 4 }] }], has_more: false }
        });
      }
      if (url.includes("/hire/v1/jobs")) {
        return jsonResponse({
          code: 0, msg: "ok",
          data: { items: [{ id: "j1", title: "后端工程师", active_status: 1, department: { id: "d1", zh_name: "技术部" } }], has_more: false }
        });
      }
      if (url.includes("/hire/v1/applications") && !url.match(/applications\/[^/?]+/)) {
        return jsonResponse({ code: 0, msg: "ok", data: { items: ["app-1", "app-2"], has_more: false } });
      }
      if (url.match(/\/hire\/v1\/applications\/[^/?]+/)) {
        return jsonResponse({
          code: 0, msg: "ok",
          data: { application: { id: "app-1", job_id: "j1", talent_id: "t1", stage: { id: "stage-interview", zh_name: "面试阶段", type: 4 } }, job: { title: "后端工程师" }, talent: { basic_info: { name: "张三" } } }
        });
      }
      throw new Error(`测试里出现了未预期的请求：${url}`);
    }) as unknown as typeof fetch;

    const { listInterviewApplications } = await import("../src/adapters/hire.js");
    const result = await listInterviewApplications();

    expect(result.truncated).toBe(false);
    expect(result.total).toBe(2);
    expect(result.apps.length).toBeGreaterThan(0);
    expect(result.apps[0].departmentName).toBe("技术部");
  });
});
