package com.localcodex.control

private val answerMetadataTag=Regex("</?(?:oai-mem-citation|citation_entries|rollout_ids)\\b",RegexOption.IGNORE_CASE)
private val answerMetadataBlock=Regex("(?ims)^[ \\t]*<(oai-mem-citation|citation_entries|rollout_ids)\\b[^>]*>.*?(?:</\\1\\s*>|\\z)")
private val answerMetadataClose=Regex("(?im)^[ \\t]*</(?:oai-mem-citation|citation_entries|rollout_ids)\\s*>[ \\t]*$")
private val answerFence=Regex("^ {0,3}(`{3,}|~{3,})(.*)$")
private val answerCitationEntries=Regex("(?is)<citation_entries\\b[^>]*>(.*?)(?:</citation_entries\\s*>|\\z)")
private val answerCitationEntry=Regex("([^\\n<>|]+?):(\\d+)(?:-(\\d+))?\\|note=\\[([^\\]\\n]*)\\]")
private const val browserCompletePrefix="::browser-complete{"
private val browserCompleteDirective=Regex("::browser-complete\\{((?:[^\"{}]|\"(?:\\\\.|[^\"\\\\])*\")*)\\}")
private val browserCompleteAttribute=Regex("([a-zA-Z_][\\w-]*)\\s*=\\s*\"((?:\\\\.|[^\"\\\\])*)\"")
private val browserCompleteEscape=Regex("\\\\([\"\\\\])")

internal data class NativeMemoryReference(val source:String,val lines:String,val note:String)
internal data class NativeAnswerContent(val text:String,val hasMemoryReferences:Boolean=false,val memoryReferences:List<NativeMemoryReference> = emptyList())

internal fun nativeAnswerText(source:String):String=nativeAnswerContent(source).text

/** Keep reference provenance separate from prose and preserve literal fenced examples. */
internal fun nativeAnswerContent(source:String):NativeAnswerContent {
    val displaySource=nativeBrowserCompleteText(nativeFileCitationMarkdown(source))
    if(!displaySource.contains('<')||!answerMetadataTag.containsMatchIn(displaySource))return NativeAnswerContent(displaySource)
    val output=StringBuilder()
    val prose=StringBuilder()
    var marker:Char?=null
    var markerLength=0
    var hasMemoryReferences=false
    val memoryReferences=mutableListOf<NativeMemoryReference>()
    fun flush(){
        var cleaned=prose.toString()
        do{
            val previous=cleaned
            cleaned=answerMetadataBlock.replace(cleaned){block->
                hasMemoryReferences=true
                answerCitationEntries.findAll(block.value).forEach{entries->
                    answerCitationEntry.findAll(entries.groupValues[1]).forEach{entry->
                        val start=entry.groupValues[2]
                        val end=entry.groupValues[3].ifBlank{start}
                        memoryReferences.add(NativeMemoryReference(entry.groupValues[1].trim(),if(start==end)start else "$start–$end",entry.groupValues[4].trim()))
                    }
                }
                ""
            }
        }while(cleaned!=previous)
        output.append(answerMetadataClose.replace(cleaned,""));prose.setLength(0)
    }
    displaySource.splitToSequence('\n').forEach { line ->
        val fence=answerFence.matchEntire(line)
        if(marker==null&&fence!=null){
            flush();marker=fence.groupValues[1].first();markerLength=fence.groupValues[1].length
            output.append(line).append('\n')
        }else if(marker!=null){
            output.append(line).append('\n')
            if(fence!=null&&fence.groupValues[1].first()==marker&&fence.groupValues[1].length>=markerLength&&fence.groupValues[2].isBlank())marker=null
        }else prose.append(line).append('\n')
    }
    flush()
    return NativeAnswerContent(output.toString().trimEnd(),hasMemoryReferences,memoryReferences.distinct())
}

/** Turn browser-complete directives into their readable titles, keeping code examples and literal text intact. */
private fun nativeBrowserCompleteText(source:String):String{
    if(!source.contains(browserCompletePrefix))return source
    val output=StringBuilder(source.length)
    var index=0
    var fence:Char?=null
    var fenceLength=0
    while(index<source.length){
        if(index==0||source[index-1]=='\n'){
            val end=source.indexOf('\n',index).let{if(it<0)source.length else it}
            val line=source.substring(index,end)
            val marker=answerFence.matchEntire(line)
            if(fence!=null||marker!=null||line.startsWith("    ")||line.startsWith('\t')){
                if(fence==null&&marker!=null){fence=marker.groupValues[1][0];fenceLength=marker.groupValues[1].length}
                else if(marker!=null&&marker.groupValues[1][0]==fence&&marker.groupValues[1].length>=fenceLength&&marker.groupValues[2].isBlank())fence=null
                val next=if(end<source.length)end+1 else end
                output.append(source,index,next);index=next;continue
            }
        }
        if(source[index]=='\\'&&index+1<source.length){
            output.append(source,index,index+2);index+=2;continue
        }
        if(source[index]=='`'){
            var end=index+1
            while(end<source.length&&source[end]=='`')end++
            val delimiter=source.substring(index,end)
            var close=source.indexOf(delimiter,end)
            while(close>=0&&((close>0&&source[close-1]=='`')||source.getOrNull(close+delimiter.length)=='`'))close=source.indexOf(delimiter,close+delimiter.length)
            val next=if(close<0)end else close+delimiter.length
            output.append(source,index,next);index=next;continue
        }
        if(source.startsWith(browserCompletePrefix,index)){
            val match=browserCompleteDirective.matchAt(source,index)
            if(match!=null){
                val title=browserCompleteAttribute.findAll(match.groupValues[1]).firstOrNull{it.groupValues[1].equals("title",true)}?.let{browserCompleteEscape.replace(it.groupValues[2],"$1")}
                if(!title.isNullOrBlank()){
                    output.append(title);index=match.range.last+1;continue
                }
                output.append(source,index,match.range.last+1);index=match.range.last+1;continue
            }
        }
        output.append(source[index++])
    }
    return output.toString()
}
