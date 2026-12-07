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
private val nativeModelSourcePrefix=Regex("^[\\p{L}\\p{N}][\\p{L}\\p{N}._ -]{0,23}\\s*(?:/|:|\u00B7)\\s*")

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
    // Hunyuan (hy4-*): the "hy" prefix is Hunyuan, not a bare initial.
    nativeModelBrand("Hunyuan","HY","hy","hy4"),
    nativeModelBrand("Nemotron","N","nvidia","nemotron"),
    nativeModelBrand("Moonshot","M","moonshot","moonshot"),
)

internal data class NativeModelCompactLabel(val text:String,val brand:String="",val iconKey:String="",val badge:String="")

private fun nativeModelBaseLabel(model:NativeModel):String {
    val raw=model.id.substringAfter("::")
    var label=model.shortName.ifBlank{model.name}.ifBlank{raw}.trim()
    // Remaining picker rows are the model itself. The assistant name belongs to
    // the header and provider group, never to every desktop model label.
    for(suffix in listOf(" · 桌面端"," · ACP"))label=label.removeSuffix(suffix).trim()
    label=label.removePrefix(nativeAgentName(model.harness)+" · ")
    for(provider in listOf(model.providerName,nativeModelProviderId(model)).filter{it.isNotBlank()}.distinct()){
        for(separator in listOf(" / ","/",": "," · ")){
            val prefix=provider+separator
            if(label.startsWith(prefix,true))label=label.substring(prefix.length).trim()
        }
    }
    return label
}

private fun nativeModelBrandAt(label:String):Pair<NativeModelBrand,Int>? {
    for(brand in nativeModelBrands){
        for(alias in brand.aliases){
            if(!label.startsWith(alias,true))continue
            val following=label.getOrNull(alias.length)
            if(following!=null&&!following.isWhitespace()&&!following.isDigit()&&following !in nativeModelSeparators)continue
            return brand to alias.length
        }
    }
    return null
}

private fun nativeModelBrandFromId(model:NativeModel):NativeModelBrand? {
    val raw=model.id.substringAfter("::")
    for(candidate in linkedSetOf(raw,raw.substringAfterLast('/'),raw.substringAfterLast("::"))){
        nativeModelBrandAt(candidate)?.let{return it.first}
    }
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

private fun nativeModelTextFromId(model:NativeModel,brand:NativeModelBrand):String {
    val raw=model.id.substringAfter("::")
    for(candidate in linkedSetOf(raw,raw.substringAfterLast('/'),raw.substringAfterLast("::"))){
        val at=nativeModelBrandAt(candidate) ?: continue
        if(at.first!==brand)continue
        val text=nativeModelRemainder(candidate.substring(at.second))
        if(text.isNotBlank())return text
    }
    return ""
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
        if(nested.second>=rest.length)return@repeat
        rest=rest.substring(nested.second).trimStart(*nativeModelSeparators)
    }
    val text=nativeFormatModelText(rest)
    val suffix=nativeModelAliasSuffix.find(text) ?: return text
    val left=suffix.groupValues[1].trim()
    var right=suffix.groupValues[2].trim()
    nativeModelBrandAt(right)?.let{brand->right=right.substring(brand.second).trimStart(*nativeModelSeparators)}
    val normalized={part:String->nativeModelWhitespace.replace(part.replace('-',' '),"").replace("·","").lowercase()}
    return if(normalized(left)==normalized(right))left else text
}

internal fun nativeModelDisplayName(model:NativeModel):String=nativeCompactModelName(nativeModelBaseLabel(model),model.harness)

// Formatting never changes the model ID or infers its execution route.
internal fun nativeCompactModelName(label:String,harness:String=""):String {
    val namespace=label.substringBefore("::")
    var name=if(label.contains("::")&&namespace in nativeHarnesses)label.substringAfter("::").trim() else label.trim()
    val brand=nativeModelBrandPrefix.find(name)
    if(brand==null&&!nativeModelFamilyPrefix.containsMatchIn(name))return name
    if(brand!=null&&brand.groupValues[1].lowercase()==nativeOwnModelBrands[harness])name=name.substring(brand.value.length).trimStart(*nativeModelSeparators)
    return nativeFormatModelText(name)
}

internal fun nativeCompactModelLabel(model:NativeModel):NativeModelCompactLabel {
    val base=nativeModelBaseLabel(model)
    nativeModelBrandAt(base)?.let{brand->
        val text=nativeModelRemainder(base.substring(brand.second))
        if(text.isNotBlank())return NativeModelCompactLabel(text,brand.first.name,brand.first.iconKey,brand.first.badge)
    }
    nativeModelBrandFromId(model)?.let{brand->
        var remainder=nativeModelSourceStripped(base)
        nativeModelBrandAt(remainder)?.let{at->if(at.first===brand)remainder=remainder.substring(at.second)}
        val text=nativeModelRemainder(remainder).ifBlank{nativeModelTextFromId(model,brand)}
        if(text.isNotBlank())return NativeModelCompactLabel(text,brand.name,brand.iconKey,brand.badge)
    }
    val label=nativeCompactModelName(base,model.harness)
    if(label.substringBefore(' ').lowercase() in nativeClaudeFamilies)return NativeModelCompactLabel(label,"Claude","claude","C")
    val mark=nativeHarnessBrand(model.harness)
    val text=nativeFormatModelText(nativeModelSourceStripped(label)).let{if(it=="\u9ED8\u8BA4\u6A21\u578B")"\u9ED8\u8BA4" else it}
    if(mark!=null)return NativeModelCompactLabel(text,mark.name,mark.iconKey,mark.badge)
    if(text.isNotBlank()&&model.harness in setOf("opencode","zcode","pi","commandcode","acp"))return NativeModelCompactLabel(text,nativeAgentName(model.harness),model.harness,"")
    return NativeModelCompactLabel(label)
}
