# 助手安装与账号配置

Gateway 支持 Codex、Claude Code、Antigravity、Grok Build、DeepSeek Harness、Hermes、OpenCode、ZCode、Pi 和 Command Code。各助手使用电脑上对应的 CLI、账号和会话；选择助手后，模型列表与新会话归属该助手。

Claude Desktop 可选用本机“Codex 额度”供应商。它通过独立运行的 CLIProxyAPI 将 Claude Messages 转换为 Codex 请求，使用单独登录与 Sign in with ChatGPT 授权，不复制当前 Codex 会话的刷新令牌。安装 Windows 组件可运行 `components/local-console/scripts/install-codex-claude-bridge.ps1`；控制台的 Claude Desktop 面板提供登录、授权和创建供应商的入口。创建后在混合供应商中选择该供应商，并填写有权使用的 GPT 模型 ID；切换路由由用户决定。

该组件仅监听本机 25822，使用本机随机密钥，CLIProxyAPI 采用 MIT 许可。OpenAI 的 ChatGPT 计划调用要求单独授权，实际模型可用性以账号及请求结果为准；工具、图片和流式行为以转换组件与模型的支持情况为准。

在 Android「设置 → 助手管理」或 Web 管理后台查看运行状态、账号和公网访问设置。公网访问需要先完成设备绑定；关闭某个助手的公网访问后，仍可停止已有任务和处理待审批请求。

## 账号与模型

在 Web 管理后台的「账号」和「模型」页面，或 Android 设置中管理已接入的账号及中转配置。CLI 可执行文件和账号需要在电脑上安装或登录；Windows 控制台安装包包含 Gateway 接入代码。

模型目录由对应助手提供，可用模型、上下文、思考强度和输入类型以当前 CLI 返回的信息为准。功能差异见 [功能对照](feature-parity.md)。

## 定时任务

Web 和 Android 的「定时任务」按当前执行器显示任务和可绑定的会话，也可从会话菜单新建任务。选择「仅一次」可指定日期和时间；固定时间按编辑设备显示的时区保存。列表展示运行时间和调度来源。

- Codex 的周期任务使用桌面端原生自动化，一次性任务由网关调度。
- ZCode 使用已安装桌面端的原生任务仓库和调度器，支持编辑、暂停、恢复和删除。任务可单独指定供应商、模型和思考强度，例如每天 23:00 使用 Start Plan 模型；执行时需保持 ZCode 桌面后台运行。
- DSH 使用官方 ScheduleService。首次创建任务时按需启动仅监听本机的原生 Web Host，沿用 DSH 的会话和供应商配置；控制台管理的任务使用独立原生存储，避免其他 DSH Host 重复投递。网关重启后恢复已配置的后台。支持固定时间单次、分钟、小时、每天、工作日和每周；原生接口没有暂停操作，删除会同时移除该任务的投递记录。
- AGY 等其他执行器由网关调度，结果回到指定会话。会话忙碌时等待空闲，停机错过的周期合并为一次执行。

ZCode 绑定已有会话的任务继承该会话的权限，不覆盖为 `build`。一次性任务投递后「调度已结束」只表示不再投递；「本次执行」依据本次原生输入队列和轮次记录显示排队、开始或完成，不使用会话上一轮的结果。执行状态读取在独立原生任务 Worker 中完成，按任务和消息主键查询，不解码完整历史。

ZCode 由网关启动的会话通过 `interaction/requestPermission` 接入控制台审批，完全访问时直接返回允许。桌面原生进程若没有进入共享桥，其审批只送往桌面，读取原生会话数据库不会接入审批，也不能向另一进程回复。排查时先确认共享端点和实际运行进程；安装更新可能替换共享 CLI 入口，已有进程需在自然结束后再重新绑定。重新投递任务或只改数据库权限不能接管原进程的待审批请求。

只有启用控制台调度的任务才启动其调度轮询；未创建过 DSH 任务时不会自动启动 DSH 服务。

## Antigravity

Antigravity 使用本机 AGY CLI。模型选择器读取 CLI 模型目录；额度面板显示当前模型对应的额度组和重置时间。

CLI 使用所选权限模式执行任务。逐项审批与图片输入等能力取决于当前 AGY CLI 提供的接口。

## DeepSeek Harness

DeepSeek 使用官方 `dsh` CLI 和 ACP 会话。电脑控制台可以配置供应商地址、模型和凭据，也可以使用 CLI 自带页面：

```powershell
dsh web --no-open
```

在终端打开输出的登录链接，进入 Models 配置供应商。DeepSeek 官方 Messages 兼容地址为 `https://api.deepseek.com/anthropic`。控制台也会读取桌面配置 `~/.dsh/profiles/desktop/cordis.patch.yml` 中的自定义模型。

安装官方包：

```powershell
npm install -g @deepseek-ai/dsh@0.2.0-rc.2
```

可通过 `CODEX_MOBILE_CONTROL_DEEPSEEK_BIN` 指定 CLI 路径。[DeepSeek Harness 文档](https://github.com/deepseek-ai/deepseek-harness)介绍供应商和模型配置。

## Hermes

Hermes 使用 `hermes acp`。在管理后台选择供应商、模型和认证方式；也可以通过 `hermes setup model` 使用原生向导。OpenAI 订阅授权和 API Key 分别配置。

使用 Conda 安装 Hermes 和 ACP 依赖：

```powershell
git clone https://github.com/NousResearch/hermes-agent.git D:\Tools\hermes-agent
conda create -p D:\Tools\hermes-conda python=3.14 pip -y
conda activate D:\Tools\hermes-conda
python -m pip install -e 'D:\Tools\hermes-agent[acp]'
$env:HERMES_DISABLE_LAZY_INSTALLS='1'
hermes setup model
```

可以用 `CODEX_MOBILE_CONTROL_HERMES_BIN` 指向该环境的 `Scripts\hermes.exe`。更多配置见 [Hermes Agent](https://github.com/NousResearch/hermes-agent)。

## Command Code

使用官方原生 ACP，不需要额外桥接包。要求 Node.js 22 或以上：

```powershell
npm install -g command-code
command-code login
```

Windows 使用 `command-code` 或 `cmdc`，不要运行系统的 `cmd`。也可通过 `CODEX_MOBILE_CONTROL_COMMANDCODE_BIN` 指定可执行文件的绝对路径；网关会检测本机托管安装 `~/.codex/tools/harnesses/commandcode/node_modules/.bin/command-code.cmd`。无头认证使用原生 `COMMAND_CODE_API_KEY`。

登录后刷新模型目录，在 Web 或 Android 的助手选择中选择「Command Code」。模型和每个模型的思考强度来自原生 ACP；会话恢复、图片和计划模式按原生能力启用。原生 `~/.commandcode/providers.json` 中的自定义供应商沿用 Command Code 自身配置。

普通会话支持工具审批和选择题；完全访问使用原生 `bypass` 模式，计划模式使用 `plan`。统一 Subagent 可选择 `commandcode::…` 模型，沿用任务状态、结果、继续、停止和 MCP 查看工具。由于原生允许规则可能自行放行工具，目前不声明支持强制只读或文件范围限制，受限父任务不会被悄悄扩大权限。

网关只累加响应 `_meta.usage` 的本轮用量，不把顶层会话累计用量重复入账；缓存读取和写入分别保留。未返回本轮用量时保留未知，不借用累计值。账号套餐额度没有接入，不显示虚构额度。

官方说明：[ACP](https://commandcode.ai/docs/acp)、[Windows](https://commandcode.ai/docs/windows)。

## Pi

Pi 通过其原生 RPC 客户端 `@earendil-works/pi-coding-agent` 的 `RpcClient` 接入，不再经过 `pi-acp`。电脑需安装 Node.js 22 或更高版本和 Pi：

```powershell
npm install -g @earendil-works/pi-coding-agent
pi
```

在 Pi 中完成供应商登录或 API Key 配置，再刷新控制台的模型目录。模型选择器只显示 `~/.pi/agent/models.json` 里声明过的供应商与模型；Pi 自带目录和扩展注册的条目不会列出，因为未配置凭据的模型选中后必然失败。每个模型支持哪些思考档位来自它自己的 `thinkingLevelMap`（`null` 表示不支持），不是所有模型共用一条档位阶梯。

原生能力：一个会话一个长期进程（按 cwd + session 池化），运行中可排队 follow-up、立即引导（steer）、撤回队列、停止、压缩上下文；工具调用保留参数、流式输出、结构化 details、图片和错误状态；扩展的 confirm/select/input/editor 作为真实交互请求呈现，notify 以可见行显示。会话池按 Pi 原生事件判断忙闲，容量满且都在运行时返回忙碌而不是回收任务；空闲连接会被回收，再按同一原生 session ID 恢复。

扩展状态通道已接通：`setStatus` 以状态行显示在输入框上方（`statusText` 缺失或空串表示清除该键）；`setWidget` 以键控块渲染在输入框上方或下方（Pi 1.4.0 的 `belowEditor` 映射为下方，`widgetLines` 缺失表示移除）；`set_editor_text` 一次性写入输入框草稿，只在草稿为空或等于扩展上次写入时直接应用，否则保留用户草稿并提示。三通道均为实时状态：权威快照随线程设置下发（`extUi`，仅含状态与 widget），不持久化进聊天历史，重连不会用旧写入覆盖草稿。Pi 工具由自身执行，网关不逐项审批；会话恢复、模型和图片能力以原生客户端实际返回为准。

分支通过 Pi 自己的会话树实现：`SessionManager.createBranchedSession` 生成只含根到目标 entry 的新会话文件，新线程沿用原模型与思考档位、不继承父会话的扩展状态，原会话不被修改。`GET /api/threads/:id/branch-entries` 列出可分支的用户/助手消息，`POST /api/threads/:id/fork` 用原生 entry id 创建分支；Pi 分支不会调用 Codex 的 `thread/fork`。Web 在线程菜单提供"会话分支树"弹窗，Android 提供同名底层弹层，都能从任意一条消息创建分支并切换到新线程。

本机配置 ECNU 时，Pi 可以复用 DeepSeek Harness 的 ECNU 凭据，密钥只传给 Pi 子进程。电脑端设置中也可添加其他 ACP 助手：填写可执行文件的绝对路径和逐行参数；已有会话绑定原配置，修改启动命令后需恢复原配置或新建会话。

ECNU 的思考档位按学校的模型能力显示为「关 / 中 / 高 / 超高」。关闭时发送 `thinking.type=disabled`；开启时发送 `thinking.type=enabled`，并将三档分别映射到 ecnu-max 的 `low / high / max` 或 ecnu-plus 的 `low / medium / xhigh`。网关对官方 ECNU 地址使用学校推荐的 Chat Completions 配置，不修改 DeepSeek 桌面端配置；其他供应商继续使用自己的模型能力。

## 用量和费用

Web「统计」和 Android「电脑控制台 → 统计」按来源展示可读取的 Token、速度和费用。实际金额、供应商估算、参考价格及订阅包含分别标识；未知用量或价格显示为「—」。额度查询取决于各助手提供的账号接口。

Pi 读取其原生会话用量；自动科研 Agent 只统计自有引擎的 API 请求，不把 Codex 等外部助手或上下文累计快照重复计入。自动科研统计通过 `AA_DATA_DIR` 指定数据目录。ECNU 参考费用依所选模型价格估算，缺失缓存数据的记录不估价。

品牌图标来源见 [图标说明](harness-icons.md)。
