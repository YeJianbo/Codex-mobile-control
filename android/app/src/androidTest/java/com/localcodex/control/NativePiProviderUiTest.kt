package com.localcodex.control

import androidx.activity.ComponentActivity
import androidx.compose.material.*
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.MutableState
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
import java.util.concurrent.atomic.AtomicInteger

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
    /** The real screen owns the editor state, so the fixture mirrors it instead of pinning null. */
    private lateinit var editorState:MutableState<PiProviderDraft?>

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
        editOn("ecnu")
        ui.onNodeWithTag("savePiProvider").assertExists()
        // The id addresses the entry in models.json, so the field keeps it but
        // stays read-only; the endpoint and catalog come prefilled.
        ui.onNodeWithText("ecnu").assertIsNotEnabled()
        ui.runOnIdle{
            val draft=editorState.value
            assertNotNull(draft)
            assertEquals("ecnu",draft?.originalId)
            assertEquals("https://chat.ecnu.edu.cn/api/v1",draft?.baseUrl)
            assertEquals("openai-completions",draft?.api)
            assertEquals("PI_ECNU_API_KEY",draft?.credentialRef)
            assertEquals(listOf("ecnu-max","ecnu-plus"),draft?.models?.map{it.id})
            // Catalog details survive the row-to-draft mapping, including the
            // image input flag the list row itself does not render.
            with(draft!!.models.first()){
                assertEquals("262144",contextWindow)
                assertTrue(reasoning)
                assertTrue(image)
            }
        }
    }

    @Test fun savingANewProviderEmitsTheWholeCatalog(){
        render(PiProviderLoad(data=twoProviders),connected=true)
        ui.onNodeWithTag("addPiProvider").performScrollTo().performClick()
        ui.onNodeWithTag("savePiProvider").performScrollTo().performClick()
        // An empty form must not reach the gateway.
        assertTrue(saved.isEmpty())
        ui.onNodeWithText("请填写供应商标识").performScrollTo().assertIsDisplayed()

        // The fields carry no tags; traversal order follows the form: id, name,
        // endpoint, key, then the single model's id, name, context and output.
        type(0,"mistral")
        type(2,"https://api.mistral.ai/v1")
        type(3,"sk-test")
        type(4,"mistral-large")
        type(5,"Mistral Large")
        type(6,"131072")
        type(7,"8192")
        ui.onNodeWithTag("savePiProvider").performScrollTo().performClick()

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
        copyOn("ecnu")
        ui.onNodeWithTag("savePiProvider").assertExists()
        // A copy keeps the endpoint and catalog but must not reuse the id: the id
        // is the key in models.json, so saving under it would overwrite the original.
        ui.runOnIdle{
            val draft=editorState.value
            assertNotNull(draft)
            assertEquals("",draft?.id)
            assertEquals("",draft?.originalId)
            assertEquals("https://chat.ecnu.edu.cn/api/v1",draft?.baseUrl)
            assertEquals(listOf("ecnu-max","ecnu-plus"),draft?.models?.map{it.id})
        }
    }

    @Test fun backFromTheEditorReturnsToTheListBeforeLeavingTheScreen(){
        val backs=AtomicInteger()
        render(PiProviderLoad(data=twoProviders),connected=true){backs.incrementAndGet()}
        editOn("ecnu")
        ui.onNodeWithTag("savePiProvider").assertExists()
        // Toolbar back closes only the editor and leaves the list in place.
        ui.onNodeWithContentDescription("返回").performClick()
        ui.onNodeWithTag("savePiProvider").assertDoesNotExist()
        ui.onNodeWithTag("addPiProvider").assertExists()
        ui.runOnIdle{assertEquals(0,backs.get());assertNull(editorState.value)}
        // System back takes the same level dispatch, not the screen's outer exit.
        editOn("opencode")
        ui.onNodeWithTag("savePiProvider").assertExists()
        ui.runOnUiThread{ui.activity.onBackPressedDispatcher.onBackPressed()}
        ui.onNodeWithTag("savePiProvider").assertDoesNotExist()
        ui.onNodeWithTag("addPiProvider").assertExists()
        ui.runOnIdle{assertEquals(0,backs.get());assertNull(editorState.value)}
        // Only the list level leaves the screen.
        ui.onNodeWithContentDescription("返回").performClick()
        ui.runOnIdle{assertEquals(1,backs.get())}
    }

    /** Both cards carry 编辑/复制, so the card tag has to scope the click. */
    private fun editOn(id:String){
        ui.onNode(hasText("编辑") and hasAnyAncestor(hasTestTag("piProvider:$id"))).performScrollTo().performClick()
    }

    private fun copyOn(id:String){
        ui.onNode(hasText("复制") and hasAnyAncestor(hasTestTag("piProvider:$id"))).performScrollTo().performClick()
    }

    /** Index into the visible editor fields; each one needs to be on screen first. */
    private fun type(index:Int,text:String){
        val field=ui.onAllNodes(hasSetTextAction())[index]
        field.performScrollTo().performTextInput(text)
    }

    private fun render(state:PiProviderLoad,connected:Boolean,onBack:()->Unit={}){
        val load=mutableStateOf(state)
        val editor=mutableStateOf<PiProviderDraft?>(null)
        editorState=editor
        ui.setContent{
            MaterialTheme(colors=lightColors(
                primary=AppColor.LightPrimary,background=AppColor.LightBackground,
                surface=AppColor.LightSurface,onSurface=AppColor.LightOnSurface,
            )){
                CompositionLocalProvider(LocalManagementPageActive provides true){
                    NativePiProviderContent(
                        load.value,connected,editor.value,onBack,
                        {},
                        {editor.value=it},
                        {},
                        {saved.add(it);load.value=PiProviderLoad(data=twoProviders,message="Pi 供应商已保存")},
                    )
                }
            }
        }
    }
}
