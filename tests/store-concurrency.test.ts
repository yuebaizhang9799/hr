import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "../src/store.js";
import { assertTransition } from "../src/state-machine.js";
import type { InterviewSlot } from "../src/domain.js";

describe("JsonStore 并发与超时", () => {
  let dir: string;
  let file: string;
  let store: JsonStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "hr-agent-store-test-"));
    file = join(dir, "state.json");
    store = new JsonStore(file);
    // 确保种子数据已落盘，且 S01 处于 reserved 状态，便于后续锁定
    await store.updateSlotAtomic("S01", (slot) => ({ ...slot, status: "reserved" as const }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function lock(candidateName: string): Promise<InterviewSlot> {
    return store.updateSlotAtomic("S01", (slot) => {
      assertTransition(slot, "locked");
      return {
        ...slot,
        status: "locked",
        candidateName,
        lockedUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });
  }

  it("两个并发锁定请求，只有一个成功，另一个必须报错而不是静默覆盖", async () => {
    const results = await Promise.allSettled([lock("张三"), lock("李四")]);

    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const finalSlot = await store.getSlot("S01");
    // 最终状态必须和"成功"的那一次一致，不能是两次写入互相覆盖出的第三种结果
    const winner = (fulfilled[0] as PromiseFulfilledResult<InterviewSlot>).value;
    expect(finalSlot?.candidateName).toBe(winner.candidateName);
  });

  it("过期的锁定会在下一次读取时自动释放回 reserved", async () => {
    await store.updateSlotAtomic("S01", (slot) => ({
      ...slot,
      status: "locked",
      candidateName: "张三",
      lockedUntil: new Date(Date.now() - 1000).toISOString(), // 已过期
      updatedAt: new Date().toISOString(),
    }));

    const slot = await store.getSlot("S01");
    expect(slot?.status).toBe("reserved");
    expect(slot?.candidateName).toBeUndefined();
    expect(slot?.lockedUntil).toBeUndefined();
  });

  it("未过期的锁定不会被提前释放", async () => {
    await store.updateSlotAtomic("S01", (slot) => ({
      ...slot,
      status: "locked",
      candidateName: "张三",
      lockedUntil: new Date(Date.now() + 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const slot = await store.getSlot("S01");
    expect(slot?.status).toBe("locked");
    expect(slot?.candidateName).toBe("张三");
  });
});
