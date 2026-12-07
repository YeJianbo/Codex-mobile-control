package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

/**
 * Unit verification for full intermediate process presentation across all Harnesses
 * (Codex, DSH, ZCode, AGY, OpenCode, Pi, Claude, Hermes).
 *
 * Scenarios tested against P01-P14 requirements:
 * - P01: Order, reasoning folding, interleaved text
 * - P02: Incremental parameter assembly & tool deduplication
 * - P03: Shell/pwsh command, stdout/stderr output partitioning, non-zero exit code
 * - P04: File read/search/edit operations
 * - P06: Plan & workflow progress
 * - P07: Ask question & approval
 * - P08: Subagent & background tasks
 * - P09: Compaction & unknown field preservation (no hallucinated values)
 * - P10: Failure status & error preservation
 * - P12: Cross-harness event adapter consistency
 */
class NativeIntermediateProcessTest {

    @Test fun reasoningPreviewUsesCompletedLinesFromTheAssembledStream(){
        fun delta(id:String,text:String)=ChatEvent(type="reasoning.summary",threadId="pi:t",turnId="turn",itemId="thinking",eventId=id,text=text)
        val prefix=listOf(delta("1","VM"),delta("2"," 构建检查\n\n正文"))
        assertEquals("思考摘要",nativeActivitySummary(prefix.take(1),true))
        assertEquals("VM 构建检查",nativeActivitySummary(prefix,true))
        assertEquals("VM 构建检查",nativeActivityItems(prefix,true).single().title)
        val incomplete=prefix+delta("3","继续\n\n下一步验")
        assertEquals("正文继续",nativeActivitySummary(incomplete,true))
        val complete=incomplete+delta("4","证\n后续正文")
        assertEquals("下一步验证",nativeActivitySummary(complete,true))
        assertEquals("下一步验证",nativeActivityItems(complete,true).single().title)
        assertEquals("VM 构建检查",nativeActivitySummary(complete,false))
        val expected=complete.joinToString(""){it.text}
        val detail=prepareNativeActivityDetail(nativeActivityItems(complete).single())
        assertEquals(expected,detail.text)
        assertEquals("正在核对",nativeReasoningSummary("正在核对\r\n\r\n新标题尚未完成",true))
        val whitespace=listOf(delta("5","VM"),delta("6"," "),delta("7","验证"),delta("8","\n"),delta("9","\n"),delta("10","正文"))
        assertEquals("VM 验证",nativeActivitySummary(whitespace,true))
        assertEquals("VM 验证",nativeActivitySummary(whitespace.dropLast(1),true))
        assertEquals("VM 验证\n\n正文",prepareNativeActivityDetail(nativeActivityItems(whitespace).single()).text)
    }

    @Test fun reasoningSnapshotsReplaceDeltasWithoutLosingTheFirstLine(){
        val delta=ChatEvent(type="reasoning.summary",threadId="t",turnId="one",itemId="r",eventId="1",text="旧片段")
        val snapshot=delta.copy(eventId="2",text="完整标题\n\n完整正文",textSnapshot=true)
        val tail=delta.copy(eventId="3",text="继续。")
        val events=listOf(delta,snapshot,tail)
        assertEquals("完整标题",nativeActivitySummary(events,true))
        assertEquals("完整标题\n\n完整正文继续。",prepareNativeActivityDetail(nativeActivityItems(events,true).single()).text)
        val single=delta.copy(text="只有一行也应完整显示")
        assertEquals(single.text,prepareNativeActivityDetail(nativeActivityItems(listOf(single)).single()).text)
        val replacement=snapshot.copy(eventId="4",text="最终摘要",textComplete=true,textSnapshot=false)
        assertEquals("最终摘要",nativeActivitySummary(events+replacement))
        assertEquals("最终摘要",prepareNativeActivityDetail(nativeActivityItems(events+replacement).single()).text)
        val next=delta.copy(eventId="5",turnId="two",text="新轮正文")
        assertEquals("新轮正文",nativeActivitySummary(events+next))
    }

    @Test fun separateReasoningBlocksDoNotGlueTogetherWhenAnItemIdIsReused(){
        val first=ChatEvent(type="reasoning.summary",threadId="pi:t",turnId="turn",itemId="reply:thinking",eventId="1",text="第一段思考。")
        val tool=ChatEvent(type="tool.completed",threadId="pi:t",eventId="2",itemId="tool",status="ok")
        val second=first.copy(eventId="3",text="VM")
        val events=listOf(first,tool,second,second.copy(eventId="4",text=" 验证\n\n第二段正文。"))
        assertEquals("VM 验证",nativeActivitySummary(events,true))
        val thoughts=nativeActivityItems(events,true).filter{it.type=="reasoning.summary"}
        assertEquals(listOf("第一段思考。","VM 验证\n\n第二段正文。"),thoughts.map{it.detail})
        assertEquals(2,thoughts.map{it.key}.distinct().size)
    }

    @Test fun fragmentedFirstWordNewlinesDoNotTruncateFinalSummaryAndPreserveFullBody(){
        val cases=listOf(
            "The\nuser wants us to inspect the gateway logs first." to "The user wants us to inspect the gateway logs first.",
            "No\n, that branch is already handled by the server." to "No, that branch is already handled by the server.",
            "Let\n's check the Android timeline merge logic." to "Let's check the Android timeline merge logic.",
            "Now\nverify the reasoning summary hydration." to "Now verify the reasoning summary hydration.",
            "I\nneed to read NativeProcessModels.kt before editing." to "I need to read NativeProcessModels.kt before editing."
        )
        cases.forEachIndexed{index,(raw,expectedSummary)->
            val events=listOf(ChatEvent(type="reasoning.summary",threadId="t",turnId="turn",itemId="r$index",eventId="e$index",text=raw))
            assertEquals(expectedSummary,nativeActivitySummary(events,false))
            val item=nativeActivityItems(events,false).single()
            assertEquals(expectedSummary,item.title)
            assertEquals(raw,item.detail)
        }
        val englishNoHeading="Check the WebSocket replay path and keep the full reasoning sentence intact."
        assertEquals(englishNoHeading,nativeReasoningSummary(englishNoHeading,false))
        val chineseNoNewline="先核对历史快照回填逻辑再检查工具边界与换行处理。"
        assertEquals(chineseNoNewline,nativeReasoningSummary(chineseNoNewline,false))
    }

    @Test fun reasoningStreamingHydrationAndEmptyCompletePreserveFullContent(){
        val stream=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="",eventId="1",title="The",text="The"),
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="",eventId="2",title="The user asked",text=" user asked us to check."),
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="",eventId="3",title="The",text="",textComplete=true,status="completed")
        )
        val streamedItem=nativeActivityItems(stream,false).single()
        assertEquals("The user asked us to check.",streamedItem.title)
        assertEquals("The user asked us to check.",nativeActivitySummary(stream,false))
        assertEquals("The user asked us to check.",streamedItem.detail)

        val live=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="live-1",text="Let"),
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="live-2",text=" us verify the full reasoning block.")
        )
        val deferredSnapshot=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="history:0:1",title="Let",text="",detailsDeferred=true,textComplete=true)
        )
        val reconciled=reconcileNativeHistory(live,deferredSnapshot,hasMore=false)
        assertEquals("Let us verify the full reasoning block.",reconciled.single().text)
        assertFalse(reconciled.single().detailsDeferred)

        val hydrated=hydrateNativeActivities(
            listOf(ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="history:0:1",title="Let",text="",detailsDeferred=true)),
            groups=emptyMap(),
            details=mapOf(("t" to "history:0:1") to ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="detail-1",text="Let us verify the hydrated reasoning detail.\n\nSecond paragraph."))
        )
        val hydratedItem=nativeActivityItems(hydrated,false).single()
        assertEquals("Let us verify the hydrated reasoning detail.",hydratedItem.title)
        assertEquals("Let us verify the hydrated reasoning detail.\n\nSecond paragraph.",hydratedItem.detail)
    }

    @Test fun emptyOrSignatureOnlyReasoningDoesNotLeaveThinkingSummaryPlaceholders(){
        fun thought(id:String,text:String="",title:String="",deferred:Boolean=false)=
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn",itemId="r",eventId=id,title=title,text=text,detailsDeferred=deferred)
        // 空正文与仅签名不留占位卡
        assertTrue(nativeActivityItems(listOf(thought("1"))).isEmpty())
        assertTrue(nativeActivityItems(listOf(thought("1","<signature>sig-abc</signature>"))).isEmpty())
        assertEquals("操作",nativeActivitySummary(listOf(thought("1","<signature>sig-abc</signature>"))))
        // 正常正文与流式片段仍然保留
        assertEquals("VM 构建检查",nativeActivityItems(listOf(thought("1","VM"),thought("2"," 构建检查")),false).single().title)
        // 待回填详情、事件自带标题、运行中的流式末条保留卡片
        assertEquals("思考摘要",nativeActivityItems(listOf(thought("1",deferred=true)),false).single().title)
        assertEquals("先看代码",nativeActivityItems(listOf(thought("1",title="先看代码")),false).single().title)
        assertEquals("思考摘要",nativeActivityItems(listOf(thought("1")),true).single().title)
        // 混合块：空思考不计入标题，工具照常计数
        val tool=ChatEvent(type="tool.completed",threadId="t",turnId="turn",eventId="t1",itemId="tool",title="Read",status="completed")
        assertEquals("1 项操作",nativeActivitySummary(listOf(thought("1"),tool)))
    }

    @Test fun signatureStrippingAndToolBoundariesWorkAcrossTimeline(){
        val events=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="1",text="<signature>sig-abc</signature>The\nfirst block."),
            ChatEvent(type="tool.completed",threadId="t",turnId="turn1",itemId="tool1",eventId="2",title="Read",status="completed"),
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn1",itemId="r1",eventId="3",text="<signature>sig-xyz</signature>Now\nsecond block after tool.")
        )
        val blocks=nativeTimeline(events,"t",warnings=false,running=false)
        val processBlock=blocks.single{it.event.type=="process.completed"}.children.single{it.activities.isNotEmpty()}
        val thoughts=nativeActivityItems(processBlock.activities,false).filter{it.type=="reasoning.summary"}
        assertEquals(2,thoughts.size)
        assertEquals(listOf("The first block.","Now second block after tool."),thoughts.map{it.title})
        assertEquals(listOf("The\nfirst block.","Now\nsecond block after tool."),thoughts.map{it.detail})
        assertTrue(thoughts.none{it.detail.contains("sig-abc")||it.detail.contains("sig-xyz")})
    }

    @Test
    fun testCommandAndOutputPartitioningDoesNotDropOutput() {
        // Bug fix verification: command previously shadowed output in nativeActivityBody.
        val events = listOf(
            ChatEvent(type = "tool.started", eventId = "e1", itemId = "call-1", title = "bash", command = "ls -la", cwd = "/repo"),
            ChatEvent(type = "tool.output", eventId = "e2", itemId = "call-1", text = "file1.kt\nfile2.kt"),
            ChatEvent(type = "tool.completed", eventId = "e3", itemId = "call-1", status = "ok", text = "file1.kt\nfile2.kt", toolDetails = "{\"exitCode\": 0, \"durationMs\": 250}")
        )
        val items = nativeActivityItems(events)
        assertEquals(1, items.size)
        val item = items.single()

        assertEquals("call-1", item.key)
        assertEquals("ok", item.status)
        assertEquals(NativeToolVariant.BASH, item.variant)
        assertEquals("ls -la", item.command)
        assertEquals("/repo", item.cwd)
        assertEquals("file1.kt\nfile2.kt", item.output)
        assertEquals(0, item.exitCode)

        // Detail must contain both command and output in distinct sections!
        val detail = item.detail
        assertTrue("Detail must contain command", detail.contains("$ ls -la"))
        assertTrue("Detail must contain working directory", detail.contains("[工作目录] /repo"))
        assertTrue("Detail must contain output section", detail.contains("[输出]"))
        assertTrue("Detail must contain output body", detail.contains("file1.kt\nfile2.kt"))
        assertTrue("Detail must contain exit code", detail.contains("退出码 0"))

        val prepared = prepareNativeActivityDetail(item)
        assertEquals(item.command, prepared.input)
        assertEquals(item.output, prepared.output)
        assertEquals(0, prepared.exitCode)
    }

    @Test
    fun testNonZeroExitCodeAndErrorOutputPartitioning() {
        // P03 & P10: Non-zero exit code, error visible, no hallucinated success
        val events = listOf(
            ChatEvent(type = "tool.started", eventId = "e1", itemId = "cmd-err", title = "pwsh", command = "gradlew build", cwd = "F:/project"),
            ChatEvent(type = "tool.output", eventId = "e2", itemId = "cmd-err", text = "Compilation failed"),
            ChatEvent(type = "tool.completed", eventId = "e3", itemId = "cmd-err", status = "error", detail = "Process exited with code 1", toolDetails = "{\"exitCode\": 1, \"durationMs\": 1200}")
        )
        val items = nativeActivityItems(events)
        assertEquals(1, items.size)
        val item = items.single()

        assertEquals("error", item.status)
        assertEquals(1, item.exitCode)
        val detail = item.detail
        assertTrue("Must include command", detail.contains("$ gradlew build"))
        assertTrue("Must include exit code 1", detail.contains("退出码 1"))
        assertTrue("Must include error section", detail.contains("[错误]"))
        assertTrue("Must include error message", detail.contains("Process exited with code 1"))
        assertTrue("Must include output section", detail.contains("[输出]"))
        assertTrue("Must include output text", detail.contains("Compilation failed"))
    }

    @Test
    fun testFileReadAndSearchPresentation() {
        // P04: Read, search, file path summary
        val readEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "r1", itemId = "read-1", title = "read_file", command = "src/index.ts"),
            ChatEvent(type = "tool.completed", eventId = "r2", itemId = "read-1", status = "ok", text = "export const VERSION = '1.0.0';", toolDetails = "{\"filePath\": \"src/index.ts\"}")
        )
        val readItems = nativeActivityItems(readEvents)
        val readItem = readItems.single()
        assertEquals(NativeToolVariant.READ, readItem.variant)
        assertTrue(readItem.title.contains("读取文件"))
        assertTrue("Title should include summary path", readItem.title.contains("src/index.ts"))
        assertTrue("Detail should partition file and content", readItem.detail.contains("[读取文件] src/index.ts"))
        assertTrue("Detail should contain content", readItem.detail.contains("export const VERSION"))

        val searchEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "s1", itemId = "search-1", title = "grep", command = "findUser"),
            ChatEvent(type = "tool.completed", eventId = "s2", itemId = "search-1", status = "ok", text = "src/user.ts:10: export function findUser()")
        )
        val searchItems = nativeActivityItems(searchEvents)
        val searchItem = searchItems.single()
        assertEquals(NativeToolVariant.SEARCH, searchItem.variant)
        assertTrue(searchItem.title.contains("代码搜索") || searchItem.title.contains("搜索文件"))
        assertTrue("Detail should partition search and matches", searchItem.detail.contains("[搜索目标] findUser"))
    }

    @Test
    fun testSubagentPresentationAndCallDeduplication() {
        // P08: Subagent call presentation
        val subagentEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "a1", itemId = "sub-1", title = "subagent", subagent = true, command = "Investigate performance bottleneck"),
            ChatEvent(type = "tool.output", eventId = "a2", itemId = "sub-1", subagent = true, text = "Scanning trace files..."),
            ChatEvent(type = "tool.completed", eventId = "a3", itemId = "sub-1", subagent = true, status = "ok", text = "Found memory leak in cache", toolDetails = "{\"role\": \"Memory Auditor\"}")
        )
        val items = nativeActivityItems(subagentEvents)
        assertEquals(1, items.size)
        val item = items.single()
        assertEquals(NativeToolVariant.AGENT, item.variant)
        assertTrue(item.title.contains("子代理"))
        assertTrue(item.detail.contains("[子代理任务] Investigate performance bottleneck"))
        assertTrue(item.detail.contains("Scanning trace files..."))
        assertTrue(item.detail.contains("Found memory leak in cache"))
    }

    @Test
    fun testWorkflowAndPlanDeduplication() {
        // P06: Workflow progress and Plan
        val wfEvents = listOf(
            ChatEvent(type = "workflow.progress", eventId = "w1", itemId = "wf-run", title = "构建流程", text = "编译中 (50%)", status = "running"),
            ChatEvent(type = "workflow.progress", eventId = "w2", itemId = "wf-run", title = "构建流程", text = "测试中 (80%)", status = "running"),
            ChatEvent(type = "workflow.progress", eventId = "w3", itemId = "wf-run", title = "构建流程", text = "构建完成 (100%)", status = "ok")
        )
        val items = nativeActivityItems(wfEvents)
        assertEquals(1, items.size)
        val item = items.single()
        assertEquals("ok", item.status)
        assertEquals("构建流程", item.title)
        assertEquals("构建完成 (100%)", item.detail)
    }

    @Test
    fun testReasoningSignatureStripping() {
        // DSH port: reasoningText strips <signature>...</signature>
        val raw = "<signature>sha256:abcd1234</signature>\n这是思考正文的第一行。\n这是第二行。"
        val clean = nativeReasoningText(raw)
        assertEquals("这是思考正文的第一行。\n这是第二行。", clean)

        val partial = "<signature>streaming incomplete..."
        assertEquals("", nativeReasoningText(partial))

        val normal = "无需签名的纯文本思考"
        assertEquals("无需签名的纯文本思考", nativeReasoningText(normal))
    }

    @Test
    fun testCrossHarnessAdaptersConsistency() {
        // P12: All harnesses produce consistent presentation
        // 1. Codex format
        val codex = listOf(
            ChatEvent(type = "tool.started", eventId = "cx-1", itemId = "call-cx", title = "exec", command = "pwd"),
            ChatEvent(type = "tool.completed", eventId = "cx-2", itemId = "call-cx", status = "ok", text = "/home/user")
        )
        val codexItem = nativeActivityItems(codex).single()
        assertEquals("运行命令", codexItem.title)
        assertEquals("pwd", codexItem.command)
        assertTrue(codexItem.detail.contains("$ pwd"))

        // 2. DSH format
        val dsh = listOf(
            ChatEvent(type = "tool.started", eventId = "dsh-1", itemId = "call-dsh", title = "pwsh", command = "Get-ChildItem"),
            ChatEvent(type = "tool.completed", eventId = "dsh-2", itemId = "call-dsh", status = "ok", text = "Mode LastWriteTime Name")
        )
        val dshItem = nativeActivityItems(dsh).single()
        assertEquals("PowerShell", dshItem.title)
        assertEquals("Get-ChildItem", dshItem.command)
        assertTrue(dshItem.detail.contains("$ Get-ChildItem"))

        // 3. ZCode format
        val zcode = listOf(
            ChatEvent(type = "tool.started", eventId = "zc-1", itemId = "call-zc", title = "execute", command = "cat config.json"),
            ChatEvent(type = "tool.completed", eventId = "zc-2", itemId = "call-zc", status = "ok", text = "{ \"key\": 1 }")
        )
        val zcodeItem = nativeActivityItems(zcode).single()
        assertEquals("运行命令", zcodeItem.title)
        assertEquals("cat config.json", zcodeItem.command)
        assertTrue(zcodeItem.detail.contains("$ cat config.json"))

        // 4. AGY / Gemini format
        val agy = listOf(
            ChatEvent(type = "tool.started", eventId = "agy-1", itemId = "call-agy", title = "run_command", command = "git diff"),
            ChatEvent(type = "tool.completed", eventId = "agy-2", itemId = "call-agy", status = "ok", text = "diff --git a/file b/file")
        )
        val agyItem = nativeActivityItems(agy).single()
        assertEquals("运行命令", agyItem.title)
        assertEquals("git diff", agyItem.command)
        assertTrue(agyItem.detail.contains("$ git diff"))

        // 5. OpenCode format
        val opencode = listOf(
            ChatEvent(type = "tool.started", eventId = "oc-1", itemId = "call-oc", title = "edit_file", command = "main.py"),
            ChatEvent(type = "tool.completed", eventId = "oc-2", itemId = "call-oc", status = "ok", text = "Updated main.py")
        )
        val ocItem = nativeActivityItems(opencode).single()
        assertTrue("OpenCode title should contain 编辑文件", ocItem.title.contains("编辑文件"))
    }

    @Test
    fun testShellTitleExtractionNonFalsePositiveAndMergeStability() {
        val quotedWinPs = "\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -Command \"git status\""
        val escapedWinPs = "{\"cmd\":\"\\\"C:\\\\\\\\Windows\\\\\\\\System32\\\\\\\\WindowsPowerShell\\\\\\\\v1.0\\\\\\\\powershell.exe\\\" -Command Get-Date\"}"
        val shellMeta = "{\"shell\":\"pwsh\",\"cmd\":\"python app.py\"}"
        val bashEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "b1", itemId = "b-1", toolName = "exec_command", title = "\"C:\\Program Files\\Git\\bin\\BASH.EXE\" -lc \"git status\"", command = "\"C:\\Program Files\\Git\\bin\\BASH.EXE\" -lc \"git status\"")
        )
        val shEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "s1", itemId = "s-1", title = "/bin/sh -c \"ls -la\"", command = "/bin/sh -c \"ls -la\"")
        )
        val cmdEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "c1", itemId = "c-1", title = "C:\\Windows\\System32\\cmd.exe /c dir", command = "C:\\Windows\\System32\\cmd.exe /c dir")
        )
        val pythonEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "py1", itemId = "py-1", toolName = "exec_command", title = "exec_command", command = "python -c \"import subprocess; subprocess.run(['powershell'])\"")
        )
        val gitEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "g1", itemId = "g-1", toolName = "exec_command", title = "C:\\Users\\me\\bin\\git.exe commit -m \"fix bash and powershell\"", command = "C:\\Users\\me\\bin\\git.exe commit -m \"fix bash and powershell\"")
        )
        // Missing fields in output/completed must NOT regress resolved shell title back to 运行命令
        val mergeStableEvents = listOf(
            ChatEvent(type = "tool.started", eventId = "m1", itemId = "m-1", toolName = "exec_command", title = quotedWinPs, command = quotedWinPs),
            ChatEvent(type = "tool.output", eventId = "m2", itemId = "m-1", title = "输出", text = "On branch main"),
            ChatEvent(type = "tool.completed", eventId = "m3", itemId = "m-1", title = "执行完成", status = "ok", toolDetails = "{\"exitCode\":0}")
        )
        val escapedItem = nativeActivityItems(listOf(
            ChatEvent(type = "tool.started", eventId = "e1", itemId = "e-1", toolName = "exec_command", title = "运行命令", detail = escapedWinPs)
        )).single()
        val metaItem = nativeActivityItems(listOf(
            ChatEvent(type = "tool.started", eventId = "sm1", itemId = "sm-1", toolName = "exec_command", title = "exec_command", detail = shellMeta)
        )).single()

        assertEquals("PowerShell", escapedItem.title)
        assertEquals("PowerShell", metaItem.title)
        assertEquals("Bash", nativeActivityItems(bashEvents).single().title)
        assertEquals("Shell", nativeActivityItems(shEvents).single().title)
        assertEquals("CMD", nativeActivityItems(cmdEvents).single().title)
        assertEquals("运行命令", nativeActivityItems(pythonEvents).single().title)
        assertEquals("运行命令", nativeActivityItems(gitEvents).single().title)

        val mergedItem = nativeActivityItems(mergeStableEvents).single()
        assertEquals("PowerShell", mergedItem.title)
        assertEquals(NativeToolVariant.BASH, mergedItem.variant)
        assertEquals(quotedWinPs, mergedItem.command)
        assertTrue("Full command must remain in detail", mergedItem.detail.contains(quotedWinPs))
        assertTrue("Output must remain in detail", mergedItem.detail.contains("On branch main"))

        // Output/completed JSON containing shell:powershell must NOT misclassify python/git commands,
        // and 1MB output / trailing keys past the 8K sniff prefix must not trigger misclassification.
        val oneMb = "x".repeat(1024 * 1024)
        val pythonWithPsOutput = listOf(
            ChatEvent(type = "tool.started", eventId = "po-1", itemId = "po-1", toolName = "exec_command", title = "python app.py", command = "python app.py"),
            ChatEvent(type = "tool.output", eventId = "po-2", itemId = "po-1", title = "输出", text = "{\"shell\":\"powershell\",\"out\":\"$oneMb\"}", detail = "{\"shell\":\"powershell\",\"out\":\"$oneMb\"}"),
            ChatEvent(type = "tool.completed", eventId = "po-3", itemId = "po-1", title = "执行完成", status = "ok", detail = "{\"shell\":\"powershell\",\"command\":\"powershell.exe -c ls\"}", toolDetails = "{\"shell\":\"powershell\"}")
        )
        val pyOutItem = nativeActivityItems(pythonWithPsOutput).single()
        assertEquals("运行命令", pyOutItem.title)
        assertEquals("运行命令", pyOutItem.parsed.semanticTitle)

        val gitWithPsOutput = listOf(
            ChatEvent(type = "tool.started", eventId = "go-1", itemId = "go-1", toolName = "exec_command", title = "git status", command = "git status"),
            ChatEvent(type = "tool.completed", eventId = "go-2", itemId = "go-1", title = "执行完成", status = "ok", detail = "{\"shell\":\"powershell\",\"stdout\":\"$oneMb\"}")
        )
        assertEquals("运行命令", nativeActivityItems(gitWithPsOutput).single().title)

        val largeStartedTrailingShell = listOf(
            ChatEvent(type = "tool.started", eventId = "ls-1", itemId = "ls-1", toolName = "exec_command", title = "exec_command", detail = "{\"out\":\"$oneMb\",\"shell\":\"powershell\"}")
        )
        assertEquals("运行命令", nativeActivityItems(largeStartedTrailingShell).single().title)
    }

    @Test
    fun testUnknownFieldsNotHallucinated() {
        // Unknown exitCode / duration / tokens must stay null, never defaulted to 0
        val event = ChatEvent(type = "tool.completed", eventId = "u1", itemId = "u-call", title = "custom_tool", text = "done")
        val item = nativeActivityItems(listOf(event)).single()
        assertNull("Exit code must be null when not provided", item.exitCode)
        assertNull("Duration must be null when not provided", item.durationSeconds)
        assertFalse("Must not print exit code 0 when unknown", item.detail.contains("退出码 0"))
    }

    @Test
    fun testSameCallFileChangedDeduplicationAndApprovalHandling() {
        val events = listOf(
            ChatEvent(type = "tool.started", threadId = "t1", turnId = "turn1", itemId = "fc-1", eventId = "e1", title = "write_to_file", command = "{\"TargetFile\":\"a.kt\"}"),
            ChatEvent(type = "file.changed", threadId = "t1", turnId = "turn1", itemId = "fc-1", eventId = "e2", files = listOf("a.kt"), diff = "--- a/a.kt\n+++ b/a.kt"),
            ChatEvent(type = "tool.completed", threadId = "t1", turnId = "turn1", itemId = "fc-1", eventId = "e3", status = "ok"),
        )
        val items = nativeActivityItems(events)
        assertEquals(1, items.size)
        assertEquals(listOf("a.kt"), items.single().files)
        val detail = prepareNativeActivityDetail(items.single())
        assertTrue(detail.text.contains("--- a/a.kt") || items.single().parsed.output.contains("--- a/a.kt"))

        // Answered question and resolved/auto-approved approvals never hang as pending
        val reply = ChatEvent(type = "user.message", threadId = "t1", questionReplyId = "q1", text = "选第一个", eventId = "q-rep")
        assertEquals("desktop-question:q1", nativeAnsweredApproval(reply))
        val execApproval = ChatEvent(type = "approval.requested", threadId = "t1", approvalId = "ap-1", eventId = "ap-req", detail = "run npm test")
        val resolved = nativeApprovalTimelineEvents(
            listOf(execApproval),
            pendingIds = emptySet(),
            handledIds = setOf("ap-1"),
            results = mapOf(nativeApprovalKey("t1", "ap-1") to "accepted"),
            autoApprove = false,
        )
        assertEquals("tool.completed", resolved.single().type)
        assertEquals("ok", resolved.single().status)
        val autoHandled = nativeApprovalTimelineEvents(
            listOf(execApproval),
            pendingIds = emptySet(),
            handledIds = setOf("ap-1"),
            results = mapOf(nativeApprovalKey("t1", "ap-1") to "accepted"),
            autoApprove = true,
        )
        assertTrue(autoHandled.isEmpty())

        // Plan updates fold onto one plan activity row retaining newest status
        val plans = listOf(
            ChatEvent(type = "plan.updated", threadId = "t1", eventId = "p1", text = "1. 检查", status = "running"),
            ChatEvent(type = "plan.updated", threadId = "t1", eventId = "p2", text = "1. 检查\n2. 修复", status = "ok"),
        )
        val planItems = nativeActivityItems(plans)
        assertEquals(1, planItems.size)
        assertTrue(prepareNativeActivityDetail(planItems.single()).text.contains("2. 修复"))
    }

    @Test
    fun testPiEditsWithLiteralBackslashAndLineCounts() {
        val rawInput = """{"path":"src/App.kt","edits":[{"oldText":"val path = \"C:\\temp\"","newText":"val path = \"C:\\temp\\new\"\nval note = \"line1\\nline2\""}]}"""
        val events = listOf(
            ChatEvent(
                type = "tool.started",
                threadId = "t1",
                turnId = "turn1",
                itemId = "pi-edit-1",
                eventId = "pe1",
                toolName = "edit",
                title = "编辑文件",
                command = rawInput,
                detail = rawInput,
                files = listOf("src/App.kt"),
            ),
            ChatEvent(
                type = "tool.completed",
                threadId = "t1",
                turnId = "turn1",
                itemId = "pi-edit-1",
                eventId = "pe2",
                toolName = "edit",
                status = "ok",
            ),
        )
        val item = nativeActivityItems(events).single()
        val headline = nativeActivityRowHeadline(item)
        assertTrue(headline.title.contains("App.kt"))
        assertNull(headline.added)
        assertNull(headline.removed)

        val edits = nativeExtractEditDetails(item)
        assertEquals(1, edits.size)
        val file = edits.single()
        assertEquals("src/App.kt", file.path)
        assertEquals(2, file.added)
        assertEquals(1, file.removed)
        val block = file.blocks.single()
        assertEquals(listOf("val path = \"C:\\temp\""), block.removedLines)
        assertEquals(
            listOf("val path = \"C:\\temp\\new\"", "val note = \"line1\\nline2\""),
            block.addedLines,
        )
    }

    @Test
    fun testMultiFileApplyPatchHeadlineAndDetails() {
        val patch = """
            *** Begin Patch
            *** Update File: src/A.kt
            @@ -1,2 +1,2 @@
            -val a = 1
            +val a = 2
             val keep = 0
            *** Add File: src/B.kt
            +val b = 10
            +val c = 20
            *** End Patch
        """.trimIndent()
        val events = listOf(
            ChatEvent(
                type = "file.changed",
                threadId = "t1",
                turnId = "turn1",
                itemId = "fc-multi",
                eventId = "fm1",
                title = "应用补丁",
                files = listOf("src/A.kt", "src/B.kt"),
                fileChanges = listOf(
                    NativeFileChange("src/A.kt", added = 1, removed = 1),
                    NativeFileChange("src/B.kt", added = 2, removed = 0),
                ),
                diff = patch,
            ),
        )
        val item = nativeActivityItems(events).single()
        val headline = nativeActivityRowHeadline(item)
        assertTrue(headline.title.contains("2 个文件"))
        assertTrue(headline.title.contains("A.kt"))
        assertTrue(headline.title.contains("B.kt"))
        assertEquals(3, headline.added)
        assertEquals(1, headline.removed)

        val details = nativeExtractEditDetails(item)
        assertEquals(2, details.size)
        assertEquals(NativeEditOpKind.UPDATE, details[0].kind)
        assertEquals(1, details[0].added)
        assertEquals(1, details[0].removed)
        assertEquals(NativeEditOpKind.ADD, details[1].kind)
        assertEquals(2, details[1].added)
        assertEquals(0, details[1].removed)
    }

    @Test
    fun testUnknownEditStatsNotHallucinatedAndHeadlineBounded() {
        val largePadding = "x".repeat(120_000)
        val largeArgs = "{\"blob\":\"$largePadding\",\"path\":\"late/ShouldNotScan.kt\"}"
        val events = listOf(
            ChatEvent(
                type = "tool.started",
                threadId = "t1",
                turnId = "turn1",
                itemId = "edit-large",
                eventId = "el1",
                toolName = "edit_file",
                title = "编辑文件",
                command = largeArgs,
                detail = largeArgs,
                files = listOf("src/Main.kt"),
            ),
        )
        val item = nativeActivityItems(events).single()
        val headline = nativeActivityRowHeadline(item)
        assertEquals("编辑 · Main.kt", headline.title)
        assertNull("Unknown edit line additions must stay null", headline.added)
        assertNull("Unknown edit line removals must stay null", headline.removed)
        val withoutMetadata = nativeActivityItems(events.map { it.copy(files = emptyList()) }).single()
        assertFalse("Folded headline must not parse a path beyond the bounded prefix", nativeActivityRowHeadline(withoutMetadata).title.contains("ShouldNotScan.kt"))
    }

    @Test
    fun testSubagentMcpTextUnwrapAndUuidHidden() {
        val innerJson = """{"status":"completed","model":"gpt-5.4","effort":"high","threadId":"11111111-2222-3333-4444-555555555555","parentThreadId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","taskId":"task-99","result":"已完成代码审查"}"""
        val mcpOutput = org.json.JSONObject().put(
            "content",
            org.json.JSONArray().put(
                org.json.JSONObject().put("type", "text").put("text", innerJson)
            ),
        ).toString()
        val inputJson = """{"role":"代码审查","description":"检查 Android 改动","model":"gpt-5.4","effort":"high"}"""
        val events = listOf(
            ChatEvent(
                type = "subagent.completed",
                threadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                turnId = "turn1",
                itemId = "sub-1",
                eventId = "s1",
                title = "子代理",
                command = inputJson,
                detail = mcpOutput,
                status = "ok",
            ),
        )
        val item = nativeActivityItems(events).single()
        val prepared = prepareNativeActivityDetail(item)
        val sub = nativeParseSubagentDetail(prepared)
        assertEquals("代码审查", sub.role)
        assertEquals("检查 Android 改动", sub.taskSummary)
        assertEquals("gpt-5.4", sub.model)
        assertEquals("高", sub.effort)
        assertEquals("已完成", sub.statusLabel)
        assertEquals("11111111-2222-3333-4444-555555555555", sub.childThreadId)
        assertEquals("已完成代码审查", sub.result)
        assertFalse(sub.taskSummary.contains("task-99"))
        assertFalse(sub.result.contains("11111111-2222"))
        assertFalse(sub.result.contains("parentThreadId"))
    }

    @Test
    fun testUnrecognizedToolJsonFallsBackToRawOnly() {
        val unknownArgs = """{"custom_policy":{"mode":"strict"},"opaque_flag":42}"""
        val events = listOf(
            ChatEvent(
                type = "tool.completed",
                threadId = "t1",
                turnId = "turn1",
                itemId = "unk-1",
                eventId = "u1",
                toolName = "mystery_tool",
                title = "mystery_tool",
                command = unknownArgs,
                detail = """{"mystery_result":[1,2,3]}""",
                status = "ok",
            ),
        )
        val item = nativeActivityItems(events).single()
        val prepared = prepareNativeActivityDetail(item)
        val presented = nativePresentToolDetail(prepared)
        assertTrue(presented.hasUnrecognizedStructure)
        assertTrue(presented.rawInput.contains("custom_policy"))
    }

    @Test
    fun testIsolatedReasoningFragmentDoesNotBecomeProcessTitle() {
        val thought = ChatEvent(
            type = "reasoning.summary", threadId = "t", turnId = "turn",
            itemId = "r", eventId = "1", text = "The"
        )
        // A reasoning part can end mid-word before the model switches parts.
        // Never surface that fragment as the process title.
        assertEquals("思考摘要", nativeActivitySummary(listOf(thought), false))
        val tool = ChatEvent(
            type = "tool.completed", threadId = "t", turnId = "turn",
            eventId = "2", itemId = "tool", title = "Read", status = "completed"
        )
        assertEquals("1 项操作", nativeActivitySummary(listOf(thought, tool), false))
        // A real phrase is still preferred over the generic count.
        val phrase = thought.copy(text = "The user wants to inspect the gateway logs first.")
        assertEquals(
            "The user wants to inspect the gateway logs first.",
            nativeActivitySummary(listOf(phrase, tool), false)
        )
    }
}
