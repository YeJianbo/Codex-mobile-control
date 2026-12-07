package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test

class NativeActivityPreparationTest {
    private class CountedEvents(private val rows:List<ChatEvent>):AbstractList<ChatEvent>(){
        var reads=0
        override val size get()=rows.size
        override fun get(index:Int):ChatEvent{reads++;return rows[index]}
    }
    private fun item(type:String,title:String,events:List<ChatEvent>)=
        NativeActivityItem("item",title,type,"",emptyList(),listOf("event"),false,events)

    @Test fun outputDependentPatchDetectionWaitsForDetailPreparation(){
        val patch="*** Begin Patch\n*** Update File: source.kt\n@@\n-before\n+after\n*** End Patch"
        val events=CountedEvents(listOf(ChatEvent(type="tool.started",eventId="event",command=patch)))
        val entry=item("tool.started","编辑文件",events)
        events.reads=0
        assertFalse(entry.knownChange)
        assertEquals(0,events.reads)
        val prepared=prepareNativeActivityDetail(entry)
        assertSame(entry,prepared.entry);assertTrue(prepared.isChange);assertEquals(patch,prepared.text)
        assertTrue(events.reads>0)
        val preparedReads=events.reads
        assertEquals(prepared,prepareNativeActivityDetail(entry))
        assertEquals(preparedReads,events.reads)
    }

    @Test fun fileChangeMetadataIdentifiesTheViewerWithoutScanningSourceEvents(){
        for(type in listOf("file.changed","diff.updated")){
            val patch="@@ -1 +1 @@\n-before\n+after"
            val events=CountedEvents(listOf(ChatEvent(type=type,eventId="event",diff=patch)))
            val entry=item(type,"编辑文件",events);events.reads=0
            assertTrue(entry.knownChange);assertEquals(0,events.reads)
            val prepared=prepareNativeActivityDetail(entry)
            assertTrue(prepared.isChange);assertEquals(patch,prepared.text)
        }
    }

    @Test fun ordinaryOutputAndReasoningHeadingKeepTheirPreparedContent(){
        val output=item("tool.completed","编辑文件",listOf(ChatEvent(type="tool.completed",text="更新完成")))
        val prepared=prepareNativeActivityDetail(output)
        assertFalse(prepared.isChange);assertEquals("更新完成",prepared.text)
        val thought=item("reasoning.summary","检查配置",listOf(ChatEvent(type="reasoning.summary",text="**检查配置**")))
        assertEquals("**检查配置**",prepareNativeActivityDetail(thought).text)
        val detailed=item("reasoning.summary","检查配置",listOf(ChatEvent(type="reasoning.summary",text="检查配置\n保留正文")))
        assertEquals("检查配置\n保留正文",prepareNativeActivityDetail(detailed).text)
    }

    @Test fun fragmentedNewlineAndHeadinglessReasoningKeepFullHeadlineAndDetail(){
        val fragmented=nativeActivityItems(listOf(ChatEvent(type="reasoning.summary",title="The",text="The\nfull reasoning sentence stays intact.\n\nMore details."))).single()
        val prepared=prepareNativeActivityDetail(fragmented)
        assertEquals("The\nfull reasoning sentence stays intact.\n\nMore details.",prepared.text)
        assertEquals("The full reasoning sentence stays intact.",nativeActivityRowHeadline(fragmented).title)

        val chinese=nativeActivityItems(listOf(ChatEvent(type="reasoning.summary",text="中文单段无换行思考内容应该完整保留用于摘要和复制。"))).single()
        assertEquals("中文单段无换行思考内容应该完整保留用于摘要和复制。",nativeActivityRowHeadline(chinese).title)
        assertEquals("中文单段无换行思考内容应该完整保留用于摘要和复制。",prepareNativeActivityDetail(chinese).text)
    }

    @Test fun fragmentTitleFallsBackToRealOperationCountInsteadOfBecomingTheGroupSummary(){
        val events=listOf(
            ChatEvent(type="reasoning.summary",threadId="t",turnId="turn",itemId="thinking",eventId="r1",text="",title="precisely.",detailsDeferred=true),
            ChatEvent(type="tool.started",threadId="t",turnId="turn",itemId="edit",eventId="a",title="edit"),
            ChatEvent(type="tool.completed",threadId="t",turnId="turn",itemId="edit",eventId="b",status="error"),
        )
        val summary=nativeActivitySummary(events,false)
        assertEquals("1 项操作",summary)
        assertFalse(nativeReadableActivityTitle("me write it."))
        assertFalse(nativeReadableActivityTitle("precisely."))
        assertTrue(nativeReadableActivityTitle("The ZCode send path is being checked."))
    }

    @Test fun updateFocusReadAndRunCommandKeepReadableTargetHeadlines(){
        val focusEv=ChatEvent(type="tool.completed",threadId="t",turnId="1",itemId="f1",toolName="update_focus",title="update_focus",detail="""{"focus":"排查展开内容消失"}""",status="ok")
        val readEv=ChatEvent(type="tool.completed",threadId="t",turnId="1",itemId="r1",toolName="read_file",title="read_file",detail="""{"Path":"f:/code/NativeScreen.kt","StartLine":2830,"EndLine":2915}""",status="ok")
        val cmdEv=ChatEvent(type="tool.completed",threadId="t",turnId="1",itemId="c1",toolName="run_command",title="运行 · 定位展开详情",detail="""{"CommandLine":"rg -n foo","toolSummary":"定位展开详情"}""",status="ok")
        val items=nativeActivityItems(listOf(focusEv,readEv,cmdEv),running=true)
        assertEquals(listOf("更新进度 · 排查展开内容消失","读取文件 · NativeScreen.kt#L2830-2915","定位展开详情"),items.map{nativeActivityRowHeadline(it).title})
        assertEquals("排查展开内容消失 · 3 项操作",nativeActivitySummary(listOf(focusEv,readEv,cmdEv),true))
    }
}
