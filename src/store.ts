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

  async listSlots(): Promise<InterviewSlot[]> {
    return (await this.load()).slots;
  }

  async getSlot(id: string): Promise<InterviewSlot | undefined> {
    return (await this.load()).slots.find(slot => slot.id === id);
  }

  async updateSlot(updated: InterviewSlot): Promise<void> {
    const state = await this.load();
    const index = state.slots.findIndex(slot => slot.id === updated.id);
    if (index < 0) throw new Error(`场次 ${updated.id} 不存在`);
    state.slots[index] = updated;
    await this.save(state);
  }

  async addSlot(slot: InterviewSlot): Promise<void> {
    const state = await this.load();
    if (state.slots.find(s => s.id === slot.id)) {
      throw new Error(`场次 ${slot.id} 已存在`);
    }
    state.slots.push(slot);
    await this.save(state);
  }

  async nextSlotId(): Promise<string> {
    const state = await this.load();
    const nums = state.slots
      .map(s => parseInt(s.id.replace(/^S/, ""), 10))
      .filter(n => !isNaN(n));
    const max = nums.length > 0 ? Math.max(...nums) : 0;
    return `S${String(max + 1).padStart(2, "0")}`;
  }

  async appendLog(log: OperationLog): Promise<void> {
    const state = await this.load();
    state.logs.push(log);
    await this.save(state);
  }
}
