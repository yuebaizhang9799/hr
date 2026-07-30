import { canActAsHr, isAdmin, type Actor, type InterviewSlot, type SlotStatus } from "./domain.js";

const allowed: Record<SlotStatus, SlotStatus[]> = {
  proposed: ["reserved", "pending", "released"],
  // reserved → pending：HR 候选人已确认时可跳过「短时占住」，直接绑定
  reserved: ["locked", "pending", "released"],
  locked: ["reserved", "pending"],
  pending: ["reserved", "scheduled"],
  scheduled: ["reschedule_requested"],
  released: [],
  reschedule_requested: ["scheduled"]
};

export function canTransition(from: SlotStatus, to: SlotStatus): boolean {
  return allowed[from].includes(to);
}

export function assertTransition(slot: InterviewSlot, to: SlotStatus): void {
  if (!canTransition(slot.status, to)) {
    throw new Error(`场次 ${slot.id} 不能从 ${slot.status} 变更为 ${to}`);
  }
}

/** 确认可约：管理员，或该场次本人（可同时是 HR） */
export function assertCanConfirm(actor: Actor, slot: InterviewSlot): void {
  if (isAdmin(actor)) return;
  if (actor.id !== slot.interviewerId) {
    throw new Error(`只有该场次的面试官可以确认 ${slot.id}`);
  }
}

export function assertHr(actor: Actor): void {
  if (!canActAsHr(actor)) {
    throw new Error("该操作需要 HR 权限");
  }
}
