package com.localcodex.control

data class Project(
    val id: String,
    val name: String,
    val path: String,
    val trusted: Boolean,
)

data class ProjectRoot(
    val path: String,
    val name: String = "",
    val exists: Boolean = false,
)

data class ControlSettings(
    val model: String = "",
    val modelProvider: String = "",
    val providerBaseUrl: String = "",
    val approvalPolicy: String = "",
    val sandboxMode: String = "",
    val reasoningEffort: String = "",
    val networkAccess: Boolean = false,
    val disableResponseStorage: Boolean = false,
)

data class ApprovalPolicySummary(
    val approvalPolicy: String = "",
    val approvalLabel: String = "",
    val approvalRisk: String = "unknown",
    val sandboxMode: String = "",
    val sandboxLabel: String = "",
    val networkAccess: Boolean = false,
    val summary: String = "",
    val recommendation: String = "",
)

data class RawCodexConfig(
    val path: String = "",
    val content: String = "",
)

data class GatewayHttpsConfig(
    val enabled: Boolean = false,
    val certPath: String = "",
    val keyPath: String = "",
    val certExists: Boolean = false,
    val keyExists: Boolean = false,
    val restartRequired: Boolean = false,
)

data class GatewayHealth(
    val ok: Boolean = false,
    val version: String = "",
    val protocolVersion: Int = 0,
    val minAndroidProtocolVersion: Int = 0,
    val capabilities: List<String> = emptyList(),
)

data class ChatEvent(
    val type: String,
    val threadId: String = "",
    val projectPath: String = "",
    val stream: String = "",
    val text: String = "",
    val title: String = "",
    val status: String = "",
    val detail: String = "",
    val itemId: String = "",
    val commandId: String = "",
    val cwd: String = "",
    val command: String = "",
    val createdAt: String = "",
    val updatedAt: String = "",
    val readThrough:Long=0,
    val approvalId: String = "",
    val approvalType: String = "",
    val diff: String = "",
    val files: List<String> = emptyList(),
    val eventId: String = "",
    val displayKey: String = "",
    val requestId: String = "",
    val replayed: Boolean = false,
    val subagent: Boolean = false,
    val subagentReceipt:NativeSubagentReceipt?=null,
    val timeUsedSeconds:Long?=null,
    val detailsDeferred: Boolean = false,
    val activityGroupId: String = "",
    val activitySummary: String = "",
    val activityPlan: String = "",
    // 压缩组自报的操作数。-1 表示未上报；0 是服务器明确的「纯思考组」，
    // 不能被当成缺省值再补成 1 项操作。
    val activityCount: Int = -1,
    val fileChanges:List<NativeFileChange> = emptyList(),
    val images: List<NativeImage> = emptyList(),
    val uploads: List<NativeUploadedFile> = emptyList(),
    val attachments: List<NativeAttachment> = emptyList(),
    val questionReplies: List<NativeQuestionReply> = emptyList(),
    val questionReplyId:String = "",
    val messageSource:NativeMessageSource?=null,
    val willRetry:Boolean=false,
    val textComplete: Boolean = false,
    val textSnapshot: Boolean = false,
    val decision: String = "",
    val turnId: String = "",
    val steer: Boolean = false,
    val canSendNow: Boolean = false,
    // Pi reports its native queue and the level it is actually running with;
    // both are structured values, not prose either client should re-parse.
    val steering: List<NativeQueueRow> = emptyList(),
    val followUp: List<NativeQueueRow> = emptyList(),
    val thinkingLevel: String = "",
    // Pi extension UI state: setStatus/setWidget are keyed latest-wins surfaces
    // by the composer (a null extText means "clear this key"), set_editor_text
    // is a one-shot composer write that only applies to a live event.
    val extKey: String = "",
    val extText: String? = null,
    val extLines: List<String> = emptyList(),
    val extPlacement: String = "aboveComposer",
    // A finished tool can carry structured details and images apart from its
    // text, so a row can show an image without shipping base64 everywhere.
    val toolDetails: String = "",
    val toolImages: List<NativeImage> = emptyList(),
    val serviceTier:String?=null,
    val hasServiceTier:Boolean=false,
    // A ZCode model switch is a separator between turns, not reply content.
    val fromModel:String="",
    val toModel:String="",
    // Full catalog ids so the phone chip can follow a desktop-side switch.
    val fromModelRef:String="",
    val toModelRef:String="",
    val fromEffort:String="",
    val toEffort:String="",
    val toolName:String="",
    val toolKind:String="",
    val exitCode:Int?=null,
    val durationMs:Long?=null,
    val phase:String="",
    val huddleMessage:NativeHuddleConversationMessage?=null,
)
data class NativeMessageSource(val kind:String,val name:String,val threadId:String="",val avatar:String="",val automationId:String="",val resumed:Boolean=false)

data class NativeRoundTokens(val roundId:String,val name:String,val input:Long,val cached:Long)
data class NativeSubagentReceipt(
    val taskId:String="",
    val childId:String="",
    val roundId:String="",
    val roundOrdinal:Int?=null,
    val tokens:List<NativeRoundTokens> = emptyList(),
    val state:String="",
    val version:String="",
)

data class NativeQuestionReply(val question:String,val answer:String)

data class NativeAttachment(val name:String,val path:String,val url:String="")
data class NativeImage(val id: String, val name: String)
/** One entry of Pi's native queue: the text plus its own message id when known. */
data class NativeQueueRow(val text: String, val id: String = "")
/** Latest extension status/widget state for one thread; editorText is applied once, never restored. */
data class NativeExtWidget(val lines: List<String>, val placement: String = "aboveComposer")
data class NativeExtUi(val statuses: Map<String, String> = emptyMap(), val widgets: Map<String, NativeExtWidget> = emptyMap())
/** One branchable message of a Pi native session tree. */
data class NativeBranchEntry(val id: String, val role: String, val text: String, val timestamp: String = "")
data class NativeUploadedFile(val id:String,val name:String,val mime:String,val size:Long)
data class NativeModel(val id: String, val name: String, val efforts: List<String>, val defaultEffort: String,val available:Boolean=true,val unavailableReason:String="",val providerId:String="",val providerName:String="",val shortName:String="",val harness:String=nativeAgent(id),val dispatchAvailable:Boolean=true,val dispatchReason:String="",val contextWindow:Long?=null)
data class NativeBackend(val agent:String,val available:Boolean,val reason:String="",val installed:Boolean=false,val supportsImages:Boolean?=null,val supportsPlanMode:Boolean?=null,val supportsGoal:Boolean=false,val supportsCompact:Boolean=false,val canStart:Boolean=false)
/** One live Huddle member from GET /api/console-management/huddle/state; every text field is server-provided and blank when absent. */
data class NativeHuddleActivity(val label:String="",val status:String="",val kind:String="",val updatedAt:String="")
data class NativeHuddleMember(
    val agentId:String="",
    val sessionId:String="",
    val taskId:String="",
    val name:String="",
    val charter:String="",
    val doing:String="",
    val doingSource:String="",
    val status:String="",
    val terminalState:String="",
    val activityLabel:String="",
    val currentTask:String="",
    val files:List<String> = emptyList(),
    val initiatorLabel:String="",
    val initiatorKind:String="",
    val externalMail:List<String> = emptyList(),
    val workspace:String="",
    val projectName:String="",
    val groupId:String="",
    val harness:String="",
    val role:String="",
    val recentActivities:List<NativeHuddleActivity> = emptyList(),
) {
    val currentWork:String? get()=doing.takeIf {
        it.isNotBlank() && terminalState.isBlank() &&
            (status=="running" || status=="waiting_approval" || status=="waiting_lease") &&
            (doingSource=="reported" || doingSource=="plan" || doingSource=="commentary")
    }
    val activeSummary:String? get(){
        val placeholder=Regex("^(处理中|进行中|运行中|正在处理|正在思考|思考中|thinking|processing|working)[.…]*$",RegexOption.IGNORE_CASE)
        return currentWork?.takeUnless{placeholder.matches(it.trim())}
            ?: activityLabel.takeIf { it.isNotBlank() && terminalState.isBlank() && !placeholder.matches(it.trim()) }
            ?: currentTask.takeIf { it.isNotBlank() && !placeholder.matches(it.trim()) }
    }
    val isActive:Boolean get()=
        terminalState.isBlank() && status in setOf("running","waiting_approval","waiting_lease")
}
/** One Huddle counterpart summary for a thread; createdAt is its latest message time. */
data class NativeHuddleConversationPeer(val peerId:String,val name:String="",val preview:String="",val createdAt:String="",val count:Int=0,val threadId:String="",val threadTitle:String="")
data class NativeHuddlePeerPage(val peers:List<NativeHuddleConversationPeer>,val nextCursor:String?=null)
/** One Huddle message between the thread and a peer; timestamps are blanks when the server has none. */
data class NativeHuddleConversationMessage(val id:String,val direction:String,val text:String,val createdAt:String="",val kind:String="",val state:String="",val replyTo:String="",val deliveryState:String="",val processedAt:String="",val repliedAt:String="",val readAt:String="",val injectedAt:String="")
data class NativeHuddleMessagePage(val messages:List<NativeHuddleConversationMessage>,val nextCursor:String?=null)
data class NativeGoal(val objective:String,val status:String,val tokensUsed:Long=0,val tokenBudget:Long?=null,val timeUsedSeconds:Long?=null,val id:String="")

data class ThreadRecord(
    val id: String,
    val projectPath: String = "",
    val title: String = "",
    val status: String = "",
    val updatedAt: String = "",
    val pinnedIndex: Int = -1,
    val goal:NativeGoal?=null,
    val source:String="",
    val readOnly:Boolean=false,
    val snapshotUpdatedAt:String="",
    val snapshotStatus:String="",
    val snapshotStale:Boolean=false,
    val snapshotContentKind:String="summary",
    val subagent:NativeSubagent?=null,
    val unread:Boolean=false,
    val completedAt:Long=0,
    val closureKind:String?=null,
    val harness:String="",
)
data class NativeSubagent(
    val parentThreadId:String="",
    val nickname:String="",
    val role:String="",
    val task:String="",
    val preset:String="",
    val harness:String="",
    val model:String="",
    val effort:String=""
)

data class ThreadMatch(
    val threadId: String,
    val title: String,
    val snippet: String,
    val updatedAt: String,
)

/** One cursor page of finished subagents; rows are never fed back into the
 * regular sidebar page. */
data class NativeSubagentHistoryPage(val rows:List<ThreadRecord> = emptyList(),val nextCursor:String?=null)

data class FileEntry(
    val name: String,
    val path: String,
    val kind: String,
    val size: Long = 0,
    val modifiedAt: String = "",
)

data class FileContent(
    val path: String = "",
    val content: String = "",
    val editable: Boolean = false,
)

data class ProjectDiff(
    val stat: String = "",
    val diff: String = "",
)

data class DiffFileEntry(
    val path: String,
    val oldPath: String = "",
    val status: String = "unknown",
    val additions: Int = 0,
    val deletions: Int = 0,
)

data class FileDiff(
    val path: String = "",
    val diff: String = "",
)

data class DiffHunk(
    val id: String,
    val index: Int,
    val source: String,
    val header: String,
    val text: String,
)

data class TerminalCommandResult(
    val commandId: String,
    val threadId: String,
    val cwd: String,
    val command: String,
)

data class TerminalSessionResult(
    val sessionId: String,
    val threadId: String,
    val cwd: String,
    val shell: String,
    val cols: Int = 0,
    val rows: Int = 0,
    val backend: String = "",
)

data class TerminalCommandRecord(
    val commandId: String,
    val threadId: String,
    val cwd: String = "",
    val command: String = "",
    val status: String = "unknown",
    val startedAt: String = "",
    val endedAt: String = "",
    val stdout: String = "",
    val stderr: String = "",
    val output: String = "",
    val stdoutLength: Int = 0,
    val stderrLength: Int = 0,
    val outputLength: Int = 0,
    val outputOffset: Int = 0,
    val outputEnd: Int = 0,
    val outputTruncated: Boolean = false,
    val chunks: Int = 0,
    val interactive: Boolean = false,
)

data class TerminalOutputPage(
    val commandId: String = "",
    val threadId: String = "",
    val stream: String = "combined",
    val offset: Int = 0,
    val end: Int = 0,
    val limit: Int = 0,
    val totalLength: Int = 0,
    val text: String = "",
    val hasMoreBefore: Boolean = false,
    val hasMoreAfter: Boolean = false,
)

data class PairingResult(
    val token: String,
    val deviceId: String,
    val deviceName: String,
)

data class TokenRotationResult(
    val kind: String,
    val token: String,
    val device: DeviceRecord? = null,
)

data class DeviceRecord(
    val id: String,
    val name: String = "",
    val userAgent: String = "",
    val firstSeenAt: String = "",
    val lastSeenAt: String = "",
    val revokedAt: String = "",
)

data class CodexStatus(
    val cliVersion: String = "",
    val cliAvailable: Boolean = false,
    val running: Boolean = false,
    val initialized: Boolean = false,
    val initializedAt: String = "",
    val pendingRequests: Int = 0,
    val startedAt: String = "",
    val lastExitCode: String = "",
    val lastError: String = "",
    val malformedMessages: Int = 0,
    val lastMalformedAt: String = "",
    val autoRestartEnabled: Boolean = false,
    val restartAttempts: Int = 0,
    val nextRestartAt: String = "",
    val lastRestartAt: String = "",
)

data class MethodObservation(
    val method: String = "",
    val count: Int = 0,
    val lastSeenAt: String = "",
)

data class CodexCompatibility(
    val status: String = "warning",
    val checkedAt: String = "",
    val cliVersion: String = "",
    val cliAvailable: Boolean = false,
    val appServerRunning: Boolean = false,
    val initialized: Boolean = false,
    val initializedAt: String = "",
    val pendingRequests: Int = 0,
    val clientRequests: List<String> = emptyList(),
    val notifications: List<String> = emptyList(),
    val serverRequests: List<String> = emptyList(),
    val clientCapabilities: List<String> = emptyList(),
    val unknownNotifications: List<MethodObservation> = emptyList(),
    val unsupportedServerRequests: List<MethodObservation> = emptyList(),
    val malformedMessages: Int = 0,
    val lastMalformedAt: String = "",
    val recommendations: List<String> = emptyList(),
)

data class CodexUpgradeCheck(
    val checkedAt: String = "",
    val installedVersion: String = "",
    val installedRaw: String = "",
    val latestVersion: String = "",
    val packageName: String = "",
    val updateAvailable: Boolean = false,
    val command: String = "",
    val source: String = "",
    val error: String = "",
)
