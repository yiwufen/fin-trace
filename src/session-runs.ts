// 删除会话与主动停止共用同一取消入口。
export interface SessionRun {
  explorationId: string;
  abortController: AbortController;
  onCancel: () => void;
}

export const runningExplorations = new Map<string, SessionRun>();

export function cancelSession(id: string): void {
  const run = runningExplorations.get(id);
  if (!run) return;
  runningExplorations.delete(id);
  run.abortController.abort();
  run.onCancel();
}
