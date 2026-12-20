package com.localcodex.control

import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.*
import org.commonmark.parser.Parser

private val tableParser=Parser.builder().extensions(listOf(TablesExtension.create())).build()
private val tableLineBreak=Regex("<br\\s*/?>",RegexOption.IGNORE_CASE)

/** Use the same GFM grammar as the Markdown renderer, including escaped pipes. */
internal fun nativeTableRows(source:String):List<List<String>>{
    val rows=mutableListOf<List<String>>()
    tableParser.parse(source).accept(object:AbstractVisitor(){
        override fun visit(node:CustomNode){
            if(node !is TableRow){visitChildren(node);return}
            val cells=mutableListOf<String>()
            var cell=node.firstChild
            while(cell!=null){
                if(cell is TableCell){
                    val content=StringBuilder()
                    cell.accept(object:AbstractVisitor(){
                        override fun visit(node:Text){content.append(node.literal)}
                        override fun visit(node:Code){content.append(node.literal)}
                        override fun visit(node:SoftLineBreak){content.append('\n')}
                        override fun visit(node:HardLineBreak){content.append('\n')}
                        override fun visit(node:HtmlInline){
                            if(tableLineBreak.matches(node.literal))content.append('\n')
                        }
                    })
                    cells.add(content.toString().trim())
                }
                cell=cell.next
            }
            rows.add(cells)
        }
    })
    return rows
}

internal fun nativeTableTsv(rows:List<List<String>>):String=rows.joinToString("\n"){row->
    row.joinToString("\t"){cell->cell.replace('\t',' ').replace('\n',' ').replace('\r',' ')}
}

internal data class NativeTableCellSegment(val text:String,val href:String?=null)
internal data class NativeParsedTable(val rows:List<List<String>>,val linkRows:List<List<List<NativeTableCellSegment>>>)

/** Parse table text and link segments in a single CommonMark AST pass. */
internal fun nativeParseTable(source:String):NativeParsedTable{
    val linkRows=nativeTableLinkRows(source)
    val rows=linkRows.map{row->row.map{cell->if(cell.isEmpty())"" else if(cell.size==1)cell[0].text else cell.joinToString(""){it.text}}}
    return NativeParsedTable(rows,linkRows)
}

/** Link destinations the plain-text extractor drops, kept per cell for rendering. */
internal fun nativeTableLinkRows(source:String):List<List<List<NativeTableCellSegment>>>{
    val rows=mutableListOf<List<List<NativeTableCellSegment>>>()
    tableParser.parse(source).accept(object:AbstractVisitor(){
        override fun visit(node:CustomNode){
            if(node !is TableRow){visitChildren(node);return}
            val cells=mutableListOf<List<NativeTableCellSegment>>()
            var cell=node.firstChild
            while(cell!=null){
                if(cell is TableCell){
                    val segments=mutableListOf<NativeTableCellSegment>()
                    fun append(text:String,href:String?){
                        if(text.isEmpty())return
                        val target=href?.takeIf{it.isNotBlank()}
                        val last=segments.lastOrNull()
                        if(last!=null&&last.href==target)segments[segments.lastIndex]=last.copy(text=last.text+text)
                        else segments.add(NativeTableCellSegment(text,target))
                    }
                    cell.accept(object:AbstractVisitor(){
                        val links=mutableListOf<String>()
                        fun current()=links.lastOrNull()
                        override fun visit(node:Link){links.add(node.destination);visitChildren(node);links.removeAt(links.lastIndex)}
                        override fun visit(node:Text){append(node.literal,current())}
                        override fun visit(node:Code){append(node.literal,current())}
                        override fun visit(node:SoftLineBreak){append("\n",current())}
                        override fun visit(node:HardLineBreak){append("\n",current())}
                        override fun visit(node:HtmlInline){
                            if(tableLineBreak.matches(node.literal))append("\n",current())
                        }
                    })
                    cells.add(nativeTrimTableCellSegments(segments))
                }
                cell=cell.next
            }
            rows.add(cells)
        }
    })
    return rows
}

private fun nativeTrimTableCellSegments(segments:List<NativeTableCellSegment>):List<NativeTableCellSegment>{
    val result=segments.toMutableList()
    while(result.isNotEmpty()){
        val first=result.first()
        val trimmed=first.text.trimStart()
        if(trimmed.isEmpty()){result.removeAt(0);continue}
        if(trimmed!=first.text)result[0]=first.copy(text=trimmed)
        break
    }
    while(result.isNotEmpty()){
        val last=result.last()
        val trimmed=last.text.trimEnd()
        if(trimmed.isEmpty()){result.removeAt(result.lastIndex);continue}
        if(trimmed!=last.text)result[result.lastIndex]=last.copy(text=trimmed)
        break
    }
    return result
}
