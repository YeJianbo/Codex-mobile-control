# 统一子代理插件

将 Codex Mobile Control 的跨 Harness 委派、查看、续聊和管理工具提供给 Codex。任务由本地网关管理，不加入 Codex 内置子代理树。

仓库根目录执行：

```powershell
codex plugin marketplace add .
node server/scripts/install-cross-harness-plugin.mjs
```

Windows 桌面插件使用相对插件根目录和启动脚本，优先读取宿主提供或 Codex 自带的 Node，避免桌面进程 PATH 缺少 Node 时出现 `program not found`。安装脚本还会把本机安装副本的命令与路径固定为当前 Node 和插件绝对路径；仓库配置不含本机盘符。Codex CLI 不在 PATH 时可传 `--codex <CLI绝对路径>`。安装更新后核对宿主 MCP 工具发现与实际调用，支持热刷新的宿主不必新建聊天；工具缺失先检查启动错误。开发时从 `server/` 执行 `npm run build` 重建随插件发布的 `server.mjs` 和 `panel.mjs`，再运行安装脚本更新缓存。

使用 `cross_harness_models` 选择真实模型，`cross_harness_start` 派发，`cross_harness_view` 查看当前聊天的任务。默认通过 MCP Apps 在聊天中内嵌面板，不启动浏览器服务。展示实际模型、进度、结果和已上报用量，自动刷新并保留续聊输入。支持继续、停止或收起任务。宿主无法渲染或用户明确需要浏览器时，才传 `mode:"browser"`，把返回的 viewUrl 交给 `open_in_codex({placement:"right",target:{type:"browser",url:viewUrl}})` 打开备用面板。

旧聊天尚未加载 MCP 工具时，执行 `node <安装插件目录>/server.mjs --view` 也能取得面板 URL；只读取当前原生 CODEX_THREAD_ID，不接受手填父 ID。面板服务仅在主动查看时启动，绑定 127.0.0.1，使用一次性短效链接交换独立的 HttpOnly Cookie，不向浏览器暴露网关凭据。后台页暂停轮询，服务闲置 15 分钟退出；过期后重新查看即可。

父会话身份来自 Codex MCP 请求的宿主 `threadId`。网关托管的其他 Harness 使用会话级环境绑定；不允许模型填写父 ID 或项目目录。插件只读取本机 `~/.codex-mobile-control/server.json` 连接回环网关，使用本机证书校验 HTTPS；发行包不含凭据。

ZCode 还可指定 `execution:"native-schedule"`，通过原生一次性任务执行和续聊。此方式要求网关已更新、ZCode 桌面原生调度器在线，使用所选账号和模型，不自动换套餐。调度器轮询会带来启动等待，界面区分调度、投递、开始和完成。该通道目前支持完全访问的纯文本子任务；受限权限、图片、会话级 MCP 注入使用直接通道。未派发可取消；已派发时只有确认所属运行时才能经网关停止，否则在原生会话停止。原生保留任务上限沿用 ZCode 限制。
