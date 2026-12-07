package com.localcodex.control

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class NativeAccountsState(val service:String="",val data:JSONObject?=null,val loading:Boolean=false,val busy:String="",val switchingKey:String="",val error:String="",val message:String="",val confirmation:JSONObject?=null,val result:JSONObject?=null)

internal data class NativeAccountConnection(val api:GatewayClient,val current:()->Boolean)

internal class NativeAccountsController(
    private val scope:CoroutineScope,
    private val connection:()->NativeAccountConnection?,
    private val errorText:(Exception)->String,
    private val onChanged:(String,String)->Unit={_,_->},
){
    var state by mutableStateOf(NativeAccountsState());private set
    private var job:Job?=null
    private var revision=0L

    fun load(service:String){
        if(state.busy.isNotBlank())return
        val owner=connection()?:return
        job?.cancel();val ticket=++revision
        state=if(state.service==service)state.copy(loading=true,error="",message="",confirmation=null,result=null) else NativeAccountsState(service=service,loading=true)
        job=scope.launch{
            fun current()=owner.current()&&ticket==revision
            try{
                val result=owner.api.accountsAsync(service)
                if(current())state=state.copy(data=result,loading=false)
            }catch(e:CancellationException){throw e}catch(e:Exception){if(current())state=state.copy(loading=false,error=errorText(e))}
        }
    }

    fun cancelRead(service:String){
        // A submitted account action owns its completion even when its page is left.
        if(state.service!=service||state.busy.isNotBlank())return
        revision++;job?.cancel();job=null
        state=state.copy(loading=false,confirmation=null)
    }

    fun action(service:String,action:String,body:JSONObject){
        val owner=connection()?:return
        if(state.busy.isNotBlank())return
        job?.cancel();val ticket=++revision
        state=state.copy(busy=action,switchingKey="",error="",message="",confirmation=null,result=null)
        job=scope.launch{
            fun current()=owner.current()&&ticket==revision
            try{
                val result=withContext(Dispatchers.IO){owner.api.accountAction(service,action,body)}
                if(!current())return@launch
                when{
                    action=="switch-preview"->state=state.copy(busy="",confirmation=result)
                    action in readActions->state=state.copy(busy="",result=result,message=result.optString("message").ifBlank{when(action){"test"->"连接检查完成";"models","discover-models"->"模型列表已获取";"routing-preview"->"预览已获取";else->"已读取"}})
                    else->{
                        state=state.copy(busy="",message=result.optString("message").ifBlank{"已保存"},result=result)
                        onChanged(service,action)
                        try{
                            val data=owner.api.accountsAsync(service)
                            if(current())state=state.copy(data=data)
                        }catch(e:CancellationException){throw e}catch(e:Exception){if(current())state=state.copy(error="操作已完成，刷新失败：${errorText(e)}")}
                    }
                }
            }catch(e:CancellationException){throw e}catch(e:Exception){if(current())state=state.copy(busy="",error=errorText(e))}
        }
    }

    fun quickSwitch(service:String,body:JSONObject,itemKey:String=""){
        val owner=connection()?:return
        if(state.busy.isNotBlank())return
        job?.cancel();val ticket=++revision
        state=state.copy(busy="quick-switch",switchingKey=itemKey,error="",message="",confirmation=null,result=null)
        job=scope.launch{
            fun current()=owner.current()&&ticket==revision
            try{
                val preview=withContext(Dispatchers.IO){owner.api.accountAction(service,"switch-preview",body)}
                if(!current())return@launch
                val allowed=preview.optBoolean("canSwitch",false)&&!preview.optBoolean("blocked")&&preview.optString("planId").isNotBlank()
                if(!allowed){
                    val reason=preview.optString("message").ifBlank{"当前有任务正在运行，请结束后再切换账号。"}
                    state=state.copy(busy="",switchingKey="",error=reason)
                    return@launch
                }
                val switchPayload=JSONObject(body.toString()).put("planId",preview.optString("planId"))
                if(preview.optString("id").isNotBlank()&&!switchPayload.has("id"))switchPayload.put("id",preview.optString("id"))
                if(preview.optString("accountId").isNotBlank()&&!switchPayload.has("accountId"))switchPayload.put("accountId",preview.optString("accountId"))
                if(preview.optString("target").isNotBlank()&&!switchPayload.has("target"))switchPayload.put("target",preview.optString("target"))
                val result=withContext(Dispatchers.IO){owner.api.accountAction(service,"switch",switchPayload)}
                if(!current())return@launch
                state=state.copy(busy="",switchingKey="",message=result.optString("message").ifBlank{"已切换账号"},result=result)
                onChanged(service,"quick-switch")
                try{
                    val data=owner.api.accountsAsync(service)
                    if(current())state=state.copy(data=data)
                }catch(e:CancellationException){throw e}catch(e:Exception){if(current())state=state.copy(error="账号已切换，刷新列表失败：${errorText(e)}")}
            }catch(e:CancellationException){throw e}catch(e:Exception){if(current())state=state.copy(busy="",switchingKey="",error=errorText(e))}
        }
    }

    fun dismissConfirmation(){state=state.copy(confirmation=null)}
    fun reset(){revision++;job?.cancel();job=null;state=NativeAccountsState()}

    private companion object{
        val readActions=setOf("models","test","read","discover-models","routing-preview","profile","test-model","history","oauth-status","oauth-start","oauth-cancel")
    }
}
