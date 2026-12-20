package com.localcodex.control

import android.graphics.ComposeShader
import android.graphics.PorterDuff
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.LinearGradientShader
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Composable internal fun NativeConversationTitleFrame(modifier:Modifier,content:@Composable ()->Unit){
    if(LocalNativeFloatingChrome.current)NativeGlassSurface(modifier,shape=Radius.Composer,content=content)
    else Box(modifier,propagateMinConstraints=true){content()}
}

/** Both floating edges are measured before the list, without layout-to-composition state writes. */
@Composable internal fun ColumnScope.NativeConversationBody(
    liquid:Boolean,header:@Composable ()->Unit,messages:@Composable (Dp,Dp)->Unit,composer:@Composable ColumnScope.()->Unit,
) {
    // Keep the same slots across runtime theme changes so draft, focus and list
    // state survive switching between floating and standard layouts.
    val source=rememberNativeGlassBackdrop(LocalNativeGlassMode.current)
    SubcomposeLayout(Modifier.weight(1f).fillMaxWidth()){constraints->
        val toolbar=subcompose("toolbar"){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides source,LocalNativeFloatingChrome provides liquid){header()}
        }.single().measure(constraints.copy(minHeight=0))
        val dock=subcompose("dock"){
            CompositionLocalProvider(LocalNativeGlassBackdrop provides source){Column(Modifier.fillMaxWidth(),content=composer)}
        }.single().measure(constraints.copy(minHeight=0,maxHeight=(constraints.maxHeight-toolbar.height).coerceAtLeast(0)))
        val topInset=toolbar.height.toDp()
        val bottomInset=dock.height.toDp()
        val sceneHeight=if(liquid)constraints.maxHeight else (constraints.maxHeight-toolbar.height-dock.height).coerceAtLeast(0)
        val scene=subcompose("scene"){
            Box(Modifier.fillMaxSize().nativeGlassSource(source)){
                Box(Modifier.fillMaxSize()){
                    CompositionLocalProvider(LocalNativeScrollBackdrop provides source){
                        messages(if(liquid)topInset else 0.dp,if(liquid)bottomInset else 0.dp)
                    }
                }
            }
        }.single().measure(constraints.copy(minHeight=sceneHeight,maxHeight=sceneHeight))
        layout(scene.width,constraints.maxHeight){
            scene.placeRelative(0,if(liquid)0 else toolbar.height)
            toolbar.placeRelative(0,0)
            dock.placeRelative(0,constraints.maxHeight-dock.height)
        }
    }
}

@Composable internal fun Modifier.nativeConversationEdgeFade(top:Dp,bottom:Dp):Modifier {
    val material=LocalNativeTheme.current.material
    val distance=material.edgeFadeDp
    if(distance<=0f)return this
    // Blend the same opaque backdrop over just the edges. The list itself
    // stays on screen instead of going through a full-size offscreen mask.
    val palette=LocalNativeTheme.current.palette
    return drawWithCache {
        val height=size.height.coerceAtLeast(1f)
        val upper=top.toPx().coerceIn(0f,height)
        val lower=(height-bottom.toPx()).coerceIn(upper,height)
        val fade=distance.dp.toPx()
        val topEnd=(upper+fade).coerceAtMost(lower)
        // Keep messages visible beneath floating chrome. Only a short band
        // softens at each reading edge; neither side becomes an empty strip.
        val end=Offset(0f,height)
        val wash=LinearGradientShader(Offset.Zero,end,listOf(palette.gradientStart,palette.chat,palette.gradientEnd))
        val edge=Color.Black.copy(alpha=1f-material.edgeFadeMinAlpha)
        val mask=LinearGradientShader(Offset.Zero,end,
            listOf(edge,edge,Color.Transparent,Color.Transparent,edge,edge),
            listOf(0f,upper/height,topEnd/height,lower/height,(lower+fade).coerceAtMost(height)/height,1f))
        val overlay=ShaderBrush(ComposeShader(wash,mask,PorterDuff.Mode.DST_IN))
        onDrawWithContent{
            drawContent()
            drawRect(overlay,size=Size(size.width,topEnd))
            drawRect(overlay,topLeft=Offset(0f,lower),size=Size(size.width,height-lower))
        }
    }
}
