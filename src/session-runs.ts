// 删除会话与主动停止共用同一取消入口。
export interface SessionRun {
  explorationId: string;
  abortController: AbortController;
  onCancel: () => void;
}

export const runningExplorations = new Map<string, SessionRun>();

// 取消请求可能先于同轮 POST 到达，短期记录该轮次，不阻塞其他轮次。
const cancelled = new Set<string>();

export function wasCancelled(id: string, turn: string): boolean {
  return cancelled.has(JSON.stringify([id, turn]));
}

export function cancelSession(id: string, turn?: string): void {
  if (turn) {
    const key = JSON.stringify([id, turn]);
    if (!cancelled.has(key)) {
      cancelled.add(key);
      setTimeout(() => cancelled.delete(key), 5 * 60_000).unref();
    }
  }
  const run = runningExplorations.get(id);
  if (!run || (turn && turn !== run.explorationId)) return;
  runningExplorations.delete(id);
  run.abortController.abort();
  run.onCancel();
}
