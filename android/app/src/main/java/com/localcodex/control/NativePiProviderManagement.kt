package com.localcodex.control

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

// Pi reads ~/.pi/agent/models.json at process start and this gateway is the only
// writer, so the phone can add or edit a provider and its models without
// touching that file by hand. Secrets are write-only: the API returns a
// credential reference, never the key, and an empty field keeps the existing one.

private const val piRoute = "/api/mobile-management/pi/providers"
private val piProtocols = listOf(
    "openai-completions", "openai-responses", "anthropic-messages",
    "google-generative-ai", "mistral-conversations",
)

internal data class PiModelDraft(
    val id: String = "",
    val name: String = "",
    val contextWindow: String = "",
    val maxTokens: String = "",
    val reasoning: Boolean = false,
    val image: Boolean = false,
)

internal data class PiProviderDraft(
    val id: String = "",
    val originalId: String = "",
    val name: String = "",
    val baseUrl: String = "",
    val api: String = piProtocols.first(),
    val apiKey: String = "",
    val credentialRef: String = "",
    val models: List<PiModelDraft> = listOf(PiModelDraft()),
)

internal data class PiProviderLoad(
    val data: JSONObject? = null,
    val busy: Boolean = false,
    val error: String = "",
    val message: String = "",
    /** Zero-cost built-in models Pi ships; empty until the editor asks for them. */
    val freeModels: List<PiFreeModel> = emptyList(),
    val loadingFree: Boolean = false,
)

/** One of Pi's own free models, ready to copy into a provider catalog. */
internal data class PiFreeModel(
    val id: String,
    val provider: String,
    val name: String,
    val contextWindow: Int,
    val reasoning: Boolean,
) {
    /** Provider-qualified key: the same id exists under more than one provider. */
    val key: String get() = if (provider.isBlank()) id else "$provider/$id"
}

private class PiProviderRequests(
    private val scope: CoroutineScope,
    private val request: suspend (String, JSONObject?) -> JSONObject,
) {
    var state by mutableStateOf(PiProviderLoad())
        private set
    private var job: Job? = null
    private var freeModelsJob: Job? = null
    private var freeModelsTicket = 0
    private var ticket = 0

    private fun run(work: suspend () -> Unit) {
        if (state.busy) return
        val current = ++ticket
        state = state.copy(busy = true, error = "", message = "")
        job = scope.launch {
            try {
                work()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                if (current == ticket) state = state.copy(error = error.message.orEmpty().ifBlank { "操作失败，请重试" })
            } finally {
                if (current == ticket) state = state.copy(busy = false)
            }
        }
    }

    fun load() = run { state = state.copy(data = request(piRoute, null)) }

    fun save(draft: PiProviderDraft) = run {
        val models = JSONArray()
        draft.models.forEach { model ->
            models.put(JSONObject().apply {
                put("id", model.id.trim())
                model.name.trim().takeIf { it.isNotEmpty() }?.let { put("name", it) }
                model.contextWindow.trim().toIntOrNull()?.takeIf { it > 0 }?.let { put("contextWindow", it) }
                model.maxTokens.trim().toIntOrNull()?.takeIf { it > 0 }?.let { put("maxTokens", it) }
                put("reasoning", model.reasoning)
                put("input", JSONArray().apply {
                    put("text")
                    if (model.image) put("image")
                })
            })
        }
        val body = JSONObject().apply {
            put("providerId", draft.id.trim())
            draft.name.trim().takeIf { it.isNotEmpty() }?.let { put("name", it) }
            put("baseUrl", draft.baseUrl.trim())
            put("api", draft.api)
            draft.apiKey.trim().takeIf { it.isNotEmpty() }?.let { put("apiKey", it) }
            put("models", models)
        }
        val result = request("$piRoute/save", body)
        state = state.copy(data = result, message = "Pi 供应商已保存")
    }

    fun remove(id: String) = run {
        val result = request("$piRoute/remove", JSONObject().put("providerId", id))
        state = state.copy(data = result, message = "Pi 供应商已删除")
    }

    /**
     * Read Pi's zero-cost built-in models.
     *
     * This is deliberately not part of [load]: the gateway has to start a Pi
     * process to answer, which is far too slow to do on every screen open. It
     * only runs when the editor asks for the list.
     */
    fun loadFreeModels() {
        if (state.loadingFree) return
        val current = ++freeModelsTicket
        state = state.copy(loadingFree = true)
        freeModelsJob = scope.launch {
            try {
                val body = request("$piRoute/builtin-free", null)
                val rows = body.optJSONArray("models") ?: JSONArray()
                val models = (0 until rows.length()).mapNotNull { index ->
                    val row = rows.optJSONObject(index) ?: return@mapNotNull null
                    val id = row.optString("id").trim()
                    if (id.isEmpty()) return@mapNotNull null
                    PiFreeModel(
                        id = id,
                        provider = row.optString("provider").trim(),
                        name = row.optString("name").trim().ifBlank { id },
                        contextWindow = row.optInt("contextWindow", 0),
                        reasoning = row.optBoolean("reasoning", false),
                    )
                }
                if (current == freeModelsTicket) state = state.copy(
                    freeModels = models,
                    message = body.optString("message").ifBlank { "已找到 ${models.size} 个免费模型" },
                )
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                if (current == freeModelsTicket) state = state.copy(
                    error = error.message.orEmpty().ifBlank { "读取免费模型失败" },
                )
            } finally {
                if (current == freeModelsTicket) {
                    state = state.copy(loadingFree = false)
                    freeModelsJob = null
                }
            }
        }
    }

    fun cancel() {
        ticket++
        freeModelsTicket++
        job?.cancel()
        job = null
        freeModelsJob?.cancel()
        freeModelsJob = null
        state = state.copy(busy = false, loadingFree = false)
    }
}

@Composable
internal fun NativePiProviderManagement(vm: NativeViewModel, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val address = vm.state.address
    val fingerprint = vm.state.certificateSha256
    val requests = remember(vm, address, fingerprint) { PiProviderRequests(scope, vm::managementRequest) }
    val connected = vm.state.connected
    val active = LocalManagementPageActive.current
    var editor by remember(address, fingerprint) { mutableStateOf<PiProviderDraft?>(null) }
    var pendingDelete by remember(address, fingerprint) { mutableStateOf<Pair<String, String>?>(null) }
    LaunchedEffect(requests, connected, active) { if (connected && active) requests.load() else requests.cancel() }
    DisposableEffect(requests) { onDispose { requests.cancel() } }

    NativePiProviderContent(
        requests.state, connected, editor,
        back, requests::load, { editor = it }, requests::loadFreeModels,
    ) { draft -> requests.save(draft) }

    pendingDelete?.let { (id, label) ->
        NativeAlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("删除 Pi 供应商") },
            text = { Text("删除“$label”及其全部模型？Pi 的新会话将不再列出这些模型。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    editor = null
                    requests.remove(id)
                }, enabled = !requests.state.busy) { Text("删除") }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = null }) { Text("取消") } },
        )
    }
}

@Composable
internal fun NativePiProviderContent(
    state: PiProviderLoad,
    connected: Boolean,
    editor: PiProviderDraft?,
    back: () -> Unit,
    refresh: () -> Unit,
    edit: (PiProviderDraft?) -> Unit,
    loadFreeModels: () -> Unit,
    save: (PiProviderDraft) -> Unit,
) {
    val providers = remember(state.data) { piProviderRows(state.data) }
    val enabled = connected && !state.busy
    // Toolbar and system back follow the visible level: the editor returns to the
    // list, and only the list leaves the screen.
    val handleBack: () -> Unit = { if (editor != null) edit(null) else back() }
    NativeManagementPage(
        title = if (editor != null) {
            if (editor.originalId.isBlank()) "添加 Pi 供应商" else "编辑 Pi 供应商"
        } else "Pi 供应商",
        subtitle = "本机工具",
        onBack = handleBack,
        modifier = Modifier.testTag("piProviderManagement"),
        actions = {
            if (editor == null) ChromeButton(R.drawable.ic_lucide_rotate_cw, "刷新", refresh, enabled = connected && !state.busy)
        },
    ) {
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = rememberNativeManagementListState(),
            contentPadding = nativeManagementPadding(PaddingValues(16.dp)),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!connected) item { Text("连接电脑后管理 Pi 供应商") }
            if (state.busy) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
            if (state.error.isNotBlank()) item { Text(state.error, color = MaterialTheme.colors.error) }
            if (state.message.isNotBlank()) item { Text(state.message, color = MaterialTheme.colors.primary) }

            if (editor != null) {
                item {
                    PiProviderEditor(
                        editor, enabled, state.freeModels, state.loadingFree,
                        loadFreeModels, save,
                    ) { edit(null) }
                }
            } else {
                // 标题行承担新增入口，说明按使用位置落到编辑表单，不再用整块文字把按钮挤下去。
                item {
                    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                        SettingsSectionLabel(if (providers.isEmpty()) "供应商" else "供应商 · ${providers.size}")
                        Spacer(Modifier.weight(1f))
                        TextButton(
                            onClick = { edit(PiProviderDraft()) },
                            enabled = enabled,
                            modifier = Modifier.testTag("addPiProvider").heightIn(min = 44.dp),
                        ) { Text("添加供应商") }
                    }
                }
                if (providers.isEmpty()) {
                    item { Text("还没有 Pi 供应商。", fontSize = 13.sp, color = NativeMuted) }
                } else {
                    // 每个供应商保持独立列表项，懒加载与既有按行定位不变；
                    // 分组由上方分节标签和一个紧凑行样式体现。
                    items(providers, key = { it.id }) { provider ->
                        NativeSettingsGroup { PiProviderListRow(provider, enabled, edit) }
                    }
                }
            }
        }
    }
}

@Composable
private fun PiProviderListRow(
    provider: PiProviderRow,
    enabled: Boolean,
    edit: (PiProviderDraft?) -> Unit,
) {
    Column(Modifier.fillMaxWidth().testTag("piProvider:${provider.id}").padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 6.dp)) {
        Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(provider.name.ifBlank { provider.id }, fontSize = 15.sp, lineHeight = 20.sp,
                    fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(provider.id + " · " + provider.api, fontSize = 12.sp, lineHeight = 16.sp,
                    color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text("${provider.models.size} 个模型", Modifier.padding(start = 10.dp), fontSize = 12.sp, color = NativeMuted)
        }
        if (provider.baseUrl.isNotBlank()) Text(provider.baseUrl, Modifier.padding(top = 4.dp, end = 8.dp), fontSize = 12.sp,
            lineHeight = 16.sp, color = NativeMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (provider.credentialRef.isNotBlank()) Text("凭据：" + provider.credentialRef, fontSize = 12.sp, color = NativeMuted,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (provider.hasCompat) Text("已套用端点兼容设置", fontSize = 12.sp, color = NativeMuted)
        provider.models.take(6).forEach { model ->
            Text(
                "· " + (model.name.ifBlank { model.id }) +
                    (if (model.contextWindow > 0) " · ${model.contextWindow} 上下文" else "") +
                    (if (model.reasoning) " · 推理" else ""),
                fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        if (provider.models.size > 6) Text("… 另有 ${provider.models.size - 6} 个模型", fontSize = 12.sp, color = NativeMuted)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { edit(provider.toDraft()) }, enabled = enabled, modifier = Modifier.heightIn(min = 44.dp)) { Text("编辑") }
            // A copy must not carry the original id: that id is the
            // key in models.json, so saving under it would silently
            // overwrite the provider the copy came from.
            TextButton(
                onClick = { edit(provider.toDraft().copy(id = "", originalId = "")) },
                enabled = enabled,
                modifier = Modifier.heightIn(min = 44.dp),
            ) { Text("复制") }
        }
    }
}

@Composable
private fun PiProviderEditor(
    draft: PiProviderDraft,
    enabled: Boolean,
    freeModels: List<PiFreeModel>,
    loadingFree: Boolean,
    loadFreeModels: () -> Unit,
    save: (PiProviderDraft) -> Unit,
    cancel: () -> Unit,
) {
    var id by remember(draft) { mutableStateOf(draft.id) }
    var name by remember(draft) { mutableStateOf(draft.name) }
    var baseUrl by remember(draft) { mutableStateOf(draft.baseUrl) }
    var api by remember(draft) { mutableStateOf(draft.api) }
    var apiKey by remember(draft) { mutableStateOf("") }
    var models by remember(draft) { mutableStateOf(draft.models) }
    var protocolsOpen by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    val editing = draft.originalId.isNotBlank()

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
            id, { id = it.filter { char -> char.isLetterOrDigit() || char in "._-" } },
            label = { Text("供应商标识（用于 pi::标识/模型）") }, singleLine = true,
            enabled = enabled && !editing, modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            name, { name = it }, label = { Text("显示名称") }, singleLine = true,
            enabled = enabled, modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            baseUrl, { baseUrl = it }, label = { Text("接口地址") }, singleLine = true,
            enabled = enabled, modifier = Modifier.fillMaxWidth(),
        )
        Box {
            OutlinedButton(onClick = { protocolsOpen = true }, enabled = enabled) { Text(api) }
            NativeDropdownMenu(protocolsOpen, { protocolsOpen = false }) {
                piProtocols.forEach { option ->
                    DropdownMenuItem(onClick = { api = option; protocolsOpen = false }) { Text(option) }
                }
            }
        }
        OutlinedTextField(
            apiKey, { apiKey = it },
            label = { Text(if (draft.credentialRef.isNotBlank()) "API Key（留空沿用 ${draft.credentialRef}）" else "API Key（留空沿用现有）") },
            visualTransformation = PasswordVisualTransformation(), singleLine = true,
            enabled = enabled, modifier = Modifier.fillMaxWidth(),
        )
        Text("密钥只写入凭据存储，配置文件保存引用，不会明文落盘。", fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted)
        models.forEachIndexed { index, model ->
            DashboardCard {
                Text("模型 ${index + 1}", fontWeight = FontWeight.Medium)
                fun update(value: PiModelDraft) {
                    models = models.toMutableList().also { it[index] = value }
                }
                OutlinedTextField(model.id, { update(model.copy(id = it)) }, label = { Text("模型 id") }, singleLine = true, enabled = enabled, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(model.name, { update(model.copy(name = it)) }, label = { Text("显示名称（可选）") }, singleLine = true, enabled = enabled, modifier = Modifier.fillMaxWidth())
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.weight(1f)) {
                        OutlinedTextField(model.contextWindow, { update(model.copy(contextWindow = it.filter(Char::isDigit))) }, label = { Text("上下文窗口") }, singleLine = true, enabled = enabled, modifier = Modifier.fillMaxWidth())
                    }
                    Box(Modifier.weight(1f)) {
                        OutlinedTextField(model.maxTokens, { update(model.copy(maxTokens = it.filter(Char::isDigit))) }, label = { Text("最大输出") }, singleLine = true, enabled = enabled, modifier = Modifier.fillMaxWidth())
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(model.reasoning, { update(model.copy(reasoning = it)) }, enabled = enabled)
                    Text("支持推理", fontSize = 13.sp)
                    Spacer(Modifier.width(12.dp))
                    Checkbox(model.image, { update(model.copy(image = it)) }, enabled = enabled)
                    Text("支持图片", fontSize = 13.sp)
                }
                if (models.size > 1) {
                    TextButton(onClick = { models = models.filterIndexed { i, _ -> i != index } }, enabled = enabled) { Text("移除模型") }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { models = models + PiModelDraft() }, enabled = enabled) { Text("添加模型") }
            TextButton(
                onClick = loadFreeModels,
                enabled = enabled && !loadingFree,
                modifier = Modifier.testTag("importFreePiModels"),
            ) { Text(if (loadingFree) "读取中…" else "导入免费模型") }
        }
        if (freeModels.isNotEmpty()) {
            // Pi's free built-in models need no key, so picking one only has to
            // decide which entries join this provider's catalog.
            DashboardCard {
                Text("Pi 内置免费模型", fontWeight = FontWeight.Medium)
                Text("勾选后加入上面的模型目录，保存后生效。", fontSize = 12.sp)
                val chosen = remember(freeModels) { mutableStateMapOf<String, Boolean>() }
                freeModels.forEach { free ->
                    val already = models.any { it.id == free.id }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(
                            checked = already || chosen[free.key] == true,
                            onCheckedChange = { if (!already) chosen[free.key] = it },
                            enabled = enabled && !already,
                        )
                        Column(Modifier.weight(1f)) {
                            Text(free.key, fontSize = 13.sp)
                            val notes = buildList {
                                if (free.contextWindow > 0) add("${free.contextWindow} 上下文")
                                if (free.reasoning) add("推理")
                                if (already) add("已在目录")
                            }
                            if (notes.isNotEmpty()) Text(notes.joinToString(" · "), fontSize = 11.sp)
                        }
                    }
                }
                TextButton(
                    onClick = {
                        val picked = freeModels.filter { chosen[it.key] == true && models.none { m -> m.id == it.id } }
                        if (picked.isNotEmpty()) {
                            val blank = models.size == 1 && models.single().id.isBlank()
                            models = (if (blank) emptyList() else models) + picked.map { free ->
                                PiModelDraft(
                                    id = free.id,
                                    name = free.name,
                                    contextWindow = free.contextWindow.takeIf { it > 0 }?.toString().orEmpty(),
                                    reasoning = free.reasoning,
                                )
                            }
                            chosen.clear()
                        }
                    },
                    enabled = enabled && chosen.values.any { it },
                    modifier = Modifier.testTag("addFreePiModels"),
                ) { Text("加入所选模型") }
            }
        }
        if (error.isNotBlank()) Text(error, color = MaterialTheme.colors.error)
        Text("保存后写入 models.json，Pi 的新会话会列出这里的模型。", fontSize = 12.sp, lineHeight = 17.sp, color = NativeMuted)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = {
                    error = when {
                        id.isBlank() -> "请填写供应商标识"
                        baseUrl.isBlank() -> "请填写接口地址"
                        models.isEmpty() -> "至少需要一个模型"
                        models.any { it.id.isBlank() } -> "请填写每个模型的 id"
                        else -> ""
                    }
                    if (error.isBlank()) {
                        save(draft.copy(id = id, name = name, baseUrl = baseUrl, api = api, apiKey = apiKey, models = models))
                    }
                },
                enabled = enabled,
                modifier = Modifier.testTag("savePiProvider"),
            ) { Text(if (enabled) "保存" else "保存中…") }
            TextButton(onClick = cancel, enabled = enabled) { Text("取消") }
        }
    }
}

private data class PiModelRow(
    val id: String,
    val name: String,
    val contextWindow: Int,
    val reasoning: Boolean,
    val image: Boolean,
)

private data class PiProviderRow(
    val id: String,
    val name: String,
    val baseUrl: String,
    val api: String,
    val credentialRef: String,
    val hasCompat: Boolean,
    val models: List<PiModelRow>,
) {
    fun toDraft() = PiProviderDraft(
        id = id, originalId = id, name = name, baseUrl = baseUrl, api = api,
        credentialRef = credentialRef,
        models = models.map { PiModelDraft(id = it.id, name = it.name, contextWindow = it.contextWindow.takeIf { value -> value > 0 }?.toString().orEmpty(), reasoning = it.reasoning, image = it.image) }.ifEmpty { listOf(PiModelDraft()) },
    )
}

private fun piProviderRows(data: JSONObject?): List<PiProviderRow> {
    val rows = data?.optJSONArray("providers") ?: return emptyList()
    return (0 until rows.length()).mapNotNull { index ->
        val item = rows.optJSONObject(index) ?: return@mapNotNull null
        val models = item.optJSONArray("models") ?: JSONArray()
        PiProviderRow(
            id = item.optString("id"),
            name = item.optString("name"),
            baseUrl = item.optString("baseUrl"),
            api = item.optString("api"),
            credentialRef = item.optString("credentialRef"),
            hasCompat = item.optJSONObject("compat") != null,
            models = (0 until models.length()).mapNotNull { modelIndex ->
                val model = models.optJSONObject(modelIndex) ?: return@mapNotNull null
                val input = model.optJSONArray("input")
                PiModelRow(
                    id = model.optString("id"),
                    name = model.optString("name"),
                    contextWindow = model.optInt("contextWindow", 0),
                    reasoning = model.optBoolean("reasoning", false),
                    image = (0 until (input?.length() ?: 0)).any { input!!.optString(it) == "image" },
                )
            },
        )
    }
}
