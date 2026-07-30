import { describe, expect, it, vi, afterEach } from "vitest";

function jsonResponse(body: unknown): Response {
  return { json: async () => body } as Response;
}

/**
 * 回归：飞书 /hire/v1/talents 返回项主键是 `id`，不是 `talent_id`。
 * 之前读错字段会导致「搜到人但 id 为空 → 查投递永远空 → 误报无活跃投递」。
 */
describe("hire.ts searchTalent 字段映射", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.resetModules();
  });

  it("正确读取 id / mobile / email，不依赖不存在的 talent_id", async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "fake-token", expire: 3600 });
      }
      if (url.includes("/hire/v1/talents")) {
        return jsonResponse({
          code: 0,
          msg: "ok",
          data: {
            items: [{
              id: "talent-real-id",
              basic_info: {
                name: "王家军",
                mobile: "18000000000",
                email: "a@example.com"
              }
            }],
            has_more: false
          }
        });
      }
      throw new Error(`未预期请求：${url}`);
    }) as unknown as typeof fetch;

    const { searchTalent } = await import("../src/adapters/hire.js");
    const results = await searchTalent("王家军");
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe("talent-real-id");
    expect(results[0].name).toBe("王家军");
    expect(results[0].mobile).toBe("18000000000");
    expect(results[0].email).toBe("a@example.com");
  });

  it("没有 id 的脏数据会被过滤掉，避免后续用空 id 查投递", async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "fake-token", expire: 3600 });
      }
      if (url.includes("/hire/v1/talents")) {
        return jsonResponse({
          code: 0, msg: "ok",
          data: { items: [{ basic_info: { name: "无名氏" } }], has_more: false }
        });
      }
      throw new Error(`未预期请求：${url}`);
    }) as unknown as typeof fetch;

    const { searchTalent } = await import("../src/adapters/hire.js");
    const results = await searchTalent("无名氏");
    expect(results).toHaveLength(0);
  });
});
