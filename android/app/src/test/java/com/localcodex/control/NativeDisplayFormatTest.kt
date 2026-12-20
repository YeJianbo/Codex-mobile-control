package com.localcodex.control

import org.junit.Assert.assertEquals
import org.junit.Test

class NativeDisplayFormatTest {
    @Test fun subagentTitlesNeverUseTheInternalHandoffAsAName(){
        val internal="你是父会话派发的统一子代理，在本独立子会话中执行本轮任务"
        val thread=ThreadRecord(id="zcode-child",title=internal,subagent=NativeSubagent(harness="zcode",task=internal))
        assertEquals("ZCode 子代理",nativeSubagentPrimaryTitle(thread))
        assertEquals("审查统计",nativeSubagentPrimaryTitle(thread.copy(subagent=thread.subagent!!.copy(preset="审查统计"))))
        assertEquals("",nativeCleanReceiptAgentName(internal))
    }
    @Test fun subagentTitlesNeverUseAProjectPathAsAName(){
        assertEquals("",nativeCleanReceiptAgentName("项目目录：F:\\Code\\project"))
        assertEquals("",nativeCleanReceiptAgentName("F:\\Code\\project"))
        assertEquals("",nativeCleanReceiptAgentName("\\\\server\\share\\project"))
        val thread=ThreadRecord(id="zcode-child",title="项目目录：F:\\Code\\project",subagent=NativeSubagent(harness="zcode",task="项目目录：F:\\Code\\project"))
        assertEquals("ZCode 子代理",nativeSubagentPrimaryTitle(thread))
    }
    @Test fun showsWindowsDriveAndShareWithoutExtendedPrefix() {
        assertEquals("F:\\Code\\v2board", nativeDisplayPath("\\\\?\\F:\\Code\\v2board"))
        assertEquals("\\\\server\\share", nativeDisplayPath("\\\\?\\UNC\\server\\share"))
        assertEquals("F:\\Code\\v2board", nativeDisplayPath("F:\\Code\\v2board"))
    }

    @Test fun keepsTokenCountsReadableAtUsageScale() {
        assertEquals("1200", nativeTokenCount(1_200))
        assertEquals("10.5万", nativeTokenCount(104_757))
        assertEquals("25.8万", nativeTokenCount(258_400))
        assertEquals("123.5万", nativeTokenCount(1_234_567))
        assertEquals("3760万", nativeTokenCount(37_600_000))
        assertEquals("17.2亿", nativeTokenCount(1_716_876_430))
    }
    @Test fun contextAlwaysUsesThousands(){
        assertEquals("0K",nativeContextCount(0))
        assertEquals("0.001K",nativeContextCount(1))
        assertEquals("30.9K",nativeContextCount(30_920))
        assertEquals("380K",nativeContextCount(380_000))
        assertEquals("1000K",nativeContextCount(1_000_000))
    }
    @Test fun commandTitlesHideTheLauncherPathButKeepDescriptiveNames(){
        assertEquals("PowerShell",nativeToolTitle("\"C:\\Users\\user\\.cache\\runtime\\pwsh.exe\" -Command Get-Content file"))
        assertEquals("PowerShell",nativeToolTitle("\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -Command Get-Date"))
        assertEquals("Bash",nativeToolTitle("/usr/bin/bash -lc \"echo hi\""))
        assertEquals("Shell",nativeToolTitle("/bin/sh -c \"ls\""))
        assertEquals("CMD",nativeToolTitle("C:\\Windows\\System32\\cmd.exe /c dir"))
        assertEquals("运行命令",nativeToolTitle("\"C:\\Tools\\custom-runner.exe\" --flag powershell"))
        assertEquals("检查连接",nativeToolTitle("检查连接"))
    }
}
