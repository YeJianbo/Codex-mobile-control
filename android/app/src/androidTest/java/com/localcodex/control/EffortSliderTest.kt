package com.localcodex.control

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material.MaterialTheme
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class EffortSliderTest {
    @get:Rule val ui=createAndroidComposeRule<ComponentActivity>()

    @Test fun descendingProviderEffortsDragCommitsOnReleaseAndCancelRestoresSelection() {
        val selected=mutableStateOf("low")
        val changes=mutableListOf<String>()
        ui.setContent { MaterialTheme { Column {
            EffortSlider(listOf("xhigh","high","medium","low"),selected.value,{selected.value=it;changes.add(it)})
        } } }
        val slider=ui.onNodeWithTag("effortSlider")
        slider.performTouchInput { down(Offset(width*0.1f,centerY)); moveTo(Offset(width*0.9f,centerY)) }
        ui.onNodeWithText("思考强度 · 极高").assertExists()
        ui.runOnIdle { assertTrue(changes.isEmpty()) }
        slider.performTouchInput { up() }
        ui.runOnIdle { assertEquals(listOf("xhigh"),changes) }
        slider.performTouchInput { down(Offset(width*0.9f,centerY)); moveTo(Offset(width*0.1f,centerY)) }
        ui.onNodeWithText("思考强度 · 低").assertExists()
        slider.performTouchInput { cancel() }
        ui.onNodeWithText("思考强度 · 极高").assertExists()
        ui.runOnIdle { assertEquals(listOf("xhigh"),changes) }
        slider.performTouchInput { click(Offset(width*0.35f,centerY)) }
        ui.onNodeWithText("思考强度 · 中").assertExists()
        ui.runOnIdle { assertEquals(listOf("xhigh","medium"),changes) }
    }

    // Fixtures mirror the tiers the gateway currently reports for the online Pi models
    // (cross_harness_models), so committed effort values stay the real ones.
    private fun piEcnuMaxModel()=NativeModel("pi::ecnu/ecnu-max","Pi · ecnu / ecnu-max",
        listOf("off","low","high","max"),"high")
    private fun piEcnuPlusModel()=NativeModel("pi::ecnu/ecnu-plus","Pi · ecnu / ecnu-plus",
        listOf("off","low","medium","xhigh"),"medium")
    private fun piToggleModel()=NativeModel("pi::opencode/mimo-v2.6-flash","Pi · opencode / mimo-v2.6-flash",
        listOf("off","medium"),"medium")
    private fun gptUltraModel()=NativeModel("gpt-6.1-sol","GPT-6.1-Sol",
        listOf("low","medium","high","xhigh","ultra"),"high")

    private fun controlsFixture(model:NativeModel,effort:MutableState<String>){
        ui.setContent { MaterialTheme { Column(Modifier.width(320.dp).testTag("effortFixture")) {
            NativeModelControls(listOf(model),model,effort.value,null,false,false,false,{},{},{effort.value=it},{},{} )
        } } }
    }

    private fun darkControlsFixture(model:NativeModel,effort:MutableState<String>){
        val resolved=NativeBuiltinThemes.standard.resolve(true)
        ui.setContent { NativeThemeProvider(resolved,resolved.palette.material(true)){
            Box(Modifier.fillMaxSize().background(resolved.palette.background)){
                Column(Modifier.width(320.dp).testTag("effortFixture")) {
                    NativeModelControls(listOf(model),model,effort.value,null,false,false,false,{},{},{effort.value=it},{},{} )
                }
            }
        } }
    }

    private fun capture(name:String){
        ui.waitForIdle()
        val instrumentation=InstrumentationRegistry.getInstrumentation()
        val directory=InstrumentationRegistry.getArguments().getString("additionalTestOutputDir")?.let(::File)
            ?:instrumentation.targetContext.getExternalFilesDir(null)!!
        directory.mkdirs()
        val file=File(directory,name)
        val bitmap=ui.onNodeWithTag("effortFixture").captureToImage().asAndroidBitmap()
        file.outputStream().use{bitmap.compress(Bitmap.CompressFormat.PNG,100,it)}
    }

    private fun sliderAt(fraction:Float){
        ui.onNodeWithTag("effortSlider").performTouchInput{ click(Offset(width*fraction,centerY)) }
    }

    private fun badge()=ui.onNodeWithTag("selectedEffort",useUnmergedTree=true)

    @Test fun piEcnuMaxRealTiersKeepBadgeAndGlowOnlyAtMax(){
        val effort=mutableStateOf("max")
        controlsFixture(piEcnuMaxModel(),effort)
        // The effort chip (圈) is restored for Pi; the top tier "max" carries the Ultra treatment.
        badge().assertTextEquals("max")
        capture("pi-effort-badge-max.png")
        // A middle tier keeps the badge, loses the glow, and commits the real value.
        sliderAt(0.40f)
        ui.runOnIdle{ assertEquals("low",effort.value) }
        badge().assertTextEquals("低")
        capture("pi-effort-badge-low.png")
        // Closing thinking keeps the badge readable and shows no glow.
        sliderAt(0.01f)
        ui.runOnIdle{ assertEquals("off",effort.value) }
        badge().assertTextEquals("关闭")
        capture("pi-effort-badge-off.png")
        // Back to the real top tier: the glow returns.
        sliderAt(0.99f)
        ui.runOnIdle{ assertEquals("max",effort.value) }
        badge().assertTextEquals("max")
        capture("pi-effort-badge-max-again.png")
    }

    @Test fun piEcnuPlusRealTiersGlowAtXhigh(){
        val effort=mutableStateOf("xhigh")
        controlsFixture(piEcnuPlusModel(),effort)
        badge().assertTextEquals("极高")
        capture("pi-effort-badge-xhigh.png")
        sliderAt(0.70f)
        ui.runOnIdle{ assertEquals("medium",effort.value) }
        badge().assertTextEquals("中")
        capture("pi-effort-badge-plus-medium.png")
    }

    @Test fun piTwoTierToggleKeepsRealOffOnNaming(){
        val effort=mutableStateOf("medium")
        controlsFixture(piToggleModel(),effort)
        badge().assertTextEquals("开启")
        capture("pi-toggle-badge-on.png")
        sliderAt(0.01f)
        ui.runOnIdle{ assertEquals("off",effort.value) }
        badge().assertTextEquals("关闭")
        capture("pi-toggle-badge-off.png")
    }

    @Test fun gptUltraKeepsLiteralTierContract(){
        val effort=mutableStateOf("ultra")
        controlsFixture(gptUltraModel(),effort)
        badge().assertTextEquals("ultra")
        capture("gpt-effort-badge-ultra.png")
        sliderAt(0.5f)
        ui.runOnIdle{ assertEquals("high",effort.value) }
        badge().assertTextEquals("高")
        capture("gpt-effort-badge-high.png")
    }

    @Test fun piDarkThemeKeepsTopGlowAndOffReadable(){
        val effort=mutableStateOf("max")
        darkControlsFixture(piEcnuMaxModel(),effort)
        badge().assertTextEquals("max")
        capture("pi-effort-dark-max.png")
        sliderAt(0.01f)
        ui.runOnIdle{ assertEquals("off",effort.value) }
        badge().assertTextEquals("关闭")
        capture("pi-effort-dark-off.png")
    }
}
