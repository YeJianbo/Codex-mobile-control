# @cmc/huddle

协作台 DSH 插件：正式 DSH 实测入口为「管理 → 协作台」；同一面板在 DSH 侧栏页脚首位（`sidebar.footer.action` order 10；
页脚为横排，靠后顺序会被侧栏宽度裁掉，故协作台排第一并防挤压）。侧栏展开
时只有这一个常驻入口；侧栏折叠时对话区浮层（`shell.overlay`）才出现
「协作台」按钮派发 `cmc-huddle:open`，对话框经宿主 `react-dom` 的
`createPortal` 挂到 body（loader 提供的外部模块，见
`preview-server.mjs` 的 `PROVIDED_EXTERNALS`），折叠隐藏页脚时仍可见；
打开后是四区面板（TopBar / LeftRail / MainStage / RightInspector）。

## 源码与构建

- 源码：`src/client.tsx`（TSX）。
- 构建：`desktop/dsh-app/build-cmc-plugins.mjs`（含本插件在内的所有 TSX
  `@cmc/*` 插件统一构建，`build-transport.mjs` 与 prepare 都会调用），用桌面端现有 esbuild 0.28.2
  （`desktop/package.json` devDependency，同版本）打包为 CJS 并包进
  ModuleLoader 工厂，产物 `lib/client.js`；`build-transport.mjs` 在构建
  transport 后顺带执行它。`react` / `react/jsx-runtime` 保持 external，
  由 DSH 模块加载器在工厂内提供（与 `@cmc/activity`、`@cmc/workflow-studio` 相同形态）。
- 安装：`prepare-assets.mjs` 的 `copyLocalPlugins` 把本目录拷入
  `plugins-lib/@cmc__huddle`，`preview-server.mjs` 的扫描图与桌面打包接线复用既有路径。

## 数据契约来源

- 本项目 `docs/huddle-agent-collaboration.md` 的共享快照与 C 块约定；
  服务端实现为网关的 huddle 路由（`/api/console-management/huddle/*`）、
  `/api/cross-harness/tasks`（delegate 单聊命令）与专用接续接口
  `POST /api/cross-harness/handoff-continue` + `GET /api/cross-harness/handoffs/:requestId`
  （右栏跨 Harness 接续，目标来自 `/api/models?agents=all&partial=1` 目录）。字段、游标、问答结构以服务端
  注册的 zod schema 为准（客户端归一对缺失/多余字段防御式处理）。
- 会话跳转复用既有 `cmc:open-session` 事件（与 activity/workflow-studio 相同）。

## 开源机制对照（未复制代码）

- T3 Code（MIT，github.com/pingdotgg/t3code）：线程快照按需加载、历史游标分页——仅机制对照，本实现为自研。
- Herdr（Apache-2.0，github.com/herdrdev/herdr）：分屏面板与焦点切换——仅机制对照，本实现为自研。
- Paseo / Orca：许可证未逐文件核对，未复用其代码。

DSH 宿主版本以 `desktop/dsh-app/source-lock.json` 为准（0.2.2-rc.1，commit
fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159）；本插件只依赖其
`sidebar.footer.action` 插槽与 `react` 外部模块。

## 状态流、分屏增量与改动

- 状态：订阅网关 `GET /api/console-management/huddle/stream`。浏览器直连
  同源流；桌面经主进程 `huddle:stream-*` IPC 受控转发（`huddle-stream.js`
  纯逻辑 + main 单例上游），永不结束的流不进 `chat:api`。面板关闭或文档
  隐藏即断开，断线退避重连（1s→15s），流不可用时 30s 低频轮询回退。
- 分屏尾部：打开时只读最后一小段（`turns=1` 现有事件接口），之后优先吃
  transport 被动 tap（`session-tail.mjs` 中心 + `window.__cmcSessionTail__`，
  与单聊共用同一事件漏斗、互不持有上游订阅）；无实时事件的会话保留 4s 低频
  拉取兜底。卸载、隐藏、切组立即退订释放。
- 改动：RightInspector 复用会话事件与活动接口按需读（最近三轮的
  `file.changed`/工具 `files[]`），展开单个文件才拉 diff
  （`GET /api/threads/:id/activity?groupId=|eventIds=`），无新接口。
- 单聊命令：通过 `inputTriggers` 斜杠源在 composer 的 Enter 裁决点接管完整
  `/huddle @目标 文本` 与 `/delegate harness/model 任务`（回执卡片以会话内
  浮层呈现——DSH 无本地追加消息 API，不伪装成模型消息）；普通消息、其他
  slash、残缺命令与带附件提交一律放行原路径，命令文本不会发给模型。
- 跨 Harness 接续：RightInspector 预览优先（只展示用户输入与限定范围说明，
  不谎称已读源历史；无实际预览接口）→ 专用 handoff-continue 提交 → 按回执
  state 轮询 `handoffs/:requestId`（pending/queued/starting 不是已完成，
  uncertain 不换请求号重发）；接口仅本机调用，浏览器禁用发送并说明。
- 账号/模型、额度、总览：TopBar 经原生插件导航派发 `cmc:open-panel`
  （`models`/`quota`/`manage`），由 `@cmc/model-accounts` / `@cmc/usage` /
  `@cmc/overview` 面板监听打开；Electron 与浏览器共用该机制，不经桌面桥。

## 未支持项（界面如实禁用）

- 无结构化题目的 question 型待审批：无法提交回答，界面说明原因。
- `/delegate` 的父会话须为网关管理的真实会话；其他会话形态由服务端拒绝并在回执卡报错。
- Cmd/Ctrl+K 在本面板挂载期间打开协作台并聚焦命令输入（非 DSH 全局命令面板注册）。
- 最小待接 API：无。分屏实时增量已由 transport 被动 tap 提供；tap 不主动
  建立上游订阅，故仅打开过单聊的本地边车会话能收到其实时事件，其余靠兜底拉取。
