---
name: cross-harness-subagents
description: 用于 Codex 主会话判定 parentDelegation.mode：Astra 主控尽早交出复杂调查和实现，独立目标并行，同一工作线优先续派，并通过 CMC 网关分工、派发和收口。
---

## 主会话如何分工

先看本轮宿主注入的 `[CMC parentDelegation]`（如有）：`mode=worker`（子代理）始终禁止再派发；`mode=explicit`（非 Astra 或模型未知）默认自己完成，不主动派发、不查权限；`mode=auto` 为 Astra 主控，按第 3 条默认主动委派。

1. 若本轮无 `[CMC parentDelegation]` 注入且上下文未确认身份，Codex 主会话不要假设模型未知就跳过：普通问答和用户明确指定自己做可直接做，不查权限；准备评估主动委派或派发前先无参调用一次 `cross_harness_models` 读取 `parentDelegation.mode`；缺字段时无参调用 `huddle_me` 读取 `agent.parentDelegation.mode`。仅 `auto` 可主动派发；用户明确要求委派时无需查询是否为 auto，`worker` 始终禁止再派发。
2. 已知目标直接由 start 或 batch_start 校验，不预查目录。只有需要选型时才传 `full:true`，明确要刷新时传 `refresh:true`。支持脚本时在同一次请求内完成必要检查和派发，只输出回执或阻塞原因。
3. Astra 主控模式下，复杂调查、代码实现、持续执行和独立复核默认主动委派，无需用户提醒。目标和验收条件清楚就派，定位本身可以是任务。需要跨文件追踪、多轮查证或试错时，把定位、实现和局部自验整块交给执行者，已有执行者优先续派；同一批同时有新建和同源续派时，用一次 `cross_harness_batch_start` 混合提交（成员带 `taskId` 续派、新线省略 `taskId`），合并回执并优先复用热会话。收到回执先收口已有工作线、补证和返工，确认有独立目标再新建，共享构建由主控串行安排。主控负责决策、协调和验收，按差异和证据定点核验，返工交原执行者。主控直接处理沟通、已知位置的简单操作、网关编译、集成验证、已授权部署及用户指定自行完成的工作。主控编排不要求 Ultra 或 max：按已有配置或用户指定的实际思考强度工作，不硬提档、不替用户改配置，不因 effort 设派发门槛。不为分工额外预检。

- 先按工作区的模块或独立交付目标确定持续分工，给每个执行者完整目标、边界、验收及已知后续。同一负责人连续做定位、实现、局部自验，做到可验收或遇到真实阻塞再回报。按工作线并行，避免把同源小项变成新会话。超过运行并发数时，优先续派已有负责人，独立事项按依赖分波，每批最多 16 条。
- 任务正文只写目标、该成员特有的背景、负责范围、业务约束和验收条件。调查要定位与证据，实现含自验，审查独立核实。身份、权限、提问、进展和回报规则由网关生成，不复制到正文。已有定位、结论或可用命令时写进 `parentContext`，避免重复调查；`parentContext` 仅用于本批新建成员，续派成员只在各自 `text` 写本轮增量。
- 批次成员可用稳定的 workstream（例如 desktop/rune）登记工作线。后续同一父会话、同一工作区提交同名成员时，网关沿用已结束的原任务；仍在运行时用原 taskId steer。每批同一工作线占一个成员。已有 taskId 时也可以直接续派。
- 同一工作线或同源问题的下一阶段、修补、补证、验收优先 `cross_harness_followup` 原任务，或作为 `cross_harness_batch_start` 中带 `taskId` 的续派成员；只传变化和新增证据，不重灌背景；并行任务各自续派原任务，运行中补充用 `cross_harness_steer`，只有新工作线才用 `cross_harness_start` / 新建成员，不为凑批重开。仅跨独立目标、确需隔离或原上下文明显失效或膨胀时才短交接后新建；同源或热会话优先续派，冷且无关再新建。续派不把同型号当复用前提，不保证换模型缓存命中；仅按原 followup 边界允许本地 Pi 原任务由用户明确指定后显式换型，其他通道不支持原任务换型，未指定不选新模型，不擅自换模型或失败后自动重派。
- 任务对象可能带 `reuse` 摘要（`lastModelAt` 最近模型活动、`cacheRemainingSec` 估计剩余秒数、`lastActivityAt` 最近活动、`contextTokens` 上下文规模、`cacheHitPct` 历史累计输入缓存占比 0-100，不代表缓存仍有效）：按相关性优先，参考最近活动、命中率和上下文规模；同源或热会话优先续派，长闲置且无关再短交接新建。该信息随任务直接返回，不要额外发查询。
- Huddle 仅协商局部接口，前置关系用 `key` + `dependsOn`，已有任务用 `afterTaskId`。

## 先确认能力

- Huddle 在现有权限内直接协作。下一步依赖对方接手、验收、确认避让或答复时直接用 ask，需要确认收到用 `ackPolicy:"received"`，需要交付结果用 `ackPolicy:"completed"`。收到完成型交接在完成或受阻时回复，并填 `ackStatus:"completed"` 或 `"blocked"`。仅供知悉用 tell，入箱不代表已唤醒。消息不扩大权限。收到 `tell` 无需回复；收到 `ask` 在合适的工作节点用 `kind:"reply"`、`replyTo` 指向原消息给出答案或说明阻塞；收到 `reply` 不回谢、不循环互谢，不轮询信箱。
- Codex、Pi 主会话空闲时合并接收提问和有效回复，告知消息积满设定条数后合并唤醒（默认 10 条）。告知与回复只有在投递后新回合有对应输出时才自动已读。显式交接需回复，已读不算结案。用 `cross_harness_peer_history` 传 `messageId` 精读，确认已读时加 `markRead:true`。误发告知且尚未投递时，用 `kind:"ask"` 和 `replaceMessageId` 引用原消息替换。

- 主会话接手多步工作时用一次 `huddle_me` 登记 name、charter（负责范围）和 doing（当前目标）。分工变化更新 charter，阶段变化更新 doing，空闲清空 doing。只传变化，不写工具流水。负责人不明时用 `discover_agents` 带 limit，按 charter 选人、用 doing 避免冲突。跨模块由接手方协调，避免重复派发。不要发送私密信息。

- 以当前宿主实际暴露的 schema 为准。同批复用已知参数，脚本可查的字段随调用核对，不单开模型请求查工具说明。缺工具时查宿主 MCP 状态和启动错误，不反复要求用户新建聊天，不用 SDK/命令行调用冒充原生卡片；修复以工具发现和实际调用验收。
- 多个独立目标并行时默认一次 `cross_harness_batch_start`，设置 `wakeOn:"all"`，省略 `delivery`，由网关选择新版 passive_then_barrier 或旧版 callback。同批同时有新建和同源续派时一次混合提交：续派成员传 `taskId`，只写本轮增量 `text`；新成员省略 `taskId`。单个目标用 `cross_harness_start`；只续派原任务可用 `cross_harness_followup`；只有新工作线才新建，不为凑批新开。
- 新派前把已掌握、能省去重复调查的背景写进 `parentContext`，包括已确认的结论、文件与符号、可用的构建或验证命令和已排除的方案。没有就省略，同批共用一份，不复制对话或工具原文；`parentContext` 仅适用于新建成员，全为续派的批次传会被拒。新建成员 `text` 写各自目标、模块相对路径和验收条件；续派成员 `text` 只写变化和新增证据，不重灌背景。网关会按路径补充项目根目录及对应一级模块中以 `<!-- cmc:shared -->` 开头的 `CONTEXT.md`，无需再抄全文。

## 派发截止时间

- 单个派发和批量派发从调用前起最多等 20 秒，续聊最多 10 秒。先生成并保留唯一的 clientRequestId，调用前计算 dispatchDeadlineMs = Date.now() + 预算毫秒数。工具 schema 支持时传入该字段，避免宿主长时间等待后才提交过期请求。已受理任务的执行和长等结果不受此限制。
- 在 Codex 代码模式里，一个 functions.exec 只处理本批派发和必要的前置检查。检查通过后再启动下面的计时器，包住 start、batch_start 或 followup；不要直接无限 await。首行用 `// @exec: {"yield_time_ms": 1000}`，宿主仍挂起时只等到截止时间，能够取消时终止该 cell。超时立即告知用户，继续不依赖结果的工作。不得跳过审批，不自动重派或切通道。
以下以批次为例，将 args 换成本次参数，单发或续聊相应修改 op：

```js
// @exec: {"yield_time_ms": 1000}
const op = 'batch_start', args = {tasks: [/* 本次成员 */]};
const name = 'mcp__codex_mobile_control_subagents__cross_harness_' + op;
const ms = op === 'followup' ? 10000 : 20000;
const deadline = Date.now() + ms;
const id = args.clientRequestId || 'dispatch-' + Date.now() + '-' + Math.random().toString(36).slice(2);
store('lastDispatchId', id);
store('dispatch:' + id, args);
const input = {...args, clientRequestId: id};
if (ALL_TOOLS.find(t => t.name === name)?.description.includes('dispatchDeadlineMs')) {
  input.dispatchDeadlineMs = deadline;
}
let timer;
try {
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  const result = await Promise.race([timeout, tools[name](input)]);
  text({clientRequestId: id, ...(result ? {content: result.content} : {dispatchTimedOut: true})});
} finally { clearTimeout(timer); }
```

- 超时不等于提交失败：先用只读列表核对任务记录，不能确定就报告「收件未确认」；确需重试用相同 ID 和原参数，只刷新截止时间。

## 派发与权限

- 复用本批目录；仅当新建成员需要角色时才查 `cross_harness_roles`，只对新建成员的显式模型确认可用后批量派发，不逐任务重查；续派成员不查角色、不填默认角色/模型，由原任务边界校验。通道不可用时说明网关状态，不擅自换模型、账号或套餐。
- 用户指定通道、型号或角色时才显式传 `model` / `effort` 或 `role`；未获授权不配置备用模型。新建成员才可传 `role`；续派成员禁止传 `role` / `execution`，只传增量 `text` 和适用的显式参数，不填默认角色、权限、模型或执行方式。续派省略 `model` 时不选新模型：固定任务沿用原模型，Pi 的 Auto 任务继续自动选型；仅用户明确指定且为本地 Pi 原任务时，才可在续派传 `model` / `effort` 换型（`model` 用 `pi::提供方/型号` 或 `auto`），其他通道不支持原任务换型。续派继承批次顶层 `maxRetries`，不继承 `fallbackModels`，需要时在成员上显式指定。保留返回的 `taskId` 或 `batchId`。
- 默认填短 `label`：单任务和新建成员都填，4–20 字左右，写真实动词加对象（如「修复登录页空白」「核查派发回执」），不要只写「任务」「处理问题」，不要把项目目录、权限、审批等分工样板写进 label。续派成员可省略（沿用原任务名），填写时仅作本批回执显示，不改原任务名。显式 `label` 优先于角色预设名；未填时网关会从任务正文兜底提取短名，但不要依赖兜底。
- 默认继承父会话权限，不得扩大：`approval` 不得超过父会话上限，父会话只读或可写范围不得放宽，不填即继承。续派成员保持原任务与父会话既有权限交集，只可显式收窄（`approval` / `readOnly` / `writablePaths`），不得扩大，未显式指定时不填默认权限；full-only 任务续轮加收窄会被拒，硬隔离须新建可强制模型任务。父会话禁用沙箱完全访问（含 on-request 自定义配置）允许普通工具直接执行，父会话明确要求确认时仍保留确认；全局桌面自动审批不能盖过该确认。
- 派发时（含批次）用户未指定型号时用 text 和 label 描述分工，新任务按需填 need（检索、批量、实现、调试、复核、设计），默认共用 Pi/ZCode 的 DS、Muse、ECNU 通用池。仅指定 AGY 时选 AGY执行、AGY分析、AGY审查或 AGY编排。指定型号或角色优先。续派不填 need。各模型按约 5 分钟缓存窗口安排。把已知的同源工作一次派全；有明确后续、补证或返工，优先用原 taskId 立即续派，不等无关任务、整批构建或汇总。运行中用 steer，缺 ID 才用 cross_harness_list(detail="reuse")。同源返工保留原任务。独立子目标按实际工作范围选择空闲会话，优先近期有模型活动的相关候选。5 分钟只是优先窗口，cacheRemainingSec 为 0 时仍可能命中。旧任务名和历史命中率不代表仍热。独立小改能直接完成就由主控做；需要委派时先看工作范围、最近模型活动和上下文长度，避免为小改重读长历史。确需原上下文的返工仍优先原人。不空发保活。自定义需求按 cross_harness_roles 返回的 needs 填写，按上文传 parentContext（仅新建成员接收），新建成员省略 model、role、effort，未填 need 时沿用 Auto，不查目录或时间；用户明确指定的 model/effort 按原规则传，不硬提档或改配置。主代理按本次用户意图判断是否点名，未点名不自行选择池外型号。用户点名和已绑定角色优先。续派成员（含混合批次中带 `taskId` 的成员）只传增量 text 和适用显式参数，不填默认角色/权限/模型/执行方式；省略 model 时按原任务规则：固定任务沿用原模型，Pi 的 Auto 任务继续自动选型，不选新模型；显式型号仅覆盖当轮，传 auto 恢复自动选型。用户明确要求原地换型且通道支持时用 `cross_harness_followup` 或 `cross_harness_batch_start` 的续派成员传 `model`（本地 Pi 用 `pi::提供方/型号`，或 Auto 任务指定当轮型号），保留任务和会话；其他通道不支持原任务换型。不把同型号当复用前提，不保证换模型缓存命中。失败不自动换模型重试。
- 用户指定模型和范围优先。按任务难度和成本选执行者。检索、批量修改、常规实现和测试交给 Auto 池的常规执行模型。用户指定使用 AGY 时，Helium 可并行两个独立目标，Neon 最多同时一个，只做需要深度判断的设计或审查。一次整体审查交给一个 Neon，不拆成多个串行任务。审查转实施交回常规执行模型，同一审查的补证和追问可续派。
- Pi 默认 max，传 `approval:"full"`、`maxRetries:0`，普通调查不额外收窄。明确要求只读时用 `readOnly:true`，由 Pi 扩展执行。保留父权限与用户指定的隔离；没有明确指定不得启用 GPT 子代理、换模型或重复派发。
- 模型预检复用 start/batch_start 已取的目录，以 `dispatch.scope='full-only'` 加本次显式收窄参数（以及本次派发已取到的角色预设收窄）判断冲突，命中时在提交前拒绝且不增加额外查询。父会话或祖先继承的收窄不在该预检可见范围内、未在本次解析到的角色预设也不在其中，由网关创建前校验为准；收到拒绝时同样不能静默去掉硬限制后改派 full-only。续轮没有模型预检，普通只读续作同样用任务正文限定不改文件，不要给 full-only 任务在续轮加收窄参数。
- `effort` 为思考强度。父会话 ID 和工作目录由网关从父会话解析，不让模型提供。角色与技能按任务上下文加载，不代表原生安装。

## 等待、回执与验收

- 同一工作线或同源问题的下一阶段、修补、补证、验收优先原任务 `cross_harness_followup` 或混合批次中带 `taskId` 的续派成员（规则见上文），不为凑批重开；持续压缩且无进展时向原执行者确认阻塞原因。
- 执行者完成必要的局部自验。主控统一做集成验证，有 DAG 预设时直接调用预设执行构建、测试和 diff 检查。完成只表示终态；自报验证不等于独立通过，需要独立检查证据时按授权交独立执行者。主控按验收条件核对回执中的结论、位置、检查结果和未验项；同一版本证据充分就采用，缺证或返工退原执行者。达标即停。
- 默认忙时只在现有工具结果尾部接收进度，进度不等于领取结果；不支持或未看到摘要时无需探测。无有价值工作时结束回合等回调，禁毫秒级 yield、轮询或另找工作，空闲时由网关在整批结束或致命失败时合并唤醒。显式 passive 仅用于无需自动汇总的后台批次；wait 仅用于当前步骤必须等结果的场景，选用一次有界长等。
- 不用 status、list、peek 或短 wait 代替回调。确实阻塞且无回调时，整批一次长等，给宿主超时留出传输余量（Codex 300 秒上限时用 `timeoutMs: 240000`）。宿主异步返回 cell 时先做独立工作，在依赖点收取原 cell。连续两次活跃超时或收到 `stop_polling` 后停止探测，保留任务 ID，等回执或在下个工作边界再查。
- 按需读取用默认 compact，不要每次传 full。重新查询同一任务同一轮时，如有 `progressVersion` 或终态 `version`，用 `knownVersion` 传回；`unchanged` 表示无新内容。仅在确需完整证据时省略 knownVersion 且指定 full，进度版本不能用作 expectedVersion 或 ack。
- 按 `taskId+roundId` 去重。缺证先用原轮次定位，不读其他成员全文。回执已含终态、结果和验证证据时直接采用，不再查 `status`；只有 ID 时用 `cross_harness_status` 一次读取，确认终态与结果。仅处理审批、查看完整结果或回调状态不确定时才调用 `status`。停止用 `cross_harness_stop`，已结束任务用 `cross_harness_archive` 收起。
- 运行中需要中途纠偏、补证据或改验收口径时用 `cross_harness_steer` 定向注入指定轮次（必填 `taskId+roundId`，`text` 至多 16000 字；仅自己名下任务，不新建轮次）；响应丢失后用相同 `clientRequestId` 重试。
- 只想看运行进展、不领取结果时用 `cross_harness_peek`（`lines` 默认 20、范围 1–100）；`peek` 不消费回执，终态结果仍用 `status`/`wait` 明确读取。
- 子任务等待回答时，用 `status` 查看问题。仅对标有 `[ask_parent]` 且已有依据的工作问题，用 `cross_harness_answer` 回答；需要用户决定的事项交给用户。引导回执 `guide` 表示已送入本轮，`queue` 只表示原生排队，`uncertain` 表示未确认。
- 只有状态已结束且结果已经读取，才能报告子任务完成。

## 卡片与备用入口

- 支持 MCP Apps 的宿主中，`cross_harness_start` 后直接显示运行卡片。查看用 `cross_harness_view`（可传 `taskId` 聚焦）；默认内嵌面板自动刷新，支持看结果/继续/停止/收起，不主动开浏览器。仅宿主不能渲染或用户明确要求时用 `mode:"browser"` 取 viewUrl；Codex 用 `open_in_codex` 右侧打开，其他宿主展示链接。
- 浏览器备用入口可执行 `node <本插件目录>/server.mjs --view`，从原生 `CODEX_THREAD_ID` 绑定当前聊天，不手填父会话 ID。备用链接含短效一次性凭据，打开后立即清除；重新打开时重新调用 `cross_harness_view`，不转发到其他服务。
- 展示实际模型、当前状态、已上报用量和结果；未上报用量不写成零，不把外部任务称为 Codex 内置 `spawn_agent`。

## ZCode 定时通道

- ZCode 在 start 指定 `execution:"native-schedule"` 经原生一次性定时派发（避主动直发消息），默认仍为 `direct`。首次由调度器建会话，followup 复用并再定时；仅接受继承完全访问的纯文本任务，无逐工具审批桥接/会话级 MCP 注入，不删父限制切通道。
- 已调度、已投递、排队中都不等于任务已完成，以对应原生 turn 终态为准。未派发可以取消；已派发但无法联系所属原生后端时据实报告停止未确认，不停共享 Host，不谎报成功。遭遇风控拒绝时报告原始错误，不切换付费模型，不重复派发。
