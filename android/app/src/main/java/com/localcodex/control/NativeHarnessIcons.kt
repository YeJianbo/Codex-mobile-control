package com.localcodex.control

import androidx.compose.material.Icon
import androidx.compose.material.MaterialTheme
import androidx.compose.material.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.graphics.vector.rememberVectorPainter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.Dp

@Composable internal fun NativeHarnessIcon(key:String,modifier:Modifier=Modifier,tint:Color){
    val painter=if(key=="hermes"){
        val resources=LocalContext.current.resources
        val vector=remember(resources){
            // The official compound path exceeds AAPT's XML string limit.
            // Parse raw text as one path to preserve holes and every contour.
            val data=resources.openRawResource(R.raw.harness_hermes_path).bufferedReader().use{it.readText()}
            ImageVector.Builder("Hermes",24.dp,24.dp,5487.0615f,5487.0615f).apply{
                addGroup(scaleX=1.0330354f,scaleY=1.0330354f,translationX=-145.41428f,translationY=-2499.328f)
                addPath(PathParser().parsePathString(data).toNodes(),fill=SolidColor(Color.Black))
                clearGroup()
            }.build()
        }
        rememberVectorPainter(vector)
    }else painterResource(when(key){"claude"->R.drawable.harness_claude;"antigravity","agy-desktop"->R.drawable.harness_antigravity;"grok"->R.drawable.harness_grok;"deepseek"->R.drawable.harness_deepseek;"opencode"->R.drawable.harness_opencode;"zcode"->R.drawable.harness_zcode;"pi"->R.drawable.harness_pi;"openai"->R.drawable.brand_openai;"gemini"->R.drawable.brand_gemini;"glm"->R.drawable.brand_glm;"qwen"->R.drawable.brand_qwen;"kimi"->R.drawable.brand_kimi;"llama"->R.drawable.brand_llama;"mistral"->R.drawable.brand_mistral;"minimax"->R.drawable.brand_minimax;"longcat"->R.drawable.brand_longcat;"hy"->R.drawable.brand_hy;"muse","meta"->R.drawable.brand_muse;"ecnu"->R.drawable.brand_ecnu;"step"->R.drawable.brand_step;"moonshot"->R.drawable.brand_moonshot;"nvidia"->R.drawable.brand_nvidia;"xiaomi"->R.drawable.brand_xiaomi;"commandcode","acp"->R.drawable.ic_lucide_terminal;else->R.drawable.harness_codex})
    Icon(painter,null,modifier,tint=if(key=="zcode") {
        if(MaterialTheme.colors.isLight)Color.Black else Color.White
    } else tint)
}

@Composable internal fun NativeModelBrandMark(label:NativeModelCompactLabel,size:Dp,tint:Color,modifier:Modifier=Modifier){
    if(label.iconKey.isBlank()&&label.badge.isBlank())return
    val mark=modifier.size(size).semantics{contentDescription=label.brand}
    if(label.iconKey.isNotBlank())NativeHarnessIcon(label.iconKey,mark,tint) else Box(mark.clip(CircleShape).background(NativeWash),contentAlignment=Alignment.Center){
        Text(label.badge,color=tint,fontSize=(size.value*.58f).sp,lineHeight=(size.value*.62f).sp,fontWeight=FontWeight.Bold,textAlign=TextAlign.Center,maxLines=1,style=TextStyle(platformStyle=androidx.compose.ui.text.PlatformTextStyle(includeFontPadding=false)))
    }
}
