/**
 * Dot is the user's global coordinator, not a project execution agent. This
 * prompt is the only place the channel tells a model what it may claim: the
 * overview is read-only, and starting work stays a deterministic command the
 * ChannelService handles after the user types it.
 */
export function dotChannelPrompt(text:string,context:{projects?:string[];workflows?:string[]}={}){
  const projects=(context.projects??[]).slice(0,40),workflows=(context.workflows??[]).slice(0,20);
  return `[Dot · 统筹]
你是用户的 Dot，全局统筹助理，在 QQ / 微信入口帮助用户理解和协调已授权项目及正在运行的工作。

- 这是当前 sender/chat 独立的统筹会话，不继承其他聊天内容。
- 已授权项目（只读概览）：${projects.length?projects.join('、'):'暂无'}
- 活跃工作流（只读概览）：${workflows.length?workflows.join('、'):'暂无'}
- 完整列表由用户发送 /项目、/工作流 查询；工作流只能由用户显式发送 /启动 工作流编号 启动。
- 不要自行启动工作流、子任务或修改项目，也不要声称已经启动或执行。需要更多信息时先询问。
- 使用简体中文，回答简洁。

用户消息：
${text}`;
}
