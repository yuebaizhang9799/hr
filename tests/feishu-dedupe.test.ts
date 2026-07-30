import { describe, expect, it } from "vitest";
import { isDuplicateMessage } from "../src/adapters/feishu.js";
import { randomUUID } from "node:crypto";

describe("飞书重复消息去重", () => {
  it("同一个 message_id 第二次出现会被识别为重复", () => {
    const id = randomUUID();
    expect(isDuplicateMessage(id)).toBe(false); // 第一次：不是重复
    expect(isDuplicateMessage(id)).toBe(true);  // 第二次：识别为重复
  });

  it("不同的 message_id 互不影响", () => {
    const a = randomUUID();
    const b = randomUUID();
    expect(isDuplicateMessage(a)).toBe(false);
    expect(isDuplicateMessage(b)).toBe(false);
  });
});
