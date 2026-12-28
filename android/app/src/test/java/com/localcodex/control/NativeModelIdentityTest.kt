package com.localcodex.control

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class NativeModelIdentityTest {
    @Test fun desktopReportsKeepRealChangesAndEffortButDropAliases(){
        val helium="antigravity::desktop/gemini-4-helium"
        val hydrogen="antigravity::desktop/gemini-4-hydrogen"
        val first=ChatEvent(type="model.changed",threadId="t",turnId="one",fromModel=helium,toModel=hydrogen,fromEffort="high",toEffort="medium")
        val alias=first.copy(fromModel="antigravity::desktop/gemini-hydrogen",fromEffort="medium")
        assertTrue(foldNativeModelChanges(listOf(alias)).isEmpty())
        val effort=foldNativeModelChanges(listOf(alias.copy(fromEffort="high"))).single()
        assertEquals("high",effort.fromEffort)
        assertEquals("medium",effort.toEffort)
        assertTrue(nativeTimeline(listOf(effort),"t",running=false).any{it.event.type=="model.changed"})
        val second=first.copy(turnId="two",fromModel=hydrogen,toModel=helium,fromEffort="medium")
        assertEquals(2,foldNativeModelChanges(listOf(first,second)).size)
        val other=first.copy(fromModel="zcode::A",toModel="zcode::B")
        val back=other.copy(fromModel=other.toModel,toModel=other.fromModel)
        assertEquals(listOf(other,back),foldNativeModelChanges(listOf(other,back)))
    }

    @Test fun agyDesktopAliasesResolveOnlyWithinTheDesktopCatalog(){
        val prefix="antigravity::desktop/"
        val helium=NativeModel(prefix+"gemini-helium","Gemini Helium",listOf("medium","high"),"medium")
        val hydrogen=helium.copy(id=prefix+"gemini-4-hydrogen",name="Gemini Hydrogen")
        val catalog=listOf(helium,hydrogen)
        assertEquals(helium,nativeResolveModel(catalog,prefix+"gemini-4-helium"))
        assertEquals(hydrogen,nativeResolveModel(catalog,prefix+"gemini-hydrogen"))
        assertTrue(nativeSameModelId(helium.id,prefix+"gemini-4-helium-tiered"))
        assertFalse(nativeSameModelId(helium.id,hydrogen.id))
        assertFalse(nativeSameModelId(prefix+"gemini-3.8-flash",prefix+"gemini-4-flash"))
        assertNull(nativeResolveModel(catalog,"antigravity::gemini-helium"))
        assertNull(nativeResolveModel(catalog,"antigravity::acp/gemini-helium"))
    }

    @Test fun modelChangeCarriesDesktopReasoningEffort(){
        val event=JSONObject("""{"type":"model.changed","threadId":"t","fromModel":"antigravity::desktop/gemini-4-hydrogen","toModel":"antigravity::desktop/gemini-4-argon","fromEffort":"medium","toEffort":"high","thinkingLevel":"high","text":"switch"}""")
        val parsed=event.toChatEvent()
        assertEquals("medium",parsed.fromEffort)
        assertEquals("high",parsed.toEffort)
        assertEquals("high",parsed.thinkingLevel)
    }

    @Test fun agyCliAndDesktopModelsNeverShareAPickerChannel(){
        val cli=NativeModel("antigravity::gemini-4-hydrogen","Antigravity Cli 路 Gemini 4 Hydrogen",emptyList(),"")
        val acp=NativeModel("antigravity::acp/gemini-4-hydrogen","Antigravity Cli 路 Gemini 4 Hydrogen 路 ACP",emptyList(),"")
        val desktop=NativeModel("antigravity::desktop/gemini-4-hydrogen","Antigravity 路 Gemini 4 Hydrogen",emptyList(),"",harness="agy-desktop")
        assertTrue(nativeModelBelongsToHarness(cli,"antigravity"))
        assertFalse(nativeModelBelongsToHarness(acp,"antigravity"))
        assertFalse(nativeModelBelongsToHarness(acp,"antigravity",cli.id))
        assertFalse(nativeModelBelongsToHarness(cli,"antigravity",acp.id))
        assertTrue(nativeModelBelongsToHarness(acp,"antigravity",acp.id))
        assertTrue(nativeModelBelongsToHarness(desktop,"agy-desktop"))
        assertFalse(nativeModelBelongsToHarness(desktop,"antigravity"))
        assertFalse(nativeModelBelongsToHarness(cli,"agy-desktop"))
    }

    @Test fun agyWorkspaceIdsNeverReopenAcrossCliAndDesktopAfterRefresh(){
        assertEquals("",nativePendingWorkspaceThreadId("antigravity","antigravity-desktop-thread"))
        assertEquals("",nativePendingWorkspaceThreadId("agy-desktop","antigravity-cli-thread"))
        assertEquals("claude-kept",nativePendingWorkspaceThreadId("claude","claude-kept"))
        val legacy=ThreadRecord("antigravity-legacy",title="legacy",harness="")
        val desktop=ThreadRecord("antigravity-desktop",title="desktop",harness="agy-desktop")
        assertFalse(nativeThreadBelongsToHarness(legacy,"antigravity"))
        assertFalse(nativeThreadBelongsToHarness(legacy,"agy-desktop"))
        assertFalse(nativeThreadBelongsToHarness(desktop,"antigravity"))
        assertTrue(nativeThreadBelongsToHarness(desktop,"agy-desktop"))
    }

    @Test fun onlyTheHarnessOwnBrandIsAbbreviated(){
        assertEquals("6.1 Sol",nativeModelDisplayName(NativeModel("gpt-6.1-sol","GPT-6.1-Sol",emptyList(),"")))
        assertEquals("Grok 4.6",nativeModelDisplayName(NativeModel("claude::grok-4.6","Claude Code · grok-4.6",emptyList(),"")))
        assertEquals("DeepSeek V4.1 Flash",nativeModelDisplayName(NativeModel("opencode::openrouter/deepseek-v4.1-flash","OpenCode · openrouter/deepseek-v4.1-flash",emptyList(),"",providerId="openrouter")))
        assertEquals("Claude Opus 4.8",nativeCompactModelName("claude-opus-4.8"))
        assertEquals("team/route::custom · model",nativeCompactModelName("team/route::custom · model"))
    }

    @Test fun compactLabelsKeepEveryBrandRecognizable(){
        fun label(id:String,name:String)=nativeCompactModelLabel(NativeModel(id,name,emptyList(),""))
        // Marked families drop the prefix: icon plus version only.
        assertEquals(NativeModelCompactLabel("V41 Flash","DeepSeek","deepseek","DS"),label("deepseek::x","DeepSeek Harness · DeepSeek-V41-Flash"))
        assertEquals(NativeModelCompactLabel("Opus 5.5","Claude","claude","C"),label("claude::opus","Claude · Opus 5.5"))
        assertEquals(NativeModelCompactLabel("3.8 Flash","Gemini","gemini","G"),label("antigravity::gemini-3.8-flash","Antigravity · Gemini 3.8 Flash"))
        assertEquals(NativeModelCompactLabel("4.5","Grok","grok","G"),label("grok::grok-4.5","Grok Build · Grok 4.5 · grok-4.5"))
        assertEquals(NativeModelCompactLabel("6.1 Sol","GPT","openai","GPT"),label("gpt-6.1-sol","GPT-6.1-Sol"))
        assertEquals(NativeModelCompactLabel("3.8 Max","Qwen","qwen","Q"),label("opencode::opencode-go/qwen3.8-max","Qwen3.8 Max"))
        assertEquals(NativeModelCompactLabel("5.3","GLM","glm","G"),label("zcode::GLM-5.3","GLM-5.3"))
        assertEquals(NativeModelCompactLabel("5.3 Flash Free","GLM","glm","G"),label("opencode::opencode/glm-5.3-flash-free","glm-5.3-flash-free"))
        // Unmarked families keep the catalog spelling: series token never drops.
        assertEquals(NativeModelCompactLabel("Kimi K3.1 Pro","Kimi","kimi","K"),label("opencode::opencode-go/kimi-k3.1-pro","Kimi K3.1 Pro"))
        assertEquals(NativeModelCompactLabel("Llama-4-Scout","Llama","llama","L"),label("opencode::meta/llama-4-scout","Llama-4-Scout"))
        assertEquals(NativeModelCompactLabel("Mistral-Large-3","Mistral","mistral","M"),label("opencode::mistral/mistral-large-3","Mistral-Large-3"))
        assertEquals(NativeModelCompactLabel("spark-x2.6","Spark","","S"),label("zcode::spark-x2.6","spark-x2.6"))
        assertEquals(NativeModelCompactLabel("ecnu-max","ECNU","ecnu","E"),label("deepseek::ecnu","DeepSeek Harness · ecnu-max"))
        assertEquals(NativeModelCompactLabel("educhat-r1","EduChat","ecnu","ED"),label("opencode::ecnu/educhat-r1","educhat-r1"))
        assertEquals(NativeModelCompactLabel("LongCat 2.5 Free","LongCat","longcat","LC"),label("opencode::opencode-go/longcat-2.5-free","LongCat 2.5 Free"))
        // Muse ships several families, and the raw id uses hyphens the two-word alias misses.
        assertEquals(NativeModelCompactLabel("Muse Spark 1.3 Contributor","Muse Spark","muse","MS"),label("opencode::meta/muse-spark-1.3-contributor","Muse Spark 1.3 Contributor"))
        assertEquals(NativeModelCompactLabel("muse-spark-1.3","Muse Spark","muse","MS"),label("opencode::muse-spark-1.3","muse-spark-1.3"))
        assertEquals(NativeModelCompactLabel("Muse Ember","Muse","muse","MU"),label("opencode::meta/muse-ember-1.0","Muse Ember"))
        // Free models keep supplier marks with full series names: ECNU's seal,
        // MiMo's Xiaomi, Nemotron's NVIDIA, Step and MiniMax.
        assertEquals(NativeModelCompactLabel("mimo-v2.6-flash-free","MiMo","xiaomi","MI"),label("opencode::opencode/mimo-v2.6-flash-free","mimo-v2.6-flash-free"))
        assertEquals(NativeModelCompactLabel("nemotron-3.5-lightning-free","Nemotron","nvidia","N"),label("opencode::opencode/nemotron-3.5-lightning-free","nemotron-3.5-lightning-free"))
        assertEquals(NativeModelCompactLabel("minimax-m3.1-flash-free","MiniMax","minimax","MM"),label("opencode::opencode/minimax-m3.1-flash-free","minimax-m3.1-flash-free"))
        assertEquals(NativeModelCompactLabel("step-5-preview-free","Step","step","ST"),label("opencode::opencode-go/step-5-preview-free","step-5-preview-free"))
        assertEquals(NativeModelCompactLabel("hy4-flash-free","HY4","hy","HY"),label("opencode::opencode-go/hy4-flash-free","hy4-flash-free"))
    }

    @Test fun seriesIdentitySurvivesAliasesRepetitionAndLookalikes(){
        fun label(id:String,name:String)=nativeCompactModelLabel(NativeModel(id,name,emptyList(),""))
        // ECNU models are ecnu-max / ecnu-plus, never bare Max / Plus.
        assertEquals("ecnu-max",label("pi::ecnu/ecnu-max","Pi · ecnu / ecnu-max").text)
        assertEquals("ecnu-plus",label("pi::ecnu/ecnu-plus","Pi · ecnu / ecnu-plus").text)
        assertEquals("ecnu-max",label("deepseek::[\"deepseek-official\",\"ecnu-max\"]","DeepSeek Harness · ecnu-max").text)
        // HY4 and LongCat keep the series token as well.
        assertEquals("hy4-flash-free",label("opencode::opencode-go/hy4-flash-free","hy4-flash-free").text)
        assertEquals("LongCat 2.5 Free",label("opencode::opencode-go/longcat-2.5-free","LongCat 2.5 Free").text)
        // Relay aliases dedup without losing the family.
        assertEquals("ecnu-max",label("deepseek::ecnu","DeepSeek Harness · ecnu-max · ecnu-max").text)
        assertEquals("6.1 Sol",label("gpt-6.1-sol","GPT-6.1-Sol · gpt-6.1-sol").text)
        // Repeated prefixes collapse once for marked families.
        assertEquals("4.5",label("grok::grok-4.5","grok-grok-4.5").text)
        // Lookalikes never borrow a family: hyper is not Hunyuan/HY4.
        assertEquals(NativeModelCompactLabel("hyper-1.0"),label("hyper-1.0","hyper-1.0"))
        // Unknown custom models keep spelling and punctuation with no invented brand.
        assertEquals(NativeModelCompactLabel("my-acme-1.0_beta"),label("my-acme-1.0_beta","my-acme-1.0_beta"))
        assertEquals("my-acme-1.0_beta",label("zcode::my-acme-1.0_beta","my-acme-1.0_beta").text)
    }

    @Test fun relayLabelsInferBrandFromTheModelId(){
        fun label(id:String,name:String)=nativeCompactModelLabel(NativeModel(id,name,emptyList(),""))
        assertEquals(NativeModelCompactLabel("6.1 Sol","GPT","openai","GPT"),label("aimami_relay_39dd97091c::gpt-6.1-sol","HC / 6.1 Sol"))
        assertEquals(NativeModelCompactLabel("6.1 Sol","GPT","openai","GPT"),label("local_cf7bcea39f81::gpt-6.1-sol","NodeAI / 6.1 Sol"))
        assertEquals(NativeModelCompactLabel("6 Astra","GPT","openai","GPT"),label("aimami_relay_cc7466bb18::gpt-6-astra","c / 6 Astra"))
        assertEquals(NativeModelCompactLabel("5.6 Luna","GPT","openai","GPT"),label("aimami_relay_39dd97091c::gpt-5.6-luna","HC / 5.6 Luna"))
        assertEquals(NativeModelCompactLabel("5.3","GLM","glm","G"),label("aimami_relay_6256b84086::glm-5.3","AR / glm-5.3"))
        assertEquals(NativeModelCompactLabel("5.3","GLM","glm","G"),label("acp::work::glm-5.3","Work · GLM-5.3"))
    }

    @Test fun defaultRowsUseTheHarnessBrand(){
        fun label(id:String,name:String)=nativeCompactModelLabel(NativeModel(id,name,emptyList(),""))
        assertEquals(NativeModelCompactLabel("默认","GPT","openai","GPT"),label("codex::default","Codex · 默认模型"))
        assertEquals(NativeModelCompactLabel("默认","DeepSeek","deepseek","DS"),label("deepseek::default","DeepSeek Harness · 默认模型"))
        assertEquals(NativeModelCompactLabel("默认","OpenCode","opencode",""),label("opencode::default","OpenCode · 默认模型"))
    }

    @Test fun relayProviderIsNotAHarness(){
        assertEquals("codex",nativeAgent("relay::gpt-6.1-sol"))
        assertEquals("claude",nativeAgent("claude::grok-4.6"))
        val model=NativeModel("relay::gpt-6.1-sol","GPT-6.1-Sol",emptyList(),"",harness="codex")
        assertEquals("6.1 Sol",nativeModelDisplayName(model))
        assertTrue(nativeBackendAvailable("codex",listOf(model),emptyList()))
    }

    @Test fun expandedRowsRecoverSupplierIdentity(){
        fun model(id:String,name:String,providerId:String="",providerName:String="")=NativeModel(id,name,emptyList(),"",providerId=providerId,providerName=providerName)
        val hc=model("aimami_relay_39dd97091c::gpt-6.1-sol","HC / 6.1 Sol")
        val node=model("local_cf7bcea39f81::gpt-6.1-sol","NodeAI / 6.1 Sol")
        val ar=model("aimami_relay_6256b84086::glm-5.3","AR / glm-5.3")
        assertEquals("6.1 Sol",nativeCompactModelLabel(hc).text)
        assertEquals("HC",nativeModelProviderLabel(hc))
        assertEquals("NodeAI",nativeModelProviderLabel(node))
        assertEquals("AR",nativeModelProviderLabel(ar))
        assertEquals("openrouter",nativeModelProviderLabel(model("opencode::openrouter/deepseek-v4.1-flash","OpenCode · openrouter/deepseek-v4.1-flash",providerId="openrouter")))
        assertEquals("BigModel",nativeModelProviderLabel(model("zcode::account/GLM-5.3","GLM-5.3",providerName="BigModel")))
        assertEquals("",nativeModelProviderLabel(model("codex::default","Codex · 默认模型")))
    }

    @Test fun unknownCatalogDoesNotInventCapabilities(){
        val models=nativeModelCatalogOrDefaults(emptyList())
        assertTrue(models.all{!it.available&&it.efforts.isEmpty()&&it.defaultEffort.isEmpty()})
        assertFalse(nativeBackendAvailable("claude",models,emptyList()))
    }

    @Test fun deepseekRoutesGroupByProviderAndHiddenRowsCanStaySelected(){
        fun model(id:String,providerId:String)=NativeModel("deepseek::$id","DeepSeek Harness",emptyList(),"",providerId=providerId,providerName=providerId)
        val go=model("[\"opencode-go\",\"deepseek-v4.1-flash\"]","opencode-go")
        val one=model("[\"opencode1\",\"deepseek-v4.1-flash\"]","opencode1")
        assertEquals(listOf("opencode-go","opencode1"),nativeModelGroups(listOf(go,one)).map{it.id})
        assertEquals("opencode-go",nativeModelProviderId(model("[\"opencode-go\",\"deepseek-v4.1-flash\"]","")))
        val hidden=setOf(go.id)
        assertTrue(nativeModelVisibleInPicker(go.id,go.id,{it in hidden}))
        assertFalse(nativeModelVisibleInPicker(go.id,one.id,{it in hidden}))
        assertTrue(nativeModelVisibleInPicker(one.id,one.id,{it in hidden}))
    }

    @Test fun effortNamesStayChinese(){
        val labels=mapOf("default" to "默认","minimal" to "极低","low" to "低","medium" to "中","high" to "高","xhigh" to "极高","max" to "max","ultra" to "ultra")
        labels.forEach{(value,label)->
            assertEquals(label,effortName(value))
            assertEquals(label,modelEffortName(NativeModel("deepseek::ecnu-max","ecnu-max",emptyList(),""),value))
        }
        assertEquals("custom",effortName("custom"))
    }

    @Test fun eachModelKeepsOnlyItsAdvertisedEfforts(){
        assertEquals(listOf("high","max","default"),nativeOrderedEfforts(listOf("default","max","high")))
        assertEquals(listOf("disabled","low","medium","high","max"),nativeOrderedEfforts(listOf("max","high","disabled","medium","low")))
        assertEquals(listOf("off","high"),nativeOrderedEfforts(listOf("high","off")))
        assertEquals("关闭",effortName("disabled"))
        assertEquals("关闭",effortName("disable"))
        assertEquals(listOf("max"),nativeOrderedEfforts(listOf("max")))
        assertTrue(nativeOrderedEfforts(emptyList()).isEmpty())
    }

    @Test fun ultraEffectFollowsTheModelRealTopEffort(){
        // Fixtures mirror the tiers the gateway currently reports for the online Pi models
        // (cross_harness_models): ecnu-max=off,low,high,max; ecnu-plus=off,low,medium,xhigh;
        // mimo-v2.6-flash and deepseek-v4.1-flash-free=off,medium.
        val ecnuMax=NativeModel("pi::ecnu/ecnu-max","Pi · ecnu / ecnu-max",listOf("off","low","high","max"),"high")
        val ecnuPlus=NativeModel("pi::ecnu/ecnu-plus","Pi · ecnu / ecnu-plus",listOf("off","low","medium","xhigh"),"medium")
        val mimo=NativeModel("pi::opencode/mimo-v2.6-flash","Pi · opencode / mimo-v2.6-flash",listOf("off","medium"),"medium")
        val free=NativeModel("pi::free/deepseek-v4.1-flash-free","Pi · free / deepseek-v4.1-flash-free",listOf("off","medium"),"medium")
        val codex=NativeModel("gpt-6.1-sol","GPT-6.1-Sol",listOf("low","medium","high","ultra"),"high")
        // Pi multi-tier: the real top of the reported list glows, defaults and off never do.
        assertEquals("max",nativeUltraEffortLevel(ecnuMax,ecnuMax.efforts))
        assertEquals("max",nativeTopEffort(ecnuMax.efforts))
        assertEquals("xhigh",nativeUltraEffortLevel(ecnuPlus,ecnuPlus.efforts))
        // Pi two-tier keeps the real off/on pair; the on value is the model's strongest tier.
        assertEquals("medium",nativeUltraEffortLevel(mimo,mimo.efforts))
        assertEquals("medium",nativeUltraEffortLevel(free,free.efforts))
        // Non-Pi harnesses keep the literal "ultra" contract and gain no new glow tiers.
        assertEquals("ultra",nativeUltraEffortLevel(codex,codex.efforts))
        assertNull(nativeUltraEffortLevel(codex,listOf("low","medium","high")))
        assertNull(nativeUltraEffortLevel(null,listOf("low","high")))
        // Default/off-only declarations never present a top tier.
        assertNull(nativeTopEffort(listOf("default","__default")))
        assertNull(nativeTopEffort(listOf("off")))
        assertNull(nativeUltraEffortLevel(ecnuMax,listOf("off")))
        // Generic seven-tier declaration (extra capability fixture, not an online model):
        // ordering still puts the declared top last and never picks default/off.
        assertEquals("max",nativeTopEffort(listOf("off","minimal","low","medium","high","xhigh","max")))
    }

    @Test fun piEffortBadgesKeepRealNamesAcrossHarnessEntries(){
        val ecnuMax=NativeModel("pi::ecnu/ecnu-max","Pi · ecnu / ecnu-max",listOf("off","low","high","max"),"high")
        val ecnuPlus=NativeModel("pi::ecnu/ecnu-plus","Pi · ecnu / ecnu-plus",listOf("off","low","medium","xhigh"),"medium")
        val mimo=NativeModel("pi::opencode/mimo-v2.6-flash","Pi · opencode / mimo-v2.6-flash",listOf("off","medium"),"medium")
        // Multi-tier Pi keeps the real level names everywhere.
        assertEquals("max",modelEffortName(ecnuMax,"max"))
        assertEquals("极高",modelEffortName(ecnuPlus,"xhigh"))
        assertEquals("关闭",modelEffortName(ecnuMax,"off"))
        // Two-tier Pi speaks in 关闭/开启 on every entry, never inventing a tier name.
        assertEquals("开启",modelEffortName(mimo,"medium"))
        assertEquals("关闭",modelEffortName(mimo,"off"))
        // Non-Pi harness naming is untouched.
        assertEquals("高",modelEffortName(NativeModel("gpt-6.1-sol","GPT-6.1-Sol",listOf("high","ultra"),"high"),"high"))
    }

    @Test fun dshEcnuKeepsPlainTextEffortWhilePiShowsBadge(){
        // DeepSeek Harness ECNU keeps its original plain-text display condition.
        assertTrue(isDshEcnuReasoningModel(NativeModel("deepseek::[\"deepseek-official\",\"ecnu-max\"]","DeepSeek Harness · ecnu-max",listOf("off","low","high","max"),"high")))
        assertTrue(isDshEcnuReasoningModel(NativeModel("deepseek::ecnu","DeepSeek Harness · ecnu-plus",emptyList(),"")))
        // Pi is no longer suppressed, other harnesses never were.
        assertFalse(isDshEcnuReasoningModel(NativeModel("pi::ecnu/ecnu-max","Pi · ecnu / ecnu-max",listOf("off","low","high","max"),"high")))
        assertFalse(isDshEcnuReasoningModel(NativeModel("deepseek::deepseek-v4.1","DeepSeek Harness · deepseek-v4.1",emptyList(),"")))
        assertFalse(isDshEcnuReasoningModel(NativeModel("gpt-6.1-sol","GPT-6.1-Sol",listOf("high","ultra"),"high")))
        assertFalse(isDshEcnuReasoningModel(null))
    }

    @Test fun effortCacheAvoidsRepeatedReadsForFiveMinutes(){
        val now=10_000_000L
        assertTrue(nativeEffortCacheFresh(now-1,now))
        assertTrue(nativeEffortCacheFresh(now-nativeEffortCacheTtlMs+1,now))
        assertFalse(nativeEffortCacheFresh(0,now))
        assertFalse(nativeEffortCacheFresh(now-nativeEffortCacheTtlMs,now))
        assertFalse(nativeEffortCacheFresh(now+1,now))
    }
}
