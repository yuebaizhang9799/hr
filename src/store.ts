import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { InterviewSlot, OperationLog } from "./domain.js";

interface StoreState {
  slots: InterviewSlot[];
  logs: OperationLog[];
}

const now = new Date().toISOString();
const seed: StoreState = {
  slots: [
    {
      id: "S01",
      interviewerId: "interviewer-1",
      interviewerName: "周敏",
      startsAt: "2026-07-28T14:00:00+08:00",
      endsAt: "2026-07-28T15:00:00+08:00",
      scope: "产品相关岗位",
      status: "proposed",
      updatedAt: now
    },
    {
      id: "S02",
      interviewerId: "interviewer-1",
      interviewerName: "周敏",
      startsAt: "2026-07-29T11:00:00+08:00",
      endsAt: "2026-07-29T12:00:00+08:00",
      scope: "产品相关岗位",
      status: "proposed",
      updatedAt: now
    },
    {
      id: "S03",
      interviewerId: "interviewer-1",
      interviewerName: "周敏",
      startsAt: "2026-07-30T16:00:00+08:00",
      endsAt: "2026-07-30T17:00:00+08:00",
      scope: "产品相关岗位",
      status: "proposed",
      updatedAt: now
    }
  ],
  logs: []
};

export class JsonStore {
  constructor(private readonly file: string) {}

  /**
   * 进程内排队锁：保证同一时刻只有一次"读取 → 校验 → 写入"在执行。
   * 这是单进程 JSON 文件存储下，防止并发请求基于同一份旧数据分别写入、
   * 互相覆盖（如两个 HR 同时锁定同一场次）的必要手段。
   * 注意：这不能防止多个进程/多台机器同时写同一个文件，MVP 阶段单进程部署下足够。
   */
  private queue: Promise<unknown> = Promise.resolve();

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async load(): Promise<StoreState> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as StoreState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.save(seed);
      return structuredClone(seed);
    }
  }

  private async save(state: StoreState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(state, null, 2), "utf8");
  }

  /**
   * 释放已过期的锁定场次（locked 且 lockedUntil 已过），回退到 reserved。
   * 返回是否发生了变更，调用方据此决定是否需要落盘。
   */
  private releaseExpiredLocks(state: StoreState): boolean {
    const nowMs = Date.now();
    let changed = false;
    for (const slot of state.slots) {
      if (slot.status === "locked" && slot.lockedUntil && new Date(slot.lockedUntil).getTime() <= nowMs) {
        slot.status = "reserved";
        slot.candidateName = undefined;
        slot.ownerHrId = undefined;
        slot.ownerHrName = undefined;
        slot.lockedUntil = undefined;
        slot.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    return changed;
  }

  async listSlots(): Promise<InterviewSlot[]> {
    return this.runExclusive(async () => {
      const state = await this.load();
      if (this.releaseExpiredLocks(state)) await this.save(state);
      return state.slots;
    });
  }

  async getSlot(id: string): Promise<InterviewSlot | undefined> {
    return this.runExclusive(async () => {
      const state = await this.load();
      if (this.releaseExpiredLocks(state)) await this.save(state);
      return state.slots.find(slot => slot.id === id);
    });
  }

  /**
   * 原子性更新单个场次：在同一次独占访问里完成"读取最新状态 → updater 内校验 → 写入"。
   * updater 拿到的一定是队列里排到它时的最新数据，校验和写入之间不会被其他请求插入，
   * 从根本上避免了"先检查后写入"（TOCTOU）导致的并发覆盖。
   * updater 里应当调用 assertTransition / 权限校验等，校验失败直接 throw。
   */
  async updateSlotAtomic(id: string, updater: (current: InterviewSlot) => InterviewSlot): Promise<InterviewSlot> {
    return this.runExclusive(async () => {
      const state = await this.load();
      this.releaseExpiredLocks(state);
      const index = state.slots.findIndex(slot => slot.id === id);
      if (index < 0) throw new Error(`场次 ${id} 不存在`);
      const updated = updater(state.slots[index]);
      state.slots[index] = updated;
      await this.save(state);
      return updated;
    });
  }

  /** 直接整体替换某场次（用于附加日历/会议室等非状态机字段，不涉及状态转换校验时使用） */
  async updateSlot(updated: InterviewSlot): Promise<void> {
    await this.runExclusive(async () => {
      const state = await this.load();
      const index = state.slots.findIndex(slot => slot.id === updated.id);
      if (index < 0) throw new Error(`场次 ${updated.id} 不存在`);
      state.slots[index] = updated;
      await this.save(state);
    });
  }

  async addSlot(slot: InterviewSlot): Promise<void> {
    await this.runExclusive(async () => {
      const state = await this.load();
      if (state.slots.find(s => s.id === slot.id)) {
        throw new Error(`场次 ${slot.id} 已存在`);
      }
      state.slots.push(slot);
      await this.save(state);
    });
  }

  private nextSlotIdFrom(state: StoreState): string {
    const nums = state.slots
      .map(s => parseInt(s.id.replace(/^S/, ""), 10))
      .filter(n => !isNaN(n));
    const max = nums.length > 0 ? Math.max(...nums) : 0;
    return `S${String(max + 1).padStart(2, "0")}`;
  }

  async nextSlotId(): Promise<string> {
    return this.runExclusive(async () => {
      const state = await this.load();
      return this.nextSlotIdFrom(state);
    });
  }

  /**
   * 生成新场次 ID 并写入，整个过程在同一次独占访问里完成，
   * 避免两个面试官同时新增场次时各自算出相同的下一个 ID 导致冲突。
   */
  async addSlotWithNextId(factory: (id: string) => InterviewSlot): Promise<InterviewSlot> {
    return this.runExclusive(async () => {
      const state = await this.load();
      const id = this.nextSlotIdFrom(state);
      const slot = factory(id);
      state.slots.push(slot);
      await this.save(state);
      return slot;
    });
  }

  async appendLog(log: OperationLog): Promise<void> {
    await this.runExclusive(async () => {
      const state = await this.load();
      state.logs.push(log);
      await this.save(state);
    });
  }
}
