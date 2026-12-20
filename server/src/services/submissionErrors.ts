export type SubmissionFailureKind = 'writer_occupied' | 'not_started' | 'uncertain' | 'failed';

export class SubmissionFailure extends Error {
  constructor(readonly kind: SubmissionFailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SubmissionFailure';
  }
}

// Legacy text recognition belongs at the untyped CLI/RPC boundary, before display translation.
export function submissionFailureKind(error: unknown): SubmissionFailureKind {
  if (error instanceof SubmissionFailure) return error.kind;
  const message = error instanceof Error ? error.message : String(error);
  // -32010 races the status heuristic: the session accepted a turn between the
  // idle check and the submit. It means "not sent, still busy", never a failure.
  if (/active (?:writer|write handle)|正在桌面执行|当前任务仍在运行|(?:DeepSeek|ZCode) 桌面会话仍在运行|任务仍在运行，请将消息加入队列|A prompt is already running for this session|Session runtime is not ready/i.test(message)) return 'writer_occupied';
  if (/timeout|timed out|EPIPE|ECONNRESET|ETIMEDOUT|broken pipe|超时|退出|closed|disconnect|断开|连接中断|已关闭|结果待确认/i.test(message)) return 'uncertain';
  return 'failed';
}

export function isWriterOccupied(error: unknown): boolean {
  return submissionFailureKind(error) === 'writer_occupied';
}
