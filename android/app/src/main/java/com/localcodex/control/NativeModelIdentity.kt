package com.localcodex.control

private val nativeOwnModelBrands=mapOf("codex" to "gpt","claude" to "claude","antigravity" to "gemini","agy-desktop" to "gemini","grok" to "grok","deepseek" to "deepseek","hermes" to "hermes")
private val nativeModelBrandPrefix=Regex("^(gpt|claude|gemini|grok|deepseek|qwen|hermes|glm|llama|mistral|muse spark|muse|spark|innospark|ecnu|educhat|minimax|mimo|step|longcat|nemotron|hy)(?=[-\\s]|\\d|$)",RegexOption.IGNORE_CASE)
private val nativeModelFamilyPrefix=Regex("^(opus|sonnet|haiku|fable|hermes|llama|kimi|glm|mistral)(?=[-\\s]|\\d|$)",RegexOption.IGNORE_CASE)
private val nativeModelWords=Regex("\\b(gpt|claude|gemini|grok|deepseek|qwen|astra|sol|luna|codex|spark|pro|max|plus|ultra|mini|nano|turbo|opus|sonnet|haiku|fable|flash|next|thinking|chat|coder|code|free|preview|instruct|hermes|llama|kimi|mistral|embedding|large|small|vision|reasoning|search|agent|omni|base|air|vl|oss)\\b",RegexOption.IGNORE_CASE)
private val nativeModelWhitespace=Regex("\\s+")
private val nativeModelContextSuffix=Regex("(?<=\\S)\\[")
private val nativeModelVersionPrefix=Regex("(?<![A-Za-z])([a-z])(?=\\d)")
private val nativeModelWordLabels=mapOf("gpt" to "GPT","deepseek" to "DeepSeek","vl" to "VL","oss" to "OSS")
private val nativeModelAliasSuffix=Regex("^(.+?)\\s+·\\s+(.+)$")
private val nativeModelSeparators=" -·/:—–_".toCharArray()
private val nativeClaudeFamilies=setOf("opus","sonnet","haiku","fable")
// Assistant and provider sit in front of a catalog name, including long relay
// titles such as "ChatGPT or Codex Subscription · gpt-6.1-sol".
private val nativeModelSourcePrefix=Regex("^[\\p{L}\\p{N}][\\p{L}\\p{N}._ -]{0,79}\\s*(?:/|:|\u00B7)\\s*")

private class NativeModelBrand(val name:String,val badge:String,val iconKey:String,val aliases:List<String>)
private fun nativeModelBrand(name:String,badge:String,iconKey:String="",vararg aliases:String)=NativeModelBrand(name,badge,iconKey,aliases.toList())
private val nativeModelBrands=listOf(
    nativeModelBrand("DeepSeek","DS","deepseek","deepseek"),
    nativeModelBrand("Claude","C","claude","claude"),
    nativeModelBrand("Gemini","G","gemini","gemini"),
    nativeModelBrand("Grok","G","grok","grok"),
    nativeModelBrand("GPT","GPT","openai","gpt"),
    nativeModelBrand("Hermes","H","hermes","hermes"),
    nativeModelBrand("InnoSpark","IS","","innospark"),
    // Muse ships several families (Spark, Ember, Wonder, Glimmer), so the two-word
    // brand stays first for the Spark entries and a bare "muse" catches the rest.
    nativeModelBrand("Muse Spark","MS","muse","muse spark","muse-spark"),
    nativeModelBrand("Muse","MU","muse","muse"),
    nativeModelBrand("Spark","S","","spark"),
    nativeModelBrand("Qwen","Q","qwen","qwen"),
    nativeModelBrand("Kimi","K","kimi","kimi"),
    nativeModelBrand("GLM","G","glm","glm"),
    nativeModelBrand("Llama","L","llama","llama"),
    nativeModelBrand("Mistral","M","mistral","mistral"),
    nativeModelBrand("ECNU","E","ecnu","ecnu"),
    nativeModelBrand("EduChat","ED","ecnu","educhat"),
    nativeModelBrand("MiniMax","MM","minimax","minimax"),
    nativeModelBrand("MiMo","MI","xiaomi","mimo"),
    nativeModelBrand("Step","ST","step","step"),
    nativeModelBrand("LongCat","LC","longcat","longcat"),
    // "hy" is Hunyuan's vendor prefix; HY4 is the series token the row must keep.
    nativeModelBrand("HY4","HY","hy","hy4"),
    nativeModelBrand("Hunyuan","HY","hy","hy","hunyuan","混元","腾讯混元","tencent hunyuan","tencent-hunyuan"),
    nativeModelBrand("Nemotron","N","nvidia","nemotron"),
    nativeModelBrand("Moonshot","M","moonshot","moonshot"),
)

// Only these families may drop the written prefix, and only with their own real
// mark plus a non-empty model remainder. ECNU Max must not read "Max", HY4 Flash
// not "Flash", LongCat 2.5 not "2.5". Sharing a mark is not owning one, so
// EduChat (ECNU seal) and Muse Spark (Muse) keep the series name too.
private val nativeModelMarkedBrands=mapOf("gpt" to "openai","claude" to "claude","gemini" to "gemini","grok" to "grok","deepseek" to "deepseek","qwen" to "qwen","glm" to "glm")

internal data class NativeModelCompactLabel(val text:String,val brand:String="",val iconKey:String="",val badge:String="")

private class NativeModelBrandMatch(val brand:NativeModelBrand,val full:String,val tail:String)

private fun nativeModelBaseLabel(model:NativeModel):String {
    val raw=model.id.substringAfter("::")
    var label=model.shortName.ifBlank{model.name}.ifBlank{raw}.trim()
    // Remaining picker rows are the model itself. The assistant name belongs to
    // the header and provider group, never to every desktop model label.
    for(suffix in listOf(" · 桌面端"," · ACP"))label=label.removeSuffix(suffix).trim()
    val harnessName=nativeAgentName(model.harness)
    if(label.equals(harnessName,true))label=""
    label=label.removePrefix(harnessName+" · ")
    // Pi-style ids carry "provider/model"; the provider segment is not the model name.
    val idProvider=if(raw.contains('/')&&!raw.startsWith("[\""))raw.substringBefore('/').substringAfterLast("::").trim() else ""
    for(provider in listOf(model.providerName,nativeModelProviderId(model),idProvider).filter{it.isNotBlank()}.distinct()){
        for(separator in listOf(" / ","/",": "," · ")){
            val prefix=provider+separator
            if(label.startsWith(prefix,true))label=label.substring(prefix.length).trim()
        }
    }
    return label
}

private fun nativeModelBrandAt(label:String):NativeModelBrandMatch? {
    for(brand in nativeModelBrands){
        for(alias in brand.aliases){
            if(!label.startsWith(alias,true))continue
            val following=label.getOrNull(alias.length)
            if(following!=null&&!following.isWhitespace()&&!following.isDigit()&&following !in nativeModelSeparators)continue
            return NativeModelBrandMatch(brand,label,label.substring(alias.length))
        }
    }
    return null
}

private fun nativeModelIdCandidates(model:NativeModel):List<String> {
    val raw=model.id.substringAfter("::")
    val candidates=linkedSetOf(raw,raw.substringAfterLast('/'),raw.substringAfterLast("::"))
    // DeepSeek Harness uses ["provider","model"] as the model id.
    if(raw.startsWith("[\""))candidates+=raw.removePrefix("[\"").substringBeforeLast("\"]").substringAfterLast("\",\"")
    return candidates.filter{it.isNotBlank()}
}

private fun nativeModelBrandFromId(model:NativeModel):NativeModelBrandMatch? {
    for(candidate in nativeModelIdCandidates(model))nativeModelBrandAt(candidate)?.let{return it}
    return null
}

private fun nativeModelSourceStripped(label:String):String {
    var value=label.trim()
    repeat(2){
        val match=nativeModelSourcePrefix.find(value) ?: return value
        value=value.substring(match.range.last+1).trimStart(*nativeModelSeparators)
    }
    return value
}

private fun nativeHarnessBrand(harness:String):NativeModelBrand? {
    val own=nativeOwnModelBrands[harness] ?: return null
    return nativeModelBrands.firstOrNull{it.name.equals(own,true)}
}

private fun nativeFormatModelText(value:String):String {
    val flattened=nativeModelWhitespace.replace(value.replace('-',' ').trim()," ").trim()
    return nativeModelContextSuffix.replace(nativeModelWords.replace(nativeModelVersionPrefix.replace(flattened){it.groupValues[1].uppercase()}){nativeModelWordLabels[it.value.lowercase()]?:it.value.lowercase().replaceFirstChar(Char::uppercaseChar)}," [")
}

private fun nativeModelRemainder(value:String):String {
    var rest=value.trimStart(*nativeModelSeparators)
    repeat(2){
        val nested=nativeModelBrandAt(rest) ?: return@repeat
        val tail=nested.tail.trimStart(*nativeModelSeparators)
        if(tail.isBlank())return@repeat
        rest=tail
    }
    val text=nativeFormatModelText(rest)
    val suffix=nativeModelAliasSuffix.find(text) ?: return text
    val left=suffix.groupValues[1].trim()
    var right=suffix.groupValues[2].trim()
    nativeModelBrandAt(right)?.let{match->right=right.substring(match.full.length-match.tail.length).trimStart(*nativeModelSeparators)}
    val normalized={part:String->nativeModelWhitespace.replace(part.replace('-',' '),"").replace("·","").lowercase()}
    return if(normalized(left)==normalized(right))left else text
}

private fun nativeModelMarked(brand:NativeModelBrand)=nativeModelMarkedBrands[brand.name.lowercase()]==brand.iconKey

private fun nativeModelDedupedAlias(text:String):String {
    val suffix=nativeModelAliasSuffix.find(text.trim()) ?: return text.trim()
    val left=suffix.groupValues[1].trim()
    val right=suffix.groupValues[2].trim()
    val normalized={part:String->nativeModelWhitespace.replace(part.replace('-',' '),"").replace("·","").lowercase()}
    return if(left.isNotBlank()&&normalized(left)==normalized(right))left else text.trim()
}

// Marked families show the model remainder with their own icon. Every other
// family keeps the catalog spelling untouched, so ecnu-max never reads "Max".
private fun nativeModelBrandLabel(brand:NativeModelBrand,original:String,tail:String):NativeModelCompactLabel {
    val model=nativeModelRemainder(tail)
    if(nativeModelMarked(brand)&&model.isNotBlank())return NativeModelCompactLabel(model,brand.name,brand.iconKey,brand.badge)
    val kept=nativeModelDedupedAlias(original).ifBlank{brand.name}
    return NativeModelCompactLabel(kept,brand.name,brand.iconKey,brand.badge)
}

// The family appears only in the model id, as with relay aliases. Marked
// families use the visible model text; unmarked ones keep the real id token so
// the series identity survives even when the visible alias hides it.
private fun nativeModelIdLabel(brand:NativeModelBrand,full:String,tail:String,visible:String):NativeModelCompactLabel {
    if(!nativeModelMarked(brand))return NativeModelCompactLabel(full.trim(),brand.name,brand.iconKey,brand.badge)
    val shown=visible.ifBlank{nativeModelRemainder(tail)}
    return NativeModelCompactLabel(shown,brand.name,brand.iconKey,brand.badge)
}

internal fun nativeModelDisplayName(model:NativeModel):String=nativeCompactModelName(nativeModelBaseLabel(model),model.harness)

// Formatting never changes the model ID or infers its execution route.
internal fun nativeCompactModelName(label:String,harness:String=""):String {
    val namespace=label.substringBefore("::")
    var name=if(label.contains("::")&&namespace in nativeHarnesses)label.substringAfter("::").trim() else label.trim()
    val direct=nativeModelBrandPrefix.find(name)!=null||nativeModelFamilyPrefix.containsMatchIn(name)
    if(!direct){
        val stripped=nativeModelSourceStripped(name)
        val branded=nativeModelBrandPrefix.find(stripped)!=null||nativeModelFamilyPrefix.containsMatchIn(stripped)
        // Relay titles can put a long vendor or assistant prefix ahead of a
        // known family; drop it only when the remaining text still names the model.
        if(stripped!=name&&branded)name=stripped
        // A non-namespaced display title with a long source prefix keeps its
        // short model tail even when no brand matches (e.g. "HC / 6.1 Sol").
        else if(!label.contains("::")&&stripped.length>=2&&stripped.length<name.length)name=stripped
    }
    val brand=nativeModelBrandPrefix.find(name)
    if(brand==null&&!nativeModelFamilyPrefix.containsMatchIn(name))return name
    if(brand!=null&&brand.groupValues[1].lowercase()==nativeOwnModelBrands[harness])name=name.substring(brand.value.length).trimStart(*nativeModelSeparators)
    return nativeFormatModelText(name)
}

internal fun nativeCompactModelLabel(model:NativeModel):NativeModelCompactLabel {
    val base=nativeModelBaseLabel(model)
    if(base.isBlank()){
        // Display name is the harness alone; the model id still names the model.
        nativeModelBrandFromId(model)?.let{match->
            val text=nativeModelRemainder(match.tail)
            return nativeModelBrandLabel(match.brand,match.full,text)
        }
        if(model.id.substringAfter("::").isBlank())return NativeModelCompactLabel("默认",nativeAgentName(model.harness),model.harness,"")
        return NativeModelCompactLabel(model.id.substringAfter("::").substringAfterLast('/'))
    }
    nativeModelBrandAt(base)?.let{match->
        return nativeModelBrandLabel(match.brand,base,match.tail)
    }
    // Relay and desktop rows hide their source behind "HC / ..." or
    // "ChatGPT or Codex Subscription · ..."; the family follows that prefix.
    val stripped=nativeModelSourceStripped(base)
    if(stripped!=base)nativeModelBrandAt(stripped)?.let{match->
        return nativeModelBrandLabel(match.brand,stripped,match.tail)
    }
    nativeModelBrandFromId(model)?.let{match->
        return nativeModelIdLabel(match.brand,match.full,match.tail,nativeModelRemainder(stripped))
    }
    if(base=="\u9ED8\u8BA4\u6A21\u578B"){
        nativeHarnessBrand(model.harness)?.let{mark->return NativeModelCompactLabel("\u9ED8\u8BA4",mark.name,mark.iconKey,mark.badge)}
        return NativeModelCompactLabel("\u9ED8\u8BA4",nativeAgentName(model.harness),model.harness,"")
    }
    // The provider/source prefix is already shown in the picker detail, so keep
    // the untruncated model tail instead of repeating a long prefix in the row.
    val display=stripped.ifBlank{base}
    val label=nativeCompactModelName(display,model.harness)
    if(label.substringBefore(' ').lowercase() in nativeClaudeFamilies)return NativeModelCompactLabel(label,"Claude","claude","C")
    // No family was recognised. Unknown models keep the catalog spelling and
    // punctuation; only a runner harness without its own model brand marks it.
    if(label.isNotBlank()&&model.harness in setOf("opencode","zcode","pi","commandcode","acp"))return NativeModelCompactLabel(display,nativeAgentName(model.harness),model.harness,"")
    return NativeModelCompactLabel(display)
}

private const val nativeDesktopModelPrefix="antigravity::desktop/"
private val nativeDesktopEffortSuffix=Regex("-(?:low|medium|high|xhigh|max)$",RegexOption.IGNORE_CASE)
private val nativeDesktopParentheticalEffort=Regex("\\s*\\((?:low|medium|high|xhigh|max)\\)\\s*$",RegexOption.IGNORE_CASE)
private val nativeDesktopTieredSuffix=Regex("-tiered$",RegexOption.IGNORE_CASE)
private val nativeDesktopVersionToken=Regex("^(gemini)(\\d+)(?=[a-z])")
private val nativeDesktopKeyNoise=Regex("[^a-z0-9]+")

private fun nativeDesktopBase(id:String):String?{
    val trimmed=id.trim()
    if(!trimmed.startsWith(nativeDesktopModelPrefix,true))return null
    var base=trimmed.substring(nativeDesktopModelPrefix.length)
    base=nativeDesktopParentheticalEffort.replace(base,"")
    base=nativeDesktopEffortSuffix.replace(base,"")
    base=nativeDesktopTieredSuffix.replace(base,"")
    base=nativeDesktopEffortSuffix.replace(base,"")
    return base.trim()
}

// AGY 桌面会话摘要的模型 id 与目录拼写可能不同：省略目录名里的版本号
// （gemini-helium 对 gemini-4-helium）、带内部 -tiered 后缀或等级后缀。身份键
// 保留通道前缀，只有同一桌面通道内才会折叠；CLI、ACP 与其他渠道保持原样。
internal fun nativeModelIdentityKey(id:String):String{
    val base=nativeDesktopBase(id)?:return id.trim()
    val compact=nativeDesktopKeyNoise.replace(base.lowercase(),"")
    return if(compact.isEmpty())id.trim() else nativeDesktopModelPrefix+compact
}

private fun nativeDesktopVersionFolded(key:String):String?{
    if(!key.startsWith(nativeDesktopModelPrefix))return null
    val compact=key.substring(nativeDesktopModelPrefix.length)
    val folded=nativeDesktopVersionToken.replace(compact,"$1")
    return if(folded!=compact) nativeDesktopModelPrefix+folded else null
}

internal fun nativeSameModelId(left:String,right:String):Boolean{
    if(left==right)return true
    if(left.isBlank()||right.isBlank())return false
    val a=nativeModelIdentityKey(left)
    val b=nativeModelIdentityKey(right)
    if(a==b)return true
    // 一侧带版本号、另一侧省略版本号时视为同一桌面模型；两个版本号不同的
    // 目录条目（gemini-3.8-flash 与 gemini-4-flash）不会因此合并。
    val fa=nativeDesktopVersionFolded(a)
    val fb=nativeDesktopVersionFolded(b)
    return fa!=null&&fb==null&&fa==b||fb!=null&&fa==null&&fb==a
}

internal fun nativeResolveModel(models:List<NativeModel>,target:String):NativeModel?{
    if(target.isBlank())return null
    models.firstOrNull{it.id==target}?.let{return it}
    val key=nativeModelIdentityKey(target)
    if(!key.startsWith(nativeDesktopModelPrefix))return null
    models.firstOrNull{nativeModelIdentityKey(it.id)==key}?.let{return it}
    return models.filter{nativeSameModelId(target,it.id)}.singleOrNull()
}

// 时间线切换记录按目录条目显示模型名：摘要内部 id 与目录 id 指向同一模型时
// 不再出现两种写法。
internal fun nativeModelEventLabel(modelId:String,models:List<NativeModel>,fallback:String=""):String{
    val resolved=if(modelId.isBlank())null else nativeResolveModel(models,modelId)
    return nativeCompactModelName(resolved?.id ?: modelId.ifBlank{fallback})
}
