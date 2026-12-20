# 跨 Harness 子代理

跨 Harness 子代理复用各助手的原生会话和用量账本。网关按父会话的委派策略、可用执行器和模型配置处理任务。

## 调用

在 `server/` 运行 `npm run build` 生成插件入口后，Codex 桌面可加载本机插件 `server/plugins/cross-harness-subagents`，插件自带 stdio MCP，从本机网关配置读取端口及凭据。宿主必须提供真实父会话身份，不接受模型自填父 ID 或工作目录。

直接通道的显式子代理自动携带会话级 MCP。普通托管会话需作为发起端时，设置 `server.json` 的 `crossHarnessMcp:true` 或启动环境 `CODEX_MOBILE_CONTROL_SUBAGENT_MCP=1`；已有会话需要重新加载设置，不能假定已加载。目录探测会话不注入 MCP。

```json
{"tool":"cross_harness_models","arguments":{}}
{"tool":"cross_harness_start","arguments":{"model":"opencode::ecnu/ecnu-turbo","text":"检查指定模块并修复实际问题","clientRequestId":"review-module-1"}}
{"tool":"cross_harness_wait","arguments":{"taskId":"返回的任务 UUID","timeoutMs":30000}}
```

模型 ID 以实际目录为准。**默认直接执行，无需先配置权限**；已知父会话限制优先，主动设置只读或文件范围时才进一步收窄。

模型验证不等待无关 Harness 的目录发现：某助手配置 stamp 过期而全局发现轮在途时，网关只对该助手做定向重读并用新目录验证。ZCode 配置 stamp 含五分钟时间槽，此前该场景会以"模型目录正在重新发现"拒绝派发；现派发仍使用当前目录真实验证，既不跳过也不空等。

## 执行器能力

所有十种 Harness 均有派发路径，安装、登录及模型目录可用后才显示可选。`dispatch.scope` 表达额外范围限制能力，不代表该账号已实测。

| Harness | 普通直接派发 | 可选限制 | 接入 |
| --- | --- | --- | --- |
| Codex | 支持，保持原供应商及官方直连 | 原生只读；不支持任意文件写入白名单 | app-server、会话级 MCP |
| Claude Code / ZCode | 支持 | 工具请求范围检查 | ACP / ZCode 原生协议 |
| DSH / Grok / Hermes / OpenCode | 支持 | 工具请求范围检查 | ACP、会话级 MCP |
| Pi / 自定义 ACP | 支持完全访问任务 | 无严格只读或文件范围 | ACP、会话级 MCP |
| AGY | 支持完全访问任务 | 无严格只读或文件范围 | 原生 CLI、临时 --settings MCP |

ACP stdio MCP 的 env 使用协议规定的 `{name,value}[]`；AGY CLI settings 和 Codex 配置使用各自原生对象格式。ZCode 注入设置 `isolation:session`、`alwaysLoad:true`，不修改全局 MCP。

模型条目附 `dispatch` 能力，全部来自服务端实际判定：`available`/`reason` 来自目录与安装状态，`scope` 是适配器实际的范围限制类别，`usage` 表示该适配器类是否保证上报 Token 用量（自定义 ACP/Pi 由各自 ACP 服务决定，标记为不保证）。任务对象（MCP `taskFields` 与 `/api/subagents` 任务接口）附带子会话真实 `usage` 与 `actualModel`；后端未上报时字段缺省，界面显示"未上报/未知"，不伪造 0。直接通道的续聊、取消、进度、审批使用统一工具（`cross_harness_followup/stop/wait` 均可用），适配器是否可执行仍以当前原生状态为准。

## 常用任务工具

- `cross_harness_models`：可用模型、思考强度及派发能力，支持 refresh。
- `cross_harness_roles`：可选角色、技能及实际加载方式。
- `cross_harness_start`：model? / role? / effort? / text / readOnly? / writablePaths? / clientRequestId? / execution?。可指定模型或角色。省略模型时由网关按可用执行器和通用池配置选择。
- `cross_harness_list / status / wait`：当前父会话的任务、结果和有效策略。
- `cross_harness_view`：当前聊天的任务面板，可传 taskId 聚焦。默认通过 MCP Apps 原生入口在聊天中内嵌，返回 childId、实际模型、状态、结果和用量，不启动浏览器服务。仅在无法渲染或用户明确选择时传 `mode:"browser"`，再用返回的 viewUrl 打开右侧备用面板。
- `cross_harness_followup` 在任务结束后继续同一原生子会话。`cross_harness_steer` 用于补充运行中任务。
- `cross_harness_stop`：停止确认运行或等待审批的子任务。
- `cross_harness_archive`：收起已结束任务，保留历史及用量。

本机 GET/PUT `/api/cross-harness/roles` 管理网关自己的 `subagent-roles.json`：名称、指令、模型、思考强度、所选技能及可选范围。内置实现和审查角色；审查角色需要支持只读的后端。

## Huddle 会话通信

已识别的主会话可以直接向其他主会话发消息，支持跨项目；群组用于多人协作。通过 `huddle_me` 可选查看或更新协作名片。

- `cross_harness_peer_send` 接受目标会话和消息类型。`tell` 用于告知，`ask` 用于请求答复，`reply` 通过 `replyTo` 关联原消息。
- `cross_harness_peer_history` 可查看当前会话的往来记录，并按需要确认已读。
- 消息入箱、宿主接收、对端已读和关联回复分别记录。同事消息沿用接收会话已有的职责与权限。

## ZCode 原生定时通道

`start` 指定 `execution:"native-schedule"`。首次由 ZCode 原生调度器创建有合法项目归属的会话，后续 `followup` 复用同一会话和通道。默认 direct 不变，普通 ZCode 发送不受影响。原生调度器须在线；模型按显式选择运行，不因未启用套餐或风控拒绝自动切付费模型。

原生 automation_runs → session_input.promoted_message_id → message.anchor.turnId → turn_usage 串联本轮证据。调度保存、队列接受和调度器自己的 completed 都不能代替模型 turn 完成；仅收集这个 turn 的正文、工具和用量。观察连接退出后，查询仍可凭已保存的 automation ID、请求 ID 和原生 session 恢复状态，不因 Host 暂时无任务就释放运行中的占用。

此通道目前接受完全访问的纯文本任务；不提供逐工具权限桥接或会话级 MCP 注入。需要只读、文件范围、图片或嵌套统一层调用时使用直接通道。未派发取消与原生 claim 在同一事务内互斥；已派发后只有确认拥有该 turn 的运行时才能停止，否则返回停止未确认，由原生会话停止。原生保留任务数量上限仍适用。

实际验收已覆盖 Start Plan GLM-5.3-Flash 首轮与同 session 续聊，原生调度均完成并上报用量；重复请求复用原 automation，未派发取消已回读验证。Codex CLI 真实 stdio `_meta.threadId` 绑定已用回环模型 fixture 验证，无外部模型调用。当前 Codex 安装包包含 MCP Apps 原生渲染入口；插件默认提供内嵌资源，需新聊天加载原生工具后确认实际卡片渲染。备用浏览器面板已实测显示当前聊天的真实 DSH 任务、结果和用量，刷新保留续聊草稿。内嵌面板不等于 Codex 内置子代理树。

角色/技能当前加载方式是 `task-context`，首轮只传选定内容，续聊不重复。没有覆盖用户全局技能或宣称原生安装。原生角色文件发布器和角色编辑界面尚未实现。

## 权限、生命周期与并发

策略持久化到任务、轮次和会话。默认直接执行；可信父会话实际审批/沙箱、祖先策略、上轮策略与本次范围取交集，续聊不能扩大。Codex 自定义权限读取实际 turn_context，不根据标签猜测。

工具请求检查解析真实路径。越界编辑、移动、删除直接拒绝；受限任务的 Shell、脚本和不可验证工具也直接拒绝，不能通过批准绕过。读和搜索等已知读工具可执行。这是工具协议层限制，不是操作系统沙箱；无工具拦截能力的后端仅接受普通完全访问任务。受限任务中的未知 MCP 工具可能被拒，未宣称所有后端的受限嵌套调用均已实测。

审批保留原生请求、子会话和父任务归属，重复请求复用决策；网关重连后通过持久化归属恢复 Host。模型提问不会当作权限请求自动回答。

状态：starting / running / waiting_approval / completed / failed / interrupted / unknown。Host 在线且确认结束却缺终态时恢复 interrupted；离线保持 unknown，不按超时停任务。迟到权威终态可纠正恢复判定。结果取对应轮次完整助手消息。

Codex 缺终态恢复以它自己的 thread/read 原生状态为准，不借用 CLI Host 在线状态；读取超时或状态未知时保留占用。其原生待审批同样计入 waiting_approval。

clientRequestId 与请求意图去重；丢失响应后复用句柄，主动新任务使用新句柄。不自动重发不确定任务，MCP 退出不停止已接收任务。

目录租约比较真实路径及父子目录重叠，处理 Junction/链接别名。无关写任务互斥，只读并发最多四个；嵌套共享祖先租约，兄弟写任务仍互斥。深度最多三层，全局八个、同父会话和同 Harness 四个；超限返回原因，没有隐式队列。租约不锁普通父会话，也不是进程隔离。

显式 CLI 子任务惰性使用独立 subagents Host，普通任务留在原 Host；完成后仍保留归属用于续聊、用量与查询。不会为加载新策略重启旧 Host。

子进程环境按产品过滤：网关/Host 启动各 Harness CLI 时，剔除属于其他产品的凭据形变量（API key、auth token、secret、供应商路由 base URL/endpoint、父模型别名），保留该 CLI 自有产品命名空间、HOME/PATH/代理/证书等系统环境及适配器显式设置的变量（如 Pi 的 ECNU key、ZCode 凭据文件路径）；自定义 ACP 属用户显式配置，不过滤。这是删除式过滤，不改变各 CLI 的原生登录与配置路径。AgentHost/网关进程关闭时，对本进程 `active` 表中的自有 CLI 子进程按 PID 定向终止并记录失败；共享 ZCode runtime、Codex app-server 与桌面会话不在清理范围。

用量沿用账本，父会话每个后代自身用量只加一次。DSH 补读原生 assistant/message usage，按消息去重，缓存读取计入输入；累计原生快照替换 ACP 用量。上游未提供的字段维持未知。

## 控制台和手机

网页及 Android 使用原有鉴权下的 `/api/subagents/models`、`/api/subagents/tasks`，支持局域网；公网代理执行入口仍被禁止。MCP `/api/cross-harness/*` 保持仅回环。两组任务入口共用服务和父会话归属检查。

网页继续/停止/收起携带父会话 ID，等待审批也能停止。跨助手任务弹窗按所选模型的真实目录条目提供思考强度选择并随派发提交；任务卡片显示实际模型（目录 displayName）、思考强度与真实 Token 用量，缺失时显示"用量未上报"。模型可选性与派发能力以接口返回的 `dispatch`/`available` 为准，前端不维护第二份能力表。Android 独立读取子任务模型目录避免 AGY CLI 被普通 ACP 目录状态遮住，派发入口同样按 `dispatch` 过滤并支持 effort 选择。展示复用父会话已有子代理和用量入口。

## 验证与部署

独立临时 HOME、随机回环端口和真实 CLI 已验证 DSH(ecnu-plus) 首轮/续聊、OpenCode(ecnu-turbo) 首轮、MCP 九工具、父会话标注、目录冲突及用量聚合。日志：`artifacts/subagent-acceptance-20261107/`。2026-11-08 轮在含环境过滤与定向重读改动的新构建上重跑同一隔离 E2E：DSH 首轮+续聊、OpenCode 首轮均 completed，目录占用门控、控制台路由、父子标注、用量聚合一致，退出码 0。其余 Harness 有适配和协议回归覆盖，不能说成所有账号已真实执行；Codex 宿主元数据和原生会话 MCP 加载仍需真实宿主验证。

本轮新增定向测试（`server/scripts/subagent-improvement.test.mjs`，4/4）：跨产品凭据环境过滤（保留自有命名空间/显式变量/代理证书）、进程关闭仅终止本进程 active 自有子进程、全局发现轮在途时按助手定向重读并落新 stamp、stamp 持续不匹配时保持可重试失败。既有定向回归（cross-harness-tasks/subagent-policy/cross-harness-permissions/cross-harness-mcp/agent-host-upgrade）18/18 通过。

构建：`node server/node_modules/typescript/bin/tsc -p server/tsconfig.json`；插件：`node server/scripts/build-cross-harness-plugin.mjs`。定向测试需 tsx loader，示例：`node --import ./server/node_modules/tsx/dist/loader.mjs --test server/scripts/subagent-policy.test.mjs server/scripts/agent-host-upgrade.test.mjs`。

真实 E2E：`node server/scripts/cross-harness-e2e.mjs`，默认隔离实例。`--live` 会连接现有网关并创建真实模型任务，**不是只读探针**。

本轮只构建工作区，未重启或替换运行网关/Host，未修改用户全局 MCP，未发布 Release。服务端和 Android 需按现有更新流程部署；新前端不能先覆盖仍运行旧接口的实例。
