import { randomBytes } from "node:crypto";
import { nowSec } from "#server/utils.ts";

/**
 * 面板里的"耗时动作"任务表。
 *
 * 为什么需要：生图自检要真的让上游画一张图，几十秒很正常；
 * 如果套了 CDN / 反代（常见 30~60s 超时），同步等结果必然被切断。
 * 所以改成：起任务 → 立刻返回 taskId → 前端轮询。
 */
export type TaskStatus = "running" | "done" | "error";

export interface PanelTask<T = any> {
  id: string;
  kind: string;
  status: TaskStatus;
  startedAt: number;
  finishedAt: number | null;
  /** 已完成时的结果 */
  result: T | null;
  error: string | null;
}

const TTL_SEC = 600;
const tasks = new Map<string, PanelTask>();

function sweep(): void {
  const cutoff = nowSec() - TTL_SEC;
  for (const [id, t] of tasks) {
    if ((t.finishedAt ?? t.startedAt) < cutoff) tasks.delete(id);
  }
}

/** 起一个后台任务；fn 抛错就记成 error 状态 */
export function startTask<T>(kind: string, fn: () => Promise<T>): PanelTask<T> {
  sweep();
  const task: PanelTask<T> = {
    id: "task_" + randomBytes(8).toString("hex"),
    kind,
    status: "running",
    startedAt: nowSec(),
    finishedAt: null,
    result: null,
    error: null
  };
  tasks.set(task.id, task as PanelTask);
  void (async () => {
    try {
      task.result = await fn();
      task.status = "done";
    } catch (e: any) {
      task.status = "error";
      task.error = String(e?.message ?? e);
    } finally {
      task.finishedAt = nowSec();
    }
  })();
  return task;
}

export function getTask(id: string): PanelTask | null {
  return tasks.get(id) ?? null;
}

export function listTasks(kind?: string): PanelTask[] {
  return [...tasks.values()].filter((t) => !kind || t.kind === kind).sort((a, b) => b.startedAt - a.startedAt);
}

/** 测试用 */
export function resetTasks(): void {
  tasks.clear();
}
