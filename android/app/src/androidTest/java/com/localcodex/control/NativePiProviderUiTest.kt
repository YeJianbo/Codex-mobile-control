package com.localcodex.control

import androidx.activity.ComponentActivity
import androidx.compose.material.*
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The Pi provider screen is the only place a user can change what Pi sessions
 * talk to, and the phone cannot reach ~/.pi/agent/models.json by hand. These
 * fixtures drive the real composables with a fake gateway so the screen's
 * rendering and the request it emits are both checked without a live machine.
 */
@RunWith(AndroidJUnit4::class)
class NativePiProviderUiTest {
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()
    private val saved=CopyOnWriteArrayList<PiProviderDraft>()
    private val removed=CopyOnWriteArrayList<String>()
    private var refreshed=0

    private val twoProviders=JSONObject().put("providers",JSONArray().apply{
        put(JSONObject()
            .put("id","ecnu").put("name","ECNU").put("baseUrl","https://chat.ecnu.edu.cn/api/v1")
            .put("api","openai-completions").put("credentialRef","PI_ECNU_API_KEY")
            .put("compat",JSONObject().put("maxTokensField","max_tokens"))
            .put("models",JSONArray().apply{
                put(JSONObject().put("id","ecnu-max").put("name","ECNU Max").put("contextWindow",262144)
                    .put("reasoning",true).put("input",JSONArray().put("text").put("image")))
                put(JSONObject().put("id","ecnu-plus").put("name","ECNU Plus").put("input",JSONArray().put("text")))
            }))
        put(JSONObject()
            .put("id","opencode").put("name","OpenCode").put("baseUrl","https://opencode.ai/api")
            .put("api","anthropic-messages")
            .put("models",JSONArray().put(JSONObject().put("id","oc-1").put("name","OC 1"))))
    })

    @Test fun providerListShowsCatalogAndCredentialReference(){
        render(PiProviderLoad(data=twoProviders),connected=true)
        ui.onNodeWithTag("piProviderManagement").assertIsDisplayed()
        ui.onNodeWithTag("piProvider:ecnu").assertIsDisplayed().performScrollTo()
        ui.onNodeWithTag("piProvider:opencode").assertIsDisplayed().performScrollTo()
        // A provider's identity, protocol and endpoint all have to be readable
        // from the card; the credential is shown as a reference, never a value.
        ui.onNodeWithText("ecnu · openai-completions").assertIsDisplayed()
        ui.onNodeWithText("https://chat.ecnu.edu.cn/api/v1").assertIsDisplayed()
        ui.onNodeWithText("凭据：PI_ECNU_API_KEY").assertIsDisplayed()
        ui.onNodeWithText("已套用端点兼容设置").assertIsDisplayed()
        ui.onNodeWithText("2 个模型").assertIsDisplayed()
        ui.onNodeWithText("· ECNU Max · 262144 上下文 · 推理").assertIsDisplayed()
        ui.onNodeWithText("· OC 1").performScrollTo().assertIsDisplayed()
    }

    @Test fun disconnectedMachineExplainsWhyNothingCanBeEdited(){
        render(PiProviderLoad(),connected=false)
        ui.onNodeWithText("连接电脑后管理 Pi 供应商").assertIsDisplayed()
        ui.onNodeWithTag("addPiProvider").assertIsNotEnabled()
    }

    @Test fun editingAProviderKeepsIdentityAndPrefillsItsModels(){
        render(PiProviderLoad(data=twoProviders),connected=true)
        ui.onNodeWithTag("piProvider:ecnu").performScrollTo()
        ui.onNodeWithText("编辑").performClick()
        ui.onNodeWithTag("savePiProvider").assertIsDisplayed()
        // The id addresses the entry in models.json, so it must not be editable
        // after the fact; the endpoint and the catalog are what change.
        ui.onNodeWithText("供应商标识（用于 pi::标识/模型）").assertIsDisplayed()
        ui.onNodeWithText("ecnu").assertIsNotEnabled()
        ui.onNodeWithText("https://chat.ecnu.edu.cn/api/v1").assertIsDisplayed()
        ui.onNodeWithText("ECNU Max").assertIsDisplayed()
        ui.onNodeWithText("API Key（留空沿用 PI_ECNU_API_KEY）").assertIsDisplayed()
    }

    @Test fun savingANewProviderEmitsTheWholeCatalog(){
        render(PiProviderLoad(data=twoProviders),connected=true)
        ui.onNodeWithTag("addPiProvider").performScrollTo().performClick()
        ui.onNodeWithTag("savePiProvider").performClick()
        // An empty form must not reach the gateway.
        assertTrue(saved.isEmpty())
        ui.onNodeWithText("请填写供应商标识").assertIsDisplayed()

        ui.onNodeWithText("供应商标识（用于 pi::标识/模型）").performTextInput("mistral")
        ui.onNodeWithText("接口地址").performTextInput("https://api.mistral.ai/v1")
        ui.onNodeWithText("API Key（留空沿用现有）").performTextInput("sk-test")
        ui.onNodeWithText("模型 id").performTextInput("mistral-large")
        ui.onNodeWithText("显示名称（可选）").performTextInput("Mistral Large")
        ui.onNodeWithText("上下文窗口").performTextInput("131072")
        ui.onNodeWithText("最大输出").performTextInput("8192")
        ui.onNodeWithText("支持推理").performScrollTo()
        ui.onNodeWithText("保存").performScrollTo().performClick()

        assertEquals(1,saved.size)
        val draft=saved.single()
        assertEquals("mistral",draft.id)
        assertEquals("https://api.mistral.ai/v1",draft.baseUrl)
        assertEquals("openai-completions",draft.api)
        assertEquals("sk-test",draft.apiKey)
        val model=draft.models.single()
        assertEquals("mistral-large",model.id)
        assertEquals("Mistral Large",model.name)
        assertEquals("131072",model.contextWindow)
        assertEquals("8192",model.maxTokens)
    }

    @Test fun duplicatingAProviderStartsACopyWithAFreeIdentity(){
        render(PiProviderLoad(data=twoProviders),connected=true)
        ui.onNodeWithTag("piProvider:ecnu").performScrollTo()
        ui.onNodeWithText("复制").performClick()
        ui.onNodeWithTag("savePiProvider").assertIsDisplayed()
        // A copy keeps the endpoint and catalog but must not reuse the id: the id
        // is the key in models.json, so saving under it would overwrite the original.
        ui.onNodeWithText("ecnu").assertIsEnabled()
        ui.onNodeWithText("https://chat.ecnu.edu.cn/api/v1").assertIsDisplayed()
        ui.onNodeWithText("ECNU Max").assertIsDisplayed()
    }

    private fun render(state:PiProviderLoad,connected:Boolean){
        val load=mutableStateOf(state)
        ui.setContent{
            MaterialTheme(colors=lightColors(
                primary=AppColor.LightPrimary,background=AppColor.LightBackground,
                surface=AppColor.LightSurface,onSurface=AppColor.LightOnSurface,
            )){
                NativePiProviderContent(
                    load.value,connected,null,{},
                    {refreshed++},
                    {},
                    {},
                    {saved.add(it);load.value=PiProviderLoad(data=twoProviders,message="Pi 供应商已保存")},
                )
            }
        }
    }
}
