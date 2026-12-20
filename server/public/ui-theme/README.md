# 交互修复 + 颜色微调（按原设计）

**范围声明：视觉骨架零改动。** 侧栏宽度、导航圆角、卡片圆角、字号、字体、间距、阴影、布局全部保持原样。
只做两件事：修交互、修可读性。

## 改了什么

### 聊天端：5 个交互补丁（纯 JS，无样式）

| 补丁 | 作用 | 实测 |
|---|---|---|
| `01-sidebar-default.js` | 桌面默认展开侧栏（等会话列表就绪后展开，不打断加载） | 展开 260px、100 条会话 |
| `02-message-actions.js` | 助手回复的悬停工具条：复制 / 重新编辑并发送 | 0 → 8 个按钮，悬停显示 |
| `03-focus-and-scroll.js` | 切会话后焦点归位、对话框焦点陷阱、流式粘底 | Tab 逃逸 4 次 → 0 次 |
| `06-recent-first.js` | 最近会话置顶 + 项目列表折叠 | 最近会话 2633px → 48px；项目折叠 6 行 |
| `07-recents-and-search.js` | 会话限长 12 条 + 搜索框直接露出 | 侧栏 6033px → 1317px |

### 两端的颜色微调（共 9 条规则，全是 color）

原始测量 → 调整后：

| 位置 | 原文 | 调整后 |
|---|---|---|
| 后台导航文字 | 3.93:1 | ~5.3:1 |
| 后台分组标题「工作空间」 | 2.47:1 | ~4.7:1 |
| 后台页脚 `v0.12.11` | 2.23:1 | ~4.7:1 |
| 后台面包屑 | 3.50:1 | ~5.3:1 |
| 后台面包屑分隔符 `/` | 1.63:1 | ~4.7:1 |
| 聊天端分组计数（100 / 8 / 331 / 60） | 3.31:1 | ~5.4:1 |

结果：**后台 0 不达标 / 66 节点，聊天端 0 不达标 / 165 节点。**

## 怎么证明没有改布局

对线上文件和 `.bak-theme` 备份做逐字比对：

```
后台 console-management-ui.css   36282 → 37497 字节（+1215）
  原始内容前缀完整保留: True
  新增的 8 个选择器全部只设 color:
    .sidebar-nav a / a:hover / a.current / .nav-caption
    .sidebar-bottom > div > span / .sidebar-bottom
    .workspace header / .workspace header b

后台 relay-management.js         37011 → 37012 字节（+1，行尾差异）
  → 之前加的外观切换按钮已彻底移除

聊天端 console.css              117442 → 117937 字节（+495）
  新增 1 条: .section-count { color: #5b665f; }
```

同一时刻的布局实测（后台，1920×880）：侧栏 **208px**、导航圆角 **9px**、卡片圆角 **0px**、标题 **26px**、数字字体 **Inter** —— 与原版逐项相同。

## 用法

```powershell
cd F:\Code\Codex-mobile-control

node scripts\apply-theme.mjs --deployed            # 安装（仓库 + 运行中的安装）
node scripts\apply-theme.mjs --deployed --revert   # 全部撤销
```

生效路径（本机真正在跑的部署，不在仓库里）：

- 聊天：`~\.codex\tools\local-console\gateway\public\{console.css,console.js}`
- 后台：`~\.codex\tools\local-console\dist\console-management-ui.css`

注入内容带标记，可精确剥离：

```
/* >>> UI-THEME-JS:begin v1 >>> */     聊天端交互补丁
/* >>> UI-TWEAK:chat:begin v1 >>> */   聊天端颜色微调（1 条）
/* >>> UI-TWEAK:admin:begin v1 >>> */  后台颜色微调（8 条）
```

## 已废弃

`chat.css`、`admin.css`、`admin-dark.css`、`js/admin-theme.js` 是上一版重设计，**已退出流水线**
（脚本不再引用），文件留在磁盘上仅作存档。深色模式一并移除。

## 四条踩过的坑

1. **MutationObserver 开了 `subtree` 之后，所有 DOM 写入必须先判等。**
   否则 `textContent = ...` 再次触发回调 → 死循环 → `DOMContentLoaded` 永不触发，整页打不开。
2. **`#openDrawer` 不能在会话列表加载完成前点。**
   就绪信号必须是「`#threads` 里出现会话行」——用「项目行已出现」判断会展开过早，把会话列表顶成空。
3. **原版对 `.sidebar-bottom > div > span` 有更高优先级的规则**，覆盖版本号颜色必须同选择器 + `!important`。
4. **PowerShell 里把 `$css` 拼进双引号字符串会丢变量**，`href="/$css"` 会写成 `href="/"`；
   改 HTML 一律用 `-replace` 或 `'{0}' -f`，改完必须回读验证。
