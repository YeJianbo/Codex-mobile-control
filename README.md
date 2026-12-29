# Cross-Harness Agent Platform

让不同的 Coding Agent 跨 Harness 协同工作，支持子任务派发、直接通信，以及通过桌面、Android 和远程 MCP 接入。在 Android、浏览器或 Windows 桌面控制台中连接电脑上的 AI 助手。你可以继续已有会话、处理审批、浏览工作区和查看用量。客户端通过同一台电脑上的网关访问助手，Local Console 负责账号、模型和设备管理。

## 下载与安装

在 [GitHub Releases](https://github.com/YeJianbo/cross-harness-agent-platform/releases) 下载 Android APK 和 Windows 安装包。手机也可从应用内更新，或使用电脑控制台提供的下载地址。

Windows 安装后打开 Web 控制台，在「接入 → 网关与手机」设置连接和密码，再用手机扫码绑定。已有用户可以覆盖安装 APK。详细步骤见 [安装与绑定](docs/installation.md) 和 [手机使用](docs/mobile-usage.md)。

## 功能

- **聊天与会话**：流式回复、图片与文件、消息编辑、任务队列、提问和审批；按工作区管理会话。
- **多助手**支持 Codex、Claude Code、Antigravity、Grok Build、DeepSeek Harness、Hermes、OpenCode、ZCode、Pi 和 Command Code。各助手能力见 [Harness 说明](docs/harnesses.md)。
- **协作与工作流**支持跨 Harness 子代理、Huddle 会话通信和工作流调度。用法见 [跨 Harness 子代理](docs/cross-harness-mcp.md)。
- **工作区**：浏览和编辑文件、查看改动、使用终端；在会话菜单中编辑工作区指令文件。
- **管理后台**：管理账号、模型、中转配置、连接、设备、额度、用量和定时任务。
- **渠道接入**：在管理后台配置 QQ 和微信入口，将消息连接到助手会话。
- **远程连接**：支持局域网连接和配置后的公网入口，配对设备通过网关访问电脑。

Android 提供原生界面。Windows 桌面控制台提供会话、Huddle 和管理插件。Web 聊天支持电脑和手机浏览器。iOS / iPadOS 的构建说明见 [iOS 目录](ios/README.md)。

## 入口

| 入口 | 默认地址或方式 |
| --- | --- |
| Web 管理后台 | `http://127.0.0.1:25818/` |
| 本机模型中转 | `http://127.0.0.1:25819` |
| Web 聊天 | `https://电脑地址:38457/console` |
| 网关管理页 | `https://电脑地址:38457/manage/` |
| Android | 在电脑后台生成二维码后扫码绑定 |

地址和端口可在安装时配置。管理后台默认只监听本机；远程访问通过已认证的网关转发。请勿将 Codex App Server 直接暴露到网络。

公开仓库的源码更新和 GitHub Releases 中的安装包单独发布。

## 源码结构

```text
android/                  Android Compose 客户端
server/                   TypeScript 网关、Web 聊天和助手编排
components/cmc-gateway/   Rust 网关、读取、写入和 MCP stdio
components/cmc-core/      共享 Rust 模块与子代理后台
desktop/                  Windows 桌面控制台和 DSH 插件
components/local-console/ Web 管理后台及配套服务
installer/                Windows 安装与打包
ios/                      iOS / iPadOS 工程
docs/                     安装、开发和协议文档
```

从源码运行时，先按[开发说明](docs/development.md)准备 Node.js、Rust 和客户端工具链。各进程的分工见[架构](docs/architecture.md)，API 格式见[协议](docs/protocol.md)。
