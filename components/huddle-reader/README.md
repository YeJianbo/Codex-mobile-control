# huddle-reader

本机只读命令行工具：按字节偏移 seek 读取单个 AGY transcript（JSONL），输出最后一轮答案与 `USER_INPUT` 边界信息。无 daemon、无网络、无写入，不改被读文件。

来源：seek 读行器与 `agy_tail` 的 `USER_INPUT`/`PLANNER_RESPONSE` 逻辑直接复用自 DevriesL/huddle `src/transcript.rs`，commit `7bf57c853a1828b3b6000c91ab1c522cdb414bb0`（https://raw.githubusercontent.com/DevriesL/huddle/7bf57c853a1828b3b6000c91ab1c522cdb414bb0/src/transcript.rs），源码头有逐项说明。未引入该项目的 daemon/herdr/其他 harness 代码。

## 调用方式

```
huddle-reader <transcript-path> <offset>
```

- `<transcript-path>`：单个 AGY transcript 文件路径（须为普通文件，路径含空格用 argv 传递即可）。
- `<offset>`：起始字节偏移（非负整数）。`0` 表示从文件头扫；大于 `0` 时直接 seek 到该处，只扫其后内容，不读之前字节。

成功时 stdout 输出一行 JSON，字段恰为：

```json
{"lastAnswer":"...","userCount":1,"lastUserOffset":12345,"fileSize":67890}
```

| 字段 | 含义 |
|---|---|
| `lastAnswer` | 本次扫描切片内最后一条非空 `PLANNER_RESPONSE` 的 `content` 文本（切片内 `USER_INPUT` 会清空之前的待定答案）；offset=0 且文件内没有 `USER_INPUT` 时恒为 `""` |
| `userCount` | 本次扫描切片内的 `USER_INPUT` 行数（offset=0 时即全文件计数） |
| `lastUserOffset` | 切片内最后一个 `USER_INPUT` 行的**绝对**结束字节偏移（行尾 `\n` 之后）；切片内无 `USER_INPUT` 时为 `-1` |
| `fileSize` | 实际文件大小（字节），可作下一次调用的基准 offset |

语义与 `server/src/services/agyTurnResult.ts` 的 `agyTranscriptBoundary` 一致：`USER_INPUT` 清空待定答案并计数，非空 `PLANNER_RESPONSE` 替换答案，空白/仅 thinking 的行与工具行不成为答案。`content` 提取同 TS 的 `agyTranscriptTextContent`（字符串原样、数组拼接各 item 的 `text`、null/缺失为空、其余取紧凑 JSON）。

接线约定（对齐 TS 的 `agyTailFromTranscriptText`）：offset 非零时信任调用方给出的边界——offset 恰好落在某 `USER_INPUT` 行尾（marker 行尾偏移）时，其后 `PLANNER_RESPONSE` 仍算答案，`userCount=0`、`lastUserOffset=-1`；offset 非零且切片内出现新的 `USER_INPUT` 时，之前的待定答案仍会被清空。offset=0 扫全文件，此时没有 `USER_INPUT` 的文件（如仅 `SYSTEM_MESSAGE` 的 delegate）不产生答案。offset 不在行边界时，首个残行按无效 JSON 跳过。

## 错误处理

失败时 stdout 无输出，stderr 为 `error: <原因>`：

- 参数不足/多余或 offset 非非负整数：退出码 `2`；
- 文件不存在、非普通文件、open/seek/read 失败：退出码 `1`；
- `offset > fileSize`（文件截断或已轮换）：退出码 `1`，信息含 `offset ... exceeds fileSize ...: file truncated or rotated`；
- `offset == fileSize`：成功，`lastAnswer=""`、`userCount=0`、`lastUserOffset=-1`。

## 构建

离线构建（依赖仅 `serde_json`，命中本机 cargo 缓存即可）。在仓库根目录执行（本机已验证可链接的配方：gnu toolchain + 自含库 + rust-lld）：

```powershell
$ErrorActionPreference='Stop'
$rustdir="$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-gnu"
$env:Path="$rustdir\bin;$rustdir\lib\rustlib\x86_64-pc-windows-gnu\bin;C:\Windows\System32;C:\Windows"
$env:RUSTC="$rustdir\bin\rustc.exe"
$env:RUSTFLAGS="-C link-self-contained=yes -C linker=$rustdir\lib\rustlib\x86_64-pc-windows-gnu\bin\rust-lld.exe -C linker-flavor=ld.lld"
cargo build --offline --locked --release --manifest-path components/huddle-reader/Cargo.toml --target-dir .tmp/huddle-gateway-verify
```

产物：`.tmp/huddle-gateway-verify/release/huddle-reader.exe`（仓库 `.tmp` 下，不入库；模块内 `.gitignore` 亦忽略 `/target/`）。

调用示例：

```powershell
& F:\Code\Codex-mobile-control\.tmp\huddle-gateway-verify\release\huddle-reader.exe `
  C:\path\to\transcript_full.jsonl 0
```
