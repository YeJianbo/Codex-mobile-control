package com.localcodex.control

/* 模型 ID 模糊搜索：与网关 Web 聊天端 custom-controls.js、模型配置页
 * model-config/render.js 的匹配算法保持同一语义。忽略大小写与空格、
 * 连字符、下划线、点号（`glm53` 命中 `GLM-5.3-Flash`）；多关键词按 AND
 * 组合；打分 完整ID > 前缀 > 包含 > 供应商 > ID子序列，保证排序稳定。 */

internal fun normalizeModelKey(text:String):String=text.lowercase().replace(Regex("[\\s_\\-.]+"),"")

internal fun isModelSubsequence(needle:String,haystack:String):Boolean{
    var at=0
    for(ch in haystack){
        if(at<needle.length&&ch==needle[at])at++
        if(at>=needle.length)return true
    }
    return at>=needle.length
}

/** 返回相关度分数；-1 表示至少一个关键词在所有字段都未命中。查询为空返回 0（全部保留）。 */
internal fun fuzzyModelScore(query:String,id:String,name:String,provider:String):Int{
    val terms=query.trim().split(Regex("\\s+")).map(::normalizeModelKey).filter{it.isNotEmpty()}
    if(terms.isEmpty())return 0
    val idKey=normalizeModelKey(id)
    val nameKey=normalizeModelKey(name)
    val providerKey=normalizeModelKey(provider)
    var total=0
    for(term in terms){
        var best=-1
        when{
            idKey==term->best=1000
            idKey.startsWith(term)->best=800
            idKey.contains(term)->best=600
        }
        when{
            nameKey==term->best=maxOf(best,900)
            nameKey.startsWith(term)->best=maxOf(best,700)
            nameKey.contains(term)->best=maxOf(best,500)
        }
        if(best<0&&providerKey.isNotEmpty()&&providerKey.contains(term))best=300
        if(best<0&&isModelSubsequence(term,idKey))best=200
        if(best<0)return -1
        total+=best
    }
    return total
}
