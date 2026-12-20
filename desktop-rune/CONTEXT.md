<!-- cmc:shared -->
# OpenCode 接入 CMC 的共享接口

路径相对本目录。按任务查对应行，定位到符号后再读实现。接口变化时，由改动方同步更新对应行和验证范围。

| 任务 | 入口 | 已确认的约定 |
| --- | --- | --- |
| 窗口与隔离 | `opencode.mjs` 的 `serve`、`bind`，`native.mjs` 的 `startNative` | 窗口连接本地桥接服务。原生服务处理透传请求。会话和模型归属统一用 `scope.mjs` 的 `ownsThread`、`ownsModel` 判断。 |
| 会话与侧栏 | `opencode.mjs` 的 `sessionId`、`historyPage`，`gateway.mjs` 的 `threadPage` | OpenCode 会话 ID 与 CMC 线程 ID 分开。面板通过 `(await index()).sessions` 找到当前窗口的线程，再向网关查询。侧栏和消息历史各有分页游标。 |
| 模型与权限 | `gateway.mjs` 的 `history`、`getPermission`、`setPermission` | `settings.model` 用于提交，`displayModel` 展示实际模型。权限偏好按 harness 保存，只影响新会话。 |
| 用量与绑定 | `provider/index.mjs` 的 `readUsage`、`usageForTurn`、`onThread` | 新会话绑定到网关线程。通过 `/api/usage?threadId=…&tokensOnly=1` 读取累计量，已有会话按首尾差值计算。基线缺失或计数回退时不填本轮用量。 |
| 发送与恢复 | `live.mjs` 的 `liveSessions` → `transport.mjs` 的 `sendTurn` | 忙时普通提交带 `queueIfBusy`。断线后用原 `requestId` 查提交结果并恢复事件。关窗只解绑，主动停止带 `expectedTurnId`，避免中断下一轮。 |
| 消息与附件 | `transport.mjs` 的 `readEvents` → `gateway.mjs` 的 `linkMedia` → `events.mjs` 的 `transcript` | 历史请求使用 `activityDetails=full`。以 `media:<hash>` 引用附件，由 `serveMedia` 按需读取。实时工具状态走 `toolEvents`，从 `gateway.mjs` 导出。 |
| 协作面板 | `plugins/cmc/init.js` → `panel.mjs` 的 `handlePanel` | 面板处理 Huddle、用量、权限偏好和子任务。`/api/cmc/approvals` 由 `opencode.mjs` 单独处理。窗口订阅走 `observer.mjs` 的 `observeSessions`。 |

## 验证范围

本地 OpenCode 原生服务配合模拟网关已验证分页、子会话隔离、模型显示、权限、联系人、排队、历史图片、编辑路径和结束事件正文。断线恢复与旧轮次中断保护用本地 WebSocket 模拟验证。用量读取和转换已对照四个已完成的 Pi 会话，输入、缓存读取和输出累计量均与原始记录一致。通过桌面界面发起真实模型调用仍待实测。
