import {isWriterOccupied} from './submissionErrors.js';
export {isWriterOccupied} from './submissionErrors.js';

export function userFacingError(error:unknown):string {
  const message=error instanceof Error?error.message:String(error);
  if(/active (?:writer|write handle)/i.test(message))
    return '桌面版仍持有此会话的写入权，即使没有任务在执行。消息已保留；写入权释放后自动发送。';
  if(/Session runtime is not ready/i.test(message))
    return 'ZCode 运行时尚在启动，消息已保留，稍后自动发送。';
  if(isWriterOccupied(error))
    return '当前任务仍在执行，消息已保留并等待本轮完成。';
  return message;
}
