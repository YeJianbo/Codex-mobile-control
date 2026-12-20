package com.localcodex.control

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Request owner for one local-console call: the client and generation that
 * started it. [current] re-checks both, so a reconnect or a newer call cannot
 * publish its result into the replacement page. */
internal class NativeLocalConsoleConnection(val api:GatewayClient,val current:()->Boolean)

/** Statistics, catalog info and catalog actions for the Local Console page.
 * The controller owns its tickets and jobs; the ViewModel keeps the state
 * object so the screen still renders one snapshot. */
internal class NativeLocalConsoleController(
    private val scope:CoroutineScope,
    private val state:()->NativeState,
    private val write:((NativeState)->NativeState)->Unit,
    private val connection:()->NativeLocalConsoleConnection?,
    private val selection:()->Int,
    private val modelRevision:()->Int,
    private val errorText:(Exception)->String,
    private val refreshCatalog:(String?)->Job?,
){
    private var infoJob:Job?=null
    private var statisticsJob:Job?=null
    private var actionJob:Job?=null
    private var infoTicket=0
    private var statisticsTicket=0
    private var statisticsRequest:String?=null
    private val statisticsCache=linkedMapOf<String,ConsoleStatistics>()

    fun load(source:String=state().localConsole.source,range:String=state().localConsole.range,pricing:String=state().localConsole.pricing,includeInfo:Boolean=true){
        if(!state().connected)return
        if(source !in consoleSources||range !in consoleRanges||pricing !in consolePricing)return
        val owner=connection()?:return
        val requestKey="$source:$range:${if(source=="codex")pricing else ""}"
        if(statisticsJob?.isActive==true&&statisticsRequest==requestKey){if(includeInfo)loadInfo();return}
        val ticket=++statisticsTicket
        statisticsJob?.cancel()
        statisticsRequest=requestKey
        val previous=state().localConsole
        // Pricing changes only the amounts; keep the token/chart layout while its first request loads.
        val retained=statisticsCache[requestKey]?:previous.statistics?.takeIf{it.source==source&&it.range==range}
        write{it.copy(localConsole=previous.copy(source=source,range=range,pricing=pricing,statistics=retained,statisticsLoading=true,statisticsError="",actionMessage=if(previous.source==source&&previous.range==range&&previous.pricing==pricing)previous.actionMessage else ""))}
        statisticsJob=scope.launch {
            try{
                val result=withContext(Dispatchers.IO){owner.api.localConsoleStatisticsAsync(source,range,pricing)}
                if(owner.current()&&ticket==statisticsTicket){
                    statisticsCache.remove(requestKey);statisticsCache[requestKey]=result
                    if(statisticsCache.size>8)statisticsCache.remove(statisticsCache.keys.first())
                    write{it.copy(localConsole=it.localConsole.copy(statistics=result,statisticsLoading=false))}
                }
            }catch(e:CancellationException){throw e}
            catch(e:Exception){if(owner.current()&&ticket==statisticsTicket)write{it.copy(localConsole=it.localConsole.copy(statisticsLoading=false,statisticsError=errorText(e)))}}
        }
        if(includeInfo)loadInfo()
    }

    fun loadInfo(){
        if(!state().connected||state().localConsole.busyAction.isNotBlank())return
        if(infoJob?.isActive==true)return
        val owner=connection()?:return;val ticket=++infoTicket
        infoJob?.cancel();write{it.copy(localConsole=it.localConsole.copy(infoLoading=true,infoError=""))}
        infoJob=scope.launch {
            try{
                val info=withContext(Dispatchers.IO){owner.api.localConsoleInfoAsync()}
                if(owner.current()&&ticket==infoTicket)write{it.copy(localConsole=it.localConsole.copy(info=info,infoLoading=false))}
            }catch(e:CancellationException){throw e}
            catch(e:Exception){if(owner.current()&&ticket==infoTicket)write{it.copy(localConsole=it.localConsole.copy(infoLoading=false,infoError=errorText(e)))}}
        }
    }

    fun action(action:String,id:String?=null,enabled:Boolean?=null){
        if(!state().connected||state().localConsole.busyAction.isNotBlank())return
        val owner=connection()?:return
        val chosenSelection=selection();val chosenRevision=modelRevision()
        val modelAction=action=="toggle"||action=="default"
        val target=if(modelAction)id.orEmpty() else ""
        var completed=false
        infoTicket++;infoJob?.cancel()
        write{it.copy(localConsole=it.localConsole.copy(busyAction=action,infoLoading=false,infoError="",actionMessage="",pendingModelId=target,feedbackModelId="",feedbackText="",feedbackError=false))}
        actionJob=scope.launch {
            try{
                val info=withContext(Dispatchers.IO){owner.api.localConsoleAction(action,id,enabled)}
                if(!owner.current())return@launch
                val message=when(action){"refresh"->if(info.catalog.added.isEmpty())"官方模型已检查，${if(info.catalog.changed)"目录信息已更新" else "暂无新增模型"}" else "已更新模型目录，新增 ${info.catalog.added.size} 个模型";"rebuild"->"模型目录已重建";"toggle"->if(enabled==true)"模型已启用" else "模型已隐藏";"default"->"电脑默认模型已更新";else->"已开始更新统计索引"}
                completed=true
                write{it.copy(localConsole=it.localConsole.copy(info=info,busyAction="",pendingModelId="",actionMessage=message,feedbackModelId=target,feedbackText=message,feedbackError=false))}
                if(action=="index")load(includeInfo=false)
                else {
                    val defaultModel=info.model.takeIf{action=="default"&&selection()==chosenSelection&&modelRevision()==chosenRevision}
                    refreshCatalog(defaultModel)?.join()
                    if(owner.current()&&state().backendStatusError.isNotBlank())
                        write{it.copy(localConsole=it.localConsole.copy(infoError="操作已完成，模型目录未全部更新，可重新读取。"))}
                }
            }catch(e:CancellationException){throw e}
            catch(e:Exception){if(owner.current()){
                val error=errorText(e)
                write{it.copy(localConsole=it.localConsole.copy(busyAction="",pendingModelId="",infoError=error,
                    feedbackModelId=if(modelAction&&!completed)target else it.localConsole.feedbackModelId,
                    feedbackText=if(modelAction&&!completed)error else it.localConsole.feedbackText,
                    feedbackError=if(modelAction&&!completed)true else it.localConsole.feedbackError))}
            }}
        }
    }

    fun reset(){
        infoTicket++;statisticsTicket++
        infoJob?.cancel();statisticsJob?.cancel();actionJob?.cancel()
        infoJob=null;statisticsJob=null;actionJob=null
        statisticsRequest=null;statisticsCache.clear()
        write{it.copy(localConsole=LocalConsoleUiState(source=it.localConsole.source,range=it.localConsole.range,pricing=it.localConsole.pricing))}
    }
}

private val consoleSources=listOf("codex","agy","claude","zcode","grok","hermes","deepseek","opencode")
private val consoleRanges=listOf("today","week","month","year")
private val consolePricing=listOf("codex","api")
