# DSH 手机端接入重构：从 ACP 换成同进程插件桥

> 结论先行：现在的问题不是 ACP 参数没调好，而是 **ACP 的官方定位就是「自动化」，不是人用的 UI**。DSH 桌面端跑着时手机不能动，是「单写者锁 + 网关主动拒绝 + 两个进程各自持有一套状态」共同造成的。可行且已被社区验证的解法是 **给 DSH 写一个同进程插件**，让手机成为桌面会话的「第二块屏」，而不是另起一个 Agent。ACP 保留给子代理和脚本，不再作为人用通道。

本文基于本机 DSH `0.2.0-rc.2`（`<dsh-install>\node_modules\@deepseek-ai`）的源码与 README，以及 2026-11-08 当天的开源项目状态。

> **落地状态（2026-11-08 已实现并验证）**：桌面端 DSH 进程内插件 `dsh-desktop-bridge-v3.mjs` 已挂到 `desktop` profile，手机经网关可以做到「看清、接管、引导、停止」四件事：
>
> | 能力 | 验证结果 |
> | --- | --- |
> | 桌面端无会话时新建 DSH 会话 | `createSession` → `{"accepted":true}` |
> | 桌面端正在跑的轮次里看流式文字 | `/events` 收到 `assistant/message`、`status:idle` |
> | 手机发消息引导（steer）桌面正在跑的轮次 | `/queue` `canSteer=true` → `steer 200` → 桌面侧文本变成「手机已经接管」 |
> | 手机停止桌面正在跑的轮次 | `turn.interrupt` → `turn.completed:interrupted`，会话状态 `interrupted` |
>
> 关键改动就在于**把「有没有轮次 id」这个前提拆掉**：桌面自己发起的轮次在网关的 ledger 里没有 turn id，于是 `deepseekSteerable` / `interruptDesktop` 两个判断与动作被下沉到持有 Agent 的进程（`agentHost`），由桥直接对同一个 SessionController 说话。附件仍暂不支持（桥不转发文件），见 §7 的待办。

---

## 1. 先直接回答三个问题

### 1.1 ACP 可以改成别的吗？

可以，而且应该改。

DSH 自己的 `dsh-acp` README 写得很清楚：

> Choose it for out-of-process subagents, test runners, and scripted controllers; **it intentionally omits DSH-specific presentation data and interactive UI features**.
>
> **Avoid it when a human needs DSH-specific presentation cards, plans, titles, todos, terminal views, or elicitation**; this server intentionally exposes only the standard ACP v1 surface.

也就是说，ACP 是给「另一个程序驱动 DSH」用的，不是给「人拿手机看和点」用的。现在手机端拿到的只是标准 ACP 的一个子集，DSH 桌面端最好用的那些东西（计划、待办、工具卡片、标题、终端、ask_user 提问）在 DSH 的 ACP 实现里就没有暴露。

### 1.2 给 DSH 做插件可行吗？

可行，而且不是探索性的可行：

- 本仓库已经有两个 DSH 插件先例：`server/scripts/deepseek-mobile-policy.mjs`（权限预设）和 `server/src/services/deepseekScheduleBridge.ts`（在 DSH 自己的 Web Host 里注册 `/cmc/schedule` 路由）。
- 社区至少 5 个项目已经用「DSH 插件 + 手机端」做出了完整产品（见第 8 节），其中 `dsh-mobile-remote` 是 MIT，`saya-ch/dsh-mobile` 是 Apache-2.0，可以直接读实现。
- DSH 的插件是 Cordis 插件，能拿到 `sessionController`、`webServer`，也能监听 `approval/request`、`user-questions/request` 瀑布和 `session/event`；这些正是手机端需要的全部能力。

### 1.3 为什么 desktop 跑着，手机就不能操作？

三层原因，从表到里：

1. **网关主动拒绝**：`server/src/services/agentSessions.ts:714`

   ```ts
   if(native?.thread.status==='running')throw Error('DeepSeek 桌面会话仍在运行，请等待当前轮完成');
   ```

   只要原生会话日志显示 `running`，手机侧直接报错。

2. **DSH 会话是单写者**：`dsh-session-persistence-jsonl` README 原文：

   > **One live writer per session** — the write-handle claim excludes a second writer inside the owning backend instance, and a kernel lock ... excludes every other instance and process.

   桌面端跑一轮时持有该会话的写句柄，手机侧另起的 `dsh --profile acp` 进程拿不到写锁。这不是配置问题，是存储层的互斥。

3. **两个进程 = 两套状态**：ACP 进程有自己的 Agent 实例、inbox、审批队列、模型选择；桌面端有另一套。两边只共享磁盘上的会话文件，不共享内存中的「当前这一轮」。所以即使绕过前两条，手机也看不到桌面的实时输出，桌面也看不到手机的审批请求。

一句话：**手机现在不是「同一个会话的第二块屏」，而是「另开一个 Agent 去读同一份聊天记录」**。这是体验差的根因。

---

## 2. 现状链路

```text
Android / Web 聊天
      │ HTTPS + WS
      ▼
Local Gateway
      │ stdio JSON-RPC (ACP)
      ▼
dsh --profile acp --patch <policy.yml>
      │ 独立进程、独立 Agent、独立审批队列
      ▼
~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd
      ▲
      │ 只读 tail（deepseekNativeSessions.ts）
Desktop DSH (Electron) ── 同一批文件，另一个写者
```

具体实现：

- 启动参数：`server/src/services/harnessAcp.ts:44-51`，`['--profile','acp','--patch',patch]`，权限靠注入 `deepseek-mobile-policy.mjs` 设置 `permissionPresets`。
- 历史：`server/src/services/deepseekNativeSessions.ts` 直接解压 `.zstd` 帧读事件。
- 会话状态：`agentSessions.ts:652-661` 的 `ensureNativeDeepSeekThread()` 用 `threadId.startsWith('deepseek-')` 走原生读取。

---

## 3. 体验缺口清单（对照「躺在床上操作」）

| 场景 | 现在 | 原因 |
| --- | --- | --- |
| 桌面正在跑，手机看实时输出 | 看不到，只有落盘后的历史 | ACP 进程不是桌面进程 |
| 桌面正在跑，手机发消息 | 直接报错「仍在运行」 | `agentSessions.ts:714` |
| 桌面弹审批，手机点 | 收不到 | 审批在桌面进程的 answerer 链里 |
| 手机发起审批，桌面点 | 桌面收不到 | 反向同理 |
| `ask_user_question`（提问） | 手机收不到 | ACP 不支持 elicitation |
| 计划 / 待办 / 工具卡片 | 大部分没有 | ACP 只暴露标准 v1 表面 |
| 会话标题 | 没有模型标题 | ACP 包主动禁用了标题生成 |
| 终端 / 命令 / 模式 | 没有 | ACP 明确不支持 |
| 模型 / 权限切换 | 靠 patch 和重启，很别扭 | ACP 的 config option 能力有限 |
| 断线重连 | 连接断了就断了 | ACP stdio 没有重放 |

这些不是「再补几个 ACP 字段」能解决的，因为 ACP 的边界就是自动化。

---

## 4. 方案空间

| 方案 | 同一会话 | 审批双端 | 桌面关掉后 | 工作量 | 版本风险 | 评价 |
| --- | --- | --- | --- | --- | --- | --- |
| **A. 自研同进程插件桥** | ✅ | ✅ | 网关可拉起 DSH | 中 | 中（跟 DSH 版本） | **推荐** |
| B. 复用社区插件（`dsh-mobile-remote` 等） | ✅ | ✅ | 取决于插件 | 低 | 低（别人维护） | 最快，但要包一层协议 |
| C. 官方 Web 反代（`--public-url` / `--trusted-host`） | ✅ | ✅（就是桌面 UI） | 需要自己拉起 | 低 | 低 | 手机直接用桌面 UI，交互不是为手机做的 |
| D. 继续 ACP | ❌ | ❌ | ✅ | 已投入 | 低 | 只保留给子代理/自动化 |

补充：

- **C 方案**是 DSH 官方支持的：`dsh --profile web --public-url https://... --trusted-host ...`，反向代理要求保留 `Host`、转发 Upgrade、改写 cookie `Path`。但桌面端（Electron）的 webserver 是强制回环的，`dsh-desktop-host` 用 `127.0.0.1:0` 随机端口，所以要对桌面端做反代，仍然需要插件把端口/令牌交出来。
- **B 方案**的吸引力在于 `dsh-mobile-remote` 已经把「插件 + HTTP/SSE + 双端审批 + 推送」做完了，MIT。缺点是它的 API 是给自己 App 用的，我们要么包一层，要么把它当参考实现。
- **A 方案**和本仓库现有的 ZCode 共享桥、Codex 共享后端是同一个思路：**让 Harness 侧持有唯一真源，网关只是客户端**。

---

## 5. 推荐架构：DSH Bridge 插件

### 5.1 拓扑

```text
Android / Web 聊天
      │ 现有网关协议（不变）
      ▼
Local Gateway
      │ 本机 WS + Bearer（endpoint.json）
      ▼
DSH Desktop 进程（Electron，唯一真源）
  └─ dsh-mobile-bridge 插件（同进程）
       ├─ ctx.sessionController  列表/历史/发送/停止/模型
       ├─ ctx.webServer          /cmc/dsh 路由（仅 loopback）
       ├─ approval/request       审批瀑布（prepend）
       ├─ user-questions/request 提问瀑布（prepend）
       └─ session/event         持久事件 + agent/assistant-stream 逐字流
```

关键点：**插件跑在桌面端进程里**，所以它拿到的是桌面端正在用的那个 Agent 实例，不存在第二个写者，也不存在两套状态。

### 5.2 插件挂载与生命周期

安装（和现有 schedule bridge 同款）：

```yaml
# ~/.dsh/profiles/desktop/cordis.patch.yml
- insert:
    - id: cmc-dsh-bridge
      name: './mobile-bridge/index.mjs'   # 相对 patch 文件所在目录；也可写绝对路径
```

或者打包成 npm 包后 `dsh plugin --profile desktop add <pkg>`，写进 `profiles/desktop/package.json` 的 bundles。

加载行为（实测配置）：`hmr` 默认只监听**配置文件**，所以往 `cordis.patch.yml` 追加这一行会热加载插件，不用重启桌面端；但**改插件 JS 文件本身不会热更新**，要重启桌面端，或把 `hmr.config.root` 指到插件目录。新增行本身只重组这一条，建议在空闲时加，别在跑任务时改。

插件文件用 `.mjs`：`profiles/desktop/package.json` 没有 `"type":"module"`，同目录的 `.js` 会被 Node 当 CJS，`export` 直接语法错误。

插件启动后：

1. 在 `~/.codex-mobile-control/dsh-bridge/endpoint.json` 写 `{ url, token, pid, version }`（`0600`，仅当前用户可读）。
2. 在 `ctx.webServer` 注册 `/cmc/dsh/*` 路由，只接受 `127.0.0.1` + `Authorization: Bearer <token>`。
3. 网关读 `endpoint.json`，连上；`pid` 变了就重连。
4. 桌面端退出 → 文件删除/心跳消失 → 网关标记 DSH 离线；下次需要时网关可以自己拉起桌面端（可选）。

### 5.3 用到的 DSH 扩展点

优先用 `ctx.sessionController`（官方 Web UI 的 Host 侧入口），而不是自己拼 `ctx.agents`。它已经处理了「冷会话 resume + preset 组装 + 附件校验 + requestId 幂等 + 事件缺口检查」。

| 能力 | DSH 接口 | 说明 |
| --- | --- | --- |
| 列会话 | `ctx.sessionController.list({}, signal)` | 冷读，不激活 Agent；返回 `running`/`cwd`/`updatedAt` |
| 读历史 | `ctx.sessionController.page({address, throughSeq}, signal)` | 分页，按 seq |
| 订阅实时流 | `ctx.sessionController.follow({address, assistantStream:true}, signal)` | **一条 AsyncIterable 同时给 snapshot、持久事件、逐字 delta**；seq 有缺口会直接抛错，重连必须带 cursor 重拉 |
| 拿/恢复会话 | `ctx.sessionController.resolveAgent(sessionId)` | 活会话直接命中；冷会话 `resume`；失败码含 `session/writer-held` |
| 发消息 | `ctx.sessionController.prompt({requestId, sessionId, mode:'queue'\|'steer', content}, signal)` | 内部做 resolve、附件、去重；`requestId` 复用可做乐观回显 |
| 停止 | `ctx.sessionController.cancel({sessionId})` | 同步；只对已 attach 的 Agent 有效 |
| 切模型 | `ctx.sessionController.selectModel({sessionId, provider, model})` | 写 `model/selection` 事件 |
| 切权限 | `ctx.permissionPresets.set(session, name)` | 需要活的 `Session` 对象 |
| 审批 | `ctx.on('approval/request', async (req,next)=>..., {prepend:true})` | 返回 `allowed-once` / `rejected` / `cancelled` / `unavailable`；**必须 prepend**，否则会被 `dsh-api-remotes` 先转发给浏览器 |
| 提问 | `ctx.on('user-questions/request', async (req,next)=>..., {prepend:true})` | 返回 `{answers:[{id, selected, custom?}]}`；同样必须 prepend |
| 状态/生命周期 | `agent/status`、`agent/created`、`agent/disposed` | 线程 running/idle |
| 持久事件 | `session/event` | 根 context 上未打 tag 的监听器默认可收所有 Agent |
| 自定义路由 | `ctx.webServer.register({kind:'prefix', path:'/cmc/dsh', handler})` | 普通路由**不经过** `/api` 的 cookie 栅栏，鉴权要自己做 |

一个容易踩的坑：`dsh-agent/README.md` 里 `source:{kind:'plugin'}` 的示例是错的（`dsh-llm` 的 `MessageSourceMap` 没有这个 kind）。走 `sessionController.prompt()` 就不用手写 source。

`sessionController` 属于 Web/Desktop 应用层；`acp` profile 里没有它（P0 的测试宿主实测为空，插件回退到 `agents`）。目标宿主是桌面 profile，所以正式路径没问题，但插件仍应做 `ctx.get('sessionController')` 的可选判断，便于在最小 profile 里降级。

### 5.3.1 实现顺序上的硬约束

- **审批/提问的监听必须 `{prepend:true}`**。`dsh-api-remotes` 在启动早期就把 `approval/request`、`user-questions/request` 转发给浏览器；后注册的监听器永远轮不到。要「手机优先」就 prepend 后自己决定答不答；要「谁先答谁赢」就用 `Promise.race([phone, next()])`，但要接受浏览器一定也会看到请求。
- **桥接插件必须寄生在桌面进程内**。它一旦 `resume` 某个会话，就拿到了写租约（`session/writer-held`），会反过来挡住桌面。所以不做「网关另起一个 DSH 去 resume」。
- **不要裸调 `ctx.agents.resume()`**：没有 `setup` 就得到没有工具、没有系统提示的空世界；用 `sessionController` 的路径。
- **插件文件用 `.mjs`**：`profiles/desktop/package.json` 没有 `"type":"module"`，同目录的 `.js` 会被当 CJS，`export` 直接语法错误。
- **HMR 只默认监听配置文件**：往 `cordis.patch.yml` 加行会热生效；改插件 JS 文件本身不会，需要重启桌面端（或把 `hmr.config.root` 指到插件目录）。
- **`session/event` 是 post-commit 但 fire-and-forget**；`agent/assistant-stream` 是进程内瞬时流。打字机效果用后者，断线重放用前者的 `seq`。

### 5.4 协议（插件 ↔ 网关）

> 实现说明：本节是最初设计稿（WS 双向）。实际实现按「沿用宿主已支持的 HTTP/SSE」原则落地为 HTTP 请求 + SSE 事件流，见 6.1 的 v2 协议；WS 升级留待确有需要时再做（宿主 webserver 也有 `registerUpgrade`）。

WS，双向 JSON。请求带 `id`，事件不带。

```jsonc
// 网关 -> 插件
{"id":"1","method":"hello","params":{"protocol":1}}
{"id":"2","method":"sessions.list","params":{}}
{"id":"3","method":"session.attach","params":{"sessionId":"...","throughSeq":0}}
{"id":"3b","method":"session.page","params":{"sessionId":"...","fromSeq":100,"toSeq":123}}
{"id":"4","method":"session.prompt","params":{"sessionId":"...","text":"...","mode":"steer|queue","requestId":"..."}}
{"id":"5","method":"session.cancel","params":{"sessionId":"..."}}
{"id":"6","method":"approval.answer","params":{"requestId":"...","decision":"allow|reject"}}
{"id":"7","method":"question.answer","params":{"requestId":"...","answers":{...}}}
{"id":"8","method":"approval.mode","params":{"mode":"both|mobile|desktop"}}

// 插件 -> 网关（事件）
{"event":"ready","data":{"version":"0.2.0-rc.2","capabilities":["approval","questions","steer"]}}
{"event":"session.snapshot","data":{"sessionId":"...","status":"running","model":"..."}}
{"event":"session.event","data":{"sessionId":"...","seq":123,"type":"tool/call","payload":{...}}}
{"event":"assistant.delta","data":{"sessionId":"...","text":"...","kind":"text|reasoning"}}
{"event":"approval.requested","data":{"requestId":"...","sessionId":"...","tool":"shell","detail":"..."}}
{"event":"approval.resolved","data":{"requestId":"...","decision":"..."}}
{"event":"session.status","data":{"sessionId":"...","status":"idle|running"}}
```

设计原则：

- **事件带 `seq`**（DSH 持久事件本来就有）。`session.attach` 返回 snapshot + cursor，之后的缺口用 `session.page` 按 seq 补；`follow()` 遇到 seq 不连续会直接抛错，所以不能假设「重连就能续」。
- **瞬时 delta 不重放**：重连后以一次 `session.attach` 的 snapshot 为准，`/prompt` 的 `requestId` 用于幂等去重和乐观回显。
- **审批结果幂等**：同一个 `requestId` 重复回答返回同一结果，避免手机重试把桌面端的待办点两次。
- **能力协商**：`ready.capabilities` 里声明插件版本支持什么，网关据此隐藏不支持的按钮，而不是报错。

### 5.5 事件映射

| DSH | GatewayEvent |
| --- | --- |
| `agent/assistant-stream` text chunk | `message.delta` |
| `agent/assistant-stream` reasoning chunk | `reasoning.summary` |
| `session/event` `tool/call` | `tool.started` |
| `session/event` `tool/result` | `tool.completed` |
| `session/event` `turn/start` / `turn/end` | `turn.started` / `turn.completed` |
| `session/event` 标题事件 | `thread.title.updated` |
| `approval/request` | `approval.requested` |
| 审批结果 | `approval.resolved` |
| `agent/status` | `thread.status`（经 `thread.started`/状态事件） |

历史仍然可以走现有的 `deepseekNativeSessions` 文件读取（离线也能看）；在线时以插件快照为准，避免「文件 tail 慢半拍」和重复事件。

### 5.6 审批的双端语义

这是「躺床上」最关键的交互，建议直接采用社区已经验证的模型：

- `approvalMode: both`（默认）：桌面和手机同时显示同一个待办，**任意一端回答，两端一起消失**。
- `approvalMode: mobile`：手机独占（人在床上，电脑没人）。
- `approvalMode: desktop`：只在桌面弹（手机只收通知，不弹卡片）。

实现上：

- 插件用 `{prepend:true}` 抢在 `dsh-api-remotes` 之前拿到请求，再按 `approvalMode` 分流。
- `desktop`：直接 `next()`，手机只收通知。
- `mobile`：自己 hold，等手机回答；浏览器不弹。
- `both`：先 `next()` 把请求放给浏览器，同时推给手机，`Promise.race` 取先答的；两端用同一个 `requestId`。
- 请求的 `signal` 被中止（桌面自己点了/轮次结束）→ 手机收到撤回，卡片置灰。
- **待实测点**：手机先答时，浏览器那张待办卡能否被 `approval/decided` 事件或转发层自动收起。`dsh-mobile-remote` 声称做到了双端同步（它用内核远程事件通道），P1 第一件事就是复现这条路径；如果收不起来，就退化成「both 只在桌面弹、手机只读」，或者改成「手机独占 + 桌面通知」。

> `dsh-mobile-remote` 的 README 明确写了这套 `approvalMode` 和「任一端回答两端同步消失」，可以直接对照它的实现。

### 5.7 与现有网关/Android 的接入点

- 在 `assistantTransports` 里给 `deepseek` 增加 `dsh-bridge`，优先级：桥在线 → 桥；桥不在 → 现有 ACP（降级）；再不行 → 只读历史。
- `agentSessions.start()` 里对 `deepseek` 走新路径：不再 spawn ACP 子进程，而是 `bridge.prompt()`；`consume()` 的事件由桥推送。
- 去掉 `agentSessions.ts:714` 那条「桌面在跑就拒绝」的限制——桥在线时这是正常场景，应该允许 steer。
- 线程模型、历史分页、附件、审批 UI 都复用现有实现，Android 端理论上不需要改协议，只需要展示更多事件类型。

### 5.8 安全

- 插件路由只绑 `127.0.0.1`，只认 Bearer token；token 每次桌面端启动轮换，写 `endpoint.json`（`0600`）。
- 网关对手机的鉴权、公网隧道、设备配对沿用现有机制，不把 DSH 端口暴露出去。
- 插件不读取/不转发系统提示词、请求快照、压缩摘要；只转发会话可见事件（和 `dsh-mobile-remote` 的隐私取舍一致）。
- 卸载：删除 patch 条目 + 删除 `endpoint.json`；不碰 DSH 会话数据。

---

## 6. 实施计划

### P0（0.5–1 天）：可行性 spike

**状态：已完成（2026-11-08），已被 P1 取代。** P0 用 `acp` profile + `agents` 回退证明了路由/鉴权/SSE 可用；P1 起回退路径已删除（见 6.1）。

### 6.1 P1 最小业务闭环（2026-11-08 已验证）

桥插件收敛为「只走 `sessionController`」，网关侧新增客户端模块。以下结论全部对照本机 `@deepseek-ai` 0.2.0-rc.2 源码核验，并在隔离宿主实测：

**核验修正（文档此前与源码的差异）：**

- `sessionController` 的 `list/page/follow/prompt` 第二个参数是 `signal`（`AbortSignal`），不是 options 对象；`page`/`prompt`/`follow` 内部直接 `signal.throwIfAborted()`，**必须传**（`list` 可选）。P0 原型没传是因为它没调用这些方法。
- `page` 的 `throughSeq` 必须来自 follow 快照（或不超过当前持久化 cursor），超过即 `gateway/bad-request`；冷读入口是 attach 快照的 `cursor`，更早历史用 `beforeSeq` 往前翻。
- `SessionSummary` 字段是 `agentAvailable/updatedAt/running/blank/cwd/projections`——**没有 title**；标题在 `projections.values.title`。桥原样透传，不造字段。
- 审批/提问是 **Agent-scoped Cordis waterfall**（`ctx.waterfall(scopeTarget(agent,agent),...)`），顺序链不是并行广播：不调 `next()` 即否决后续；`{prepend:true}` 只是把监听器 unshift 到链头。`dsh-api-remotes` 以非 prepend 监听器把两个事件转发给浏览器，所以桥必须 prepend 才能「先看到」。双端竞速只能由监听器自己 `Promise.race([next(), 手机])` 实现——宿主没有内建 race。
- 审批 outcome 词表：`allowed-once|rejected|cancelled|unavailable`，非法返回值被归一为 `unavailable`；`signal` 中止 → `cancelled`。提问监听器返回 `{answers:[{id,selected,custom?}]}`，必须恰好覆盖每个问题 id，否则 `BAD_ANSWER`；无 answerer 时宿主抛 `NO_PROVIDER`。
- 桥收审批/提问的 `requestId` 由桥自己生成（宿主 `approval/asked` 审计事件里的 `id` 是另一个域）；「另一端收 resolved」的权威来源是 durable 的 `approval/asked`+`approval/decided` 审计对（带同一 id），由 follow 流推给两端。
- `follow()` 对 seq 缺口抛 `gateway/internal "session event stream skipped seq N"`，不会自动补页；重连以新快照 cursor 为准。快照 `records` 只含最近一页，更早历史走 `page`。
- 多宿主 endpoint：原 P0 单文件 `endpoint.json` 会互覆。现在每个宿主写 `endpoint-<pid>.json`，客户端枚举按 `pid` 存活 + `startedAt` 最新选择；插件卸载只删自己的文件。

**协议（v2，HTTP + SSE，均已实测）：**

```text
GET  /cmc/dsh/state          → {ok,pid,version,capabilities}
GET  /cmc/dsh/sessions       → {ok,items:[SessionSummary]}        冷读，不激活 Agent
POST /cmc/dsh/session/create {cwd}          → {ok,sessionId}
POST /cmc/dsh/session/page   {sessionId,throughSeq,beforeSeq?,maxMessages?}
POST /cmc/dsh/prompt         {sessionId,text,mode:'queue'|'steer',requestId?}  requestId 幂等（宿主内建）
POST /cmc/dsh/cancel         {sessionId}
POST /cmc/dsh/attach         {clientId,sessionId}   为该 SSE 客户端开一条 follow
POST /cmc/dsh/detach         {clientId,sessionId}
POST /cmc/dsh/approval.answer {requestId,decision:'allow'|'reject'}  重复回答 409/404
POST /cmc/dsh/question.answer {requestId,answers:[{id,selected,custom?}]}
GET  /cmc/dsh/events         → SSE:
  ready {clientId,pid,version,capabilities}
  capabilities {capabilities}            sessionController 晚到时补推
  session.snapshot {sessionId,header,cursor,records,hasMore,projections,assistantStream?}
  session.event {sessionId,event}        durable 事件原样（含 approval/asked、approval/decided、user-questions 投影、tool/call、turn/*）
  assistant.stream {sessionId,frame}     逐字流 start/chunk/end；chunk.chunk 是 {type:'text-delta'|'reasoning-delta'|...}
  agent.status {sessionId,status}
  approval.requested / approval.resolved {requestId,...,source:'mobile'|'desktop'}
  question.requested / question.resolved
  session.gap {sessionId,message}        follow 断流，客户端需重新 attach
```

**实测记录（隔离宿主 `dsh --profile web --port 0 --no-open --patch host.patch.yml`，专用 workspace，真实 DeepSeek 模型轮）：**

- 15 步闭环全过：connect/ready → 列表（791 个本机会话冷读）→ 建会话 → attach 快照（cursor=2）→ 首轮发送 → 正文逐字流（text-delta）→ `turn/end` 真实终态 → idle → 同 `requestId` 重复发送 durable 事件数不变（幂等）→ 运行中 `steer` 被接受且该轮正常结束 → `ask_user_question` 经桥到达手机端、手机回答后 turn 完成 → 冷读翻页 → 断开重连 attach 快照恢复（cursor 49 ≥ 47）。
- 审批链实测：模型申请 pwsh 提权 → `approval.requested` 推到桥 → 手机 `allow` → 审计对落盘 `approval/asked`(seq=67) + `approval/decided`(seq=68, `allowed-once`) → turn 完成。
- 收敛验证：`acp` profile 宿主（无 `sessionController`）里桥正常加载，`capabilities=[]`，业务端点返回 501 `bridge/host-profile`（明确错误，无 `agents` 回退）；与 web 宿主 endpoint 并存互不覆盖。
- 慢消费者：每客户端 512 帧上限，超限断开，重连走快照恢复；SSE 心跳 15s；`detach`/断开即释放 follow（宿主 follow 的监听器与 AbortController 一并清理）。
- 原始日志：`artifacts/glm53-architecture-20261108/dsh/`（closure-run.log、approval-run.log、recheck-run.log、dsh-host.log）。

**交叉复查后的修复与补测（2026-11-08 第二轮，recheck-run.log，9/9 全过）：**

- 修复：`/cancel` 原是唯一无超时的会话端点 → 桥侧加 30s 上限（504），client `call()` 透传 `signal`，`prompt()` 130s（盖过桥侧 120s 让桥的错误先浮出）、`cancel()` 30s；审批/提问监听器的 `{once:true}` abort listener 在 signal 未中止时悬挂累积 → `abortRace()` 在 race settle 后 `removeEventListener`。
- 补测结论（隔离宿主、真实模型轮）：
  - **cancel**：运行中 cancel 12ms 返回、随后 idle（真实终态）；client 预中止 signal 透传验证 `AbortError`。host 卡死的 504 路径未真实触发（不动运行实例），代码路径与 `/sessions` 相同的 race 模式。
  - **steer-on-idle**：idle 会话上 `mode:'steer'` 返回 `accepted:true` 并作为**新轮执行**（有 assistant/message 回复，无错误透传）——网关"非运行中放行 steer"的桥路径安全。
  - **user/message 双回显（给 6.2）**：`controller.prompt` 写入的 durable `user/message` 事件 `source.kind==='user'`、`source.rpcId` 为网关传入的 requestId（实测 `rpcId:"recheck-first"`）。网关手动 publish 的 `user.message` 与 watcher 事件流合成的 `user.message` **会重复**；去重键可用 `source.rpcId`（带 rpcId 的行说明由网关提交、已有手动回显），或撤手动 publish 改由事件流回显，二选一由网关侧定。

**未验证（下一入口）：**

- 桌面 Electron profile（`dsh-desktop`）真实加载：同一插件代码，但桌面宿主由 Electron 拉起，需用户在桌面 profile 安装 patch 并重启桌面端（未获本次授权，不动正在跑的桌面 profile）。隔离验证用的是同服务的 `web` profile（相同 `dsh-web-app` bundle 与 `~/.dsh` 持久层）。
- 双端审批的浏览器侧观感：`next()` 让浏览器同时收到请求，手机先答后浏览器卡片是否自动收起，取决于浏览器 UI 对 `approval/decided` 审计事件的处理（dsh-client-ui-approval 未逐行核）；本轮验证的是桥侧 race 与审计落盘正确。
- 网关接线（`agentSessions.ts` 等）不在本任务文件所有权内，精确补丁见交付报告。

### 6.2 网关接线（2026-11-08 主代理已实施）

`server/src/services/agentSessions.ts` 三处最小接线，全部"桥在线走桥、桥不在保持原行为"：

- **运行中发送**：deepseek 原生会话 `running` 时，原先的"桌面会话仍在运行"硬拒绝改为——桥在线且纯文本时经 `bridge.prompt(mode:'queue')` 入队（`requestId` 幂等沿用宿主内建）后直接返回，**不手动发布 user.message**：durable 行自带 `source.rpcId=requestId`（见 6.1 双回显实测），回显统一由原生日志 watcher/历史读取呈现，重载与重连一致；带图片/附件或无活桥时仍是原拒绝。空闲会话的发送路径不变（仍走原 ACP，单写者无冲突）。
- **运行中 steer**：`steer()` 对非本进程持有的 deepseek 会话经桥 `mode:'steer'`。
- **停止**：`turn.interrupt` 对非本进程持有且原生状态确认为 running 的 deepseek 会话经桥 `cancel`。
- 事件与终态不重建第二套流：仍由现有 `watchDeepSeekSessions`（chokidar 原生日志 watcher，running→idle 迁移时合成真实 `turn.completed`）驱动时间线。
- 桥客户端模块惰性加载、端点每次现查（无活桥结果不缓存，桌面后启动仍可发现）。
- 回归：`server/scripts/dsh-bridge-wiring.test.mjs` 验证无活桥时三个入口保持原报错；桥在线路径由上文隔离宿主闭环覆盖（同一客户端模块）。审批/提问接入网关审批 UI 尚未接线（桥端 `approval.answer/question.answer` 与双端 race 已实测，见 6.1）。

### P1 剩余（桌面接入）

- 桌面端同进程接入（patch 安装 + 重启提示 + 一键卸载）。
- 网关审批/提问链接入现有审批 UI（桥 SSE `approval.requested/question.requested` → 网关审批存储 → `approval.answer/question.answer`）。
- 空闲桌面会话发送整体迁移到桥（当前保留 ACP 路径，避免一次改动覆盖主路径）。
- Android：把 `deepseek` 的 transport 切到桥，保留 ACP 给独立子任务。

（会话列表/快照/实时 delta/工具事件、steer/queue、审批+提问双端竞速、断线重连快照恢复已全部在隔离宿主实测通过，见 6.1。）

### P2（1–2 周）：完整体验

- 计划/待办/工具卡片/终端输出的展示。
- 模型、思考强度、权限预设的读写。
- 图片/文件、语音输入。
- 推送（审批、提问、完成、失败），锁屏脱敏。
- 「床上模式」：大按钮、单手、深色、免打扰时段、醒来摘要。

### P3：产品化

- 安装器/升级器：检测 DSH 版本、插件版本、兼容矩阵、诊断页。
- 多桌面端/多工作区。
- 与现有 Codex/ZCode 的共享后端统一成一套「Harness 桥」抽象。

---

## 7. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| DSH 仍是 `0.2.0-rc.2`，插件 API 会漂 | 升级后桥挂 | 插件声明 `peerDependencies`；`hello` 做能力协商；失败自动降级 ACP；诊断页显示版本 |
| 改用户的 `profiles/desktop/cordis.patch.yml` | 装/卸不干净 | 只追加带 id 的 insert；提供一键卸载；改动前备份；不覆盖用户已有条目 |
| 双端审批冲突 | 同一请求被答两次 | `requestId` 幂等；`signal` 撤回；`approvalMode` 明确归属 |
| 手机拿到 token | 本机其他程序可读 | 文件 `0600` + 每次启动轮换 + 只绑 loopback；不写日志 |
| 社区方案许可证 | 法务风险 | 只读参考 MIT/Apache-2.0；不复制 no-license（`ds-harness-remote`）和 AGPL（`dsh-go`、CloudCLI）代码 |
| 桌面端不在跑 | 手机没得连 | 网关按需拉起桌面端；或提示用户「先在电脑上打开 DSH」 |

---

## 8. 已有开源项目（2026-11-08）

先说明：这一节的 star/许可/活跃度来自当天 GitHub API 与 README；`web_search` 后端当天返回 401，所以没有走搜索引擎，全部是直接抓取。

| 项目 | 形态 | 连接方式 | 同会话 | 许可 | 值得借鉴 | 注意 |
| --- | --- | --- | --- | --- | --- | --- |
| [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote) | DSH 插件 + Web/Android/iOS | WebRTC P2P → TURN → 加密 relay | ✅ 多客户端 | **无 license** | P2P 回退链路、按连接隔离的流 | 无 license，不能抄代码 |
| [saya-ch/dsh-mobile](https://github.com/saya-ch/dsh-mobile) | DSH 插件 + Android + iOS PWA | 局域网/Tailscale/cloudflared/FRP/反代 | ✅ | Apache-2.0 | Web Push 六类提醒、锁屏脱敏、私有 CA、扫码配对 | 功能面很大，适合当产品参考 |
| [201222-L/dsh-mobile-remote](https://github.com/201222-L/dsh-mobile-remote) | DSH 插件 + Flutter Android | HTTP/SSE，插件跑在 DSH 进程内 | ✅ | **MIT** | `approvalMode: both/mobile/desktop`、双端同源审批、推送聚合、微信式上翻 | iOS 未开发；和别的 `/m` 插件会抢路由 |
| [Clarklevis1995/dsh-mobile](https://github.com/Clarklevis1995/dsh-mobile) | DSH 插件 + KMP Android/iOS | WebSocket（`dsh-plugin-mobile-gateway`） | ✅ | MIT | KMP 一套逻辑双端、语音复用宿主插件 | 依赖自家网关插件 |
| [ccch1mneyyy/dsh-go](https://github.com/ccch1mneyyy/dsh-go) | 原生 Android | 本机引擎或远程主机 | 部分（切换主机） | **AGPL-3.0** | 图片/语音、审批卡片、桌面宠物状态外化 | 不是双端共驱；AGPL |
| [summer1238/dsh-remote-web-gateway](https://github.com/summer1238/dsh-remote-web-gateway) | Web 网关 | 扫码配对 + 授权 | ✅ | MIT | 一次性配对码、设备撤销 | 2026-08 后更新慢 |
| [slopus/happy](https://github.com/slopus/happy) | 原生 iOS/Android | CLI 包裹 + 自建 E2E relay | ✅ 多人协作 | MIT | 多人同时看/接管、原生双端 | 自建 relay 的运维成本 |
| [coder/agentapi](https://github.com/coder/agentapi) | HTTP/SSE 包装 | PTY 抓屏 | ✅ | MIT | `/status` + SSE 的事件模型 | 已 deprecated，方向被官方 SDK 取代 |
| [amantus-ai/vibetunnel](https://github.com/amantus-ai/vibetunnel) | 浏览器终端 | PTY 代理 | ✅ | MIT | 「浏览器即终端」的零客户端 | 不是 agent 语义 |
| [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui) | Web UI | 本地 Node + WS | ✅ | **AGPL-3.0** | 移动优先的信息架构 | AGPL |

另外两个官方参考：

- **Claude Code Remote Control**（[文档](https://code.claude.com/docs/en/remote-control)）：终端/浏览器/手机交替发消息、进度跨设备同步、手机发图、断线重连。交互设计值得抄，但它需要订阅、不支持 API key，不能直接用在 DeepSeek 端点上。
- **DSH 官方反向代理**（[public-deployments](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/docs/user/guide/public-deployments.md)）：`--public-url` 只是广告，`--trusted-host` 才放行；代理要保留 `Host`、转发 Upgrade、改写 cookie `Path`。这是 C 方案的官方依据。

**这条路的共识**（不是我们拍脑袋）：

1. 会话唯一真源放在电脑端，手机不重跑 Agent。
2. 审批要双端同源，任一端回答两端消失。
3. 传输层别自研：ACP 的远程传输还停在 RFD，Codex app-server 的 WS 自标 experimental；要么用官方反代，要么用插件 + 本机 WS。
4. 推送/锁屏/语音才是「床上」的胜负手，不是会话通道。

---

## 9. 建议的下一步

> 2026-11-08 更新：第 2 条（收进现有 App）的 P0/P1 主体已经落地——插件、网关转发、`canSteer`、steer、stop 全部跑通。下面 1、3 两条只作为历史决策记录保留；现在剩下的是 9.1。

### 9.1 剩下的活（按优先级）

1. **附件**：桥目前拒绝带图/带文件的发送（`agentSessions.ts` 里 `DSH 桌面桥暂不支持附件`）。要么让桥把文件写进临时目录再把路径塞进 prompt，要么把附件上传做成插件侧的独立路由。
2. **打包**：`cordis.patch.yml` 里现在写的是绝对文件路径。改成 npm 包（`name: dsh-desktop-bridge`）后可以直接 `dsh plugin add`，升级不用改 profile。可参考 `201222-L/dsh-mobile-remote` 的 `approvalMode: both/mobile/desktop` 配置项。
3. **审批分流**：现在手机和桌面会同时弹审批（都是 `prepend`）。加一个 `approvalMode`，让「人在床上」时审批优先到手机，桌面端静音。
4. **冷启动**：插件改动要重启桌面进程才生效；网关和 AgentHost 也都得重启才能换 `dist`。这一步没有热更新的办法（Agent 活在桌面进程里）。

### 9.2 原始建议（保留）

按投入从低到高：

1. **只想今晚就能在床上用**：先装 `dsh-mobile-remote`（MIT）或 `saya-ch/dsh-mobile`（Apache-2.0），用它们现成的 App/PWA 顶几天；我们并行做自研桥。代价是多一个 App、和现有 Codex-mobile-control 不统一。
2. **要把 DSH 收进现有 App（推荐）**：P0 spike 已经跑通（见第 6 节），下一步是用一次真实的短任务验证桌面 profile 里的 delta 和审批，然后直接排 P1。
3. **只想先解决「桌面跑着手机不能发」**：最短路径是把 `agentSessions.ts:714` 的硬拒绝改成「桥在线则 steer，桥不在则提示」——但这只是止血，实时输出和审批仍然没有。

我的建议是 2，并且 P0 和 P1 之间不要做「半套 ACP 补丁」——那会把版本耦合和双进程问题留到以后。

---

## 附：本文引用到的本机文件

- `server/src/services/harnessAcp.ts`（ACP 启动与 patch）
- `server/src/services/agentSessions.ts`（会话调度、`native.running` 拒绝）
- `server/src/services/deepseekNativeSessions.ts`（原生会话读取）
- `server/src/services/deepseekScheduleBridge.ts`（已有的 DSH 插件先例）
- `server/src/services/deepseekAutomations.ts`（用 `--patch` 启动 DSH Web Host 的先例）
- `server/scripts/deepseek-mobile-policy.mjs`（已有的 DSH 权限插件）
- `server/scripts/dsh-mobile-bridge.mjs`（P1 桥插件，v2）
- `server/scripts/dsh-bridge-client.mjs`（P1 网关侧桥客户端）
- `docs/harnesses.md`（当前 DSH 接入说明）
- DSH 本机包：`@deepseek-ai/dsh-acp`、`dsh-agent`、`dsh-session`、`dsh-user-approval`、`dsh-host-webserver`、`dsh-client-connection`
