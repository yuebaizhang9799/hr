import { describe, expect, it, vi, afterEach } from "vitest";

function jsonResponse(body: unknown): Response {
  return { json: async () => body } as Response;
}

describe("hire.ts 飞书招聘列表翻页", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("listJobs 会翻到最后一页，不会只拿第一页就当作全量（回归测试：之前只取前 20/10 条导致人数远小于实际）", async () => {
    const seenPageTokens: Array<string | null> = [];

    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "fake-token", expire: 3600 });
      }

      if (url.includes("/hire/v1/jobs")) {
        const pageToken = new URL(url).searchParams.get("page_token");
        seenPageTokens.push(pageToken);

        if (!pageToken) {
          // 第一页：2 条 + 明确告知还有下一页
          return jsonResponse({
            code: 0, msg: "ok",
            data: { items: [{ id: "j1", title: "职位1", active_status: 1 }, { id: "j2", title: "职位2", active_status: 1 }], has_more: true, page_token: "p2" }
          });
        }
        if (pageToken === "p2") {
          // 第二页：还有下一页
          return jsonResponse({
            code: 0, msg: "ok",
            data: { items: [{ id: "j3", title: "职位3", active_status: 0 }], has_more: true, page_token: "p3" }
          });
        }
        if (pageToken === "p3") {
          // 第三页：最后一页
          return jsonResponse({
            code: 0, msg: "ok",
            data: { items: [{ id: "j4", title: "职位4", active_status: 1 }], has_more: false }
          });
        }
      }

      throw new Error(`测试里出现了未预期的请求：${url}`);
    }) as unknown as typeof fetch;

    const { listJobs } = await import("../src/adapters/hire.js");
    const jobs = await listJobs();

    // 三页总共 4 条，必须全部拿到——如果代码退回到"只取第一页"的旧逻辑，这里会变成 2 条
    expect(jobs).toHaveLength(4);
    expect(jobs.map(j => j.id)).toEqual(["j1", "j2", "j3", "j4"]);
    // 确认真的按 page_token 翻了三次页
    expect(seenPageTokens).toEqual([null, "p2", "p3"]);
  });
});
