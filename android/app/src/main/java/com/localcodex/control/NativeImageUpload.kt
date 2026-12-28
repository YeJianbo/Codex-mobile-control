package com.localcodex.control

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.media.ExifInterface
import android.os.Build
import android.util.Size
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import kotlin.math.min
import kotlin.math.sqrt
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal const val NativePickedImageLimit=20*1024*1024
internal const val NativeUploadedImageLimit=5*1024*1024
internal data class NativePreparedImageUpload(val bytes:ByteArray,val mime:String)
internal data class NativeDecodedImage(val bitmap:Bitmap,val originalSize:Size,val mime:String)

private fun hasImageTransform(orientation:Int)=
    orientation in ExifInterface.ORIENTATION_FLIP_HORIZONTAL..ExifInterface.ORIENTATION_ROTATE_270

/** Picker MIME labels and filename extensions can disagree with the actual image encoding. */
internal fun nativeImageContentMime(bytes:ByteArray):String? {
    fun prefix(vararg values:Int)=bytes.size>=values.size&&values.indices.all{bytes[it].toInt() and 255==values[it]}
    fun ascii(start:Int,end:Int)=if(bytes.size>=end)String(bytes,start,end-start,Charsets.US_ASCII) else ""
    return when {
        prefix(137,80,78,71,13,10,26,10)->"image/png"
        prefix(255,216,255)->"image/jpeg"
        ascii(0,6) in listOf("GIF87a","GIF89a")->"image/gif"
        ascii(0,4)=="RIFF"&&ascii(8,12)=="WEBP"->"image/webp"
        ascii(4,8)=="ftyp"&&ascii(8,12) in listOf("heic","heix","hevc","hevx","mif1","msf1")->"image/heic"
        ascii(4,8)=="ftyp"&&ascii(8,12) in listOf("avif","avis")->"image/avif"
        else->null
    }
}

internal fun nativeImageUploadSize(width:Int,height:Int):Pair<Int,Int> {
    require(width>0&&height>0){"无法读取图片尺寸"}
    val scale=min(1.0,min(4096.0/maxOf(width,height),sqrt(8_000_000.0/(width.toDouble()*height))))
    return maxOf(1,(width*scale).toInt()) to maxOf(1,(height*scale).toInt())
}

private fun nativeImageOrientation(bytes:ByteArray,mime:String?):Int {
    if(mime!="image/jpeg"&&mime!="image/png"&&mime!="image/webp")return ExifInterface.ORIENTATION_NORMAL
    return try {
        bytes.inputStream().use{ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION,ExifInterface.ORIENTATION_NORMAL)}
    }catch(_:IOException){
        ExifInterface.ORIENTATION_NORMAL
    }
}

internal fun decodeNativeImage(bytes:ByteArray,targetSize:(Int,Int)->Pair<Int,Int>):NativeDecodedImage {
    val mime=nativeImageContentMime(bytes)
    return decodeNativeImage(bytes,mime,nativeImageOrientation(bytes,mime),targetSize)
}

private fun decodeNativeImage(
    bytes:ByteArray,mime:String?,orientation:Int,targetSize:(Int,Int)->Pair<Int,Int>,
):NativeDecodedImage {
    val hasOrientation=hasImageTransform(orientation)
    // ImageDecoder applies JPEG EXIF and HEIF container transforms. Apply
    // PNG/WebP EXIF explicitly because support varies by Android version.
    if(Build.VERSION.SDK_INT>=28&&(!hasOrientation||mime=="image/jpeg")){
        lateinit var originalSize:Size
        lateinit var decodedMime:String
        val bitmap=ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))){decoder,info,_->
            originalSize=info.size
            decodedMime=info.mimeType
            val (width,height)=targetSize(originalSize.width,originalSize.height)
            decoder.allocator=ImageDecoder.ALLOCATOR_SOFTWARE
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
            decoder.setTargetSize(width,height)
        }
        return NativeDecodedImage(bitmap,originalSize,decodedMime)
    }
    val bounds=BitmapFactory.Options().apply{inJustDecodeBounds=true}
    BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds)
    require(bounds.outWidth>0&&bounds.outHeight>0){"图片格式无法解码"}
    val swapsAxes=orientation in ExifInterface.ORIENTATION_TRANSPOSE..ExifInterface.ORIENTATION_ROTATE_270
    val originalSize=if(swapsAxes)Size(bounds.outHeight,bounds.outWidth) else Size(bounds.outWidth,bounds.outHeight)
    val (width,height)=targetSize(originalSize.width,originalSize.height)
    var sample=1
    while(originalSize.width/sample>width||originalSize.height/sample>height)sample*=2
    val decoded=BitmapFactory.decodeByteArray(bytes,0,bytes.size,BitmapFactory.Options().apply{
        inSampleSize=sample
        inPreferredColorSpace=ColorSpace.get(ColorSpace.Named.SRGB)
    })?:error("图片格式无法解码")
    val matrix=Matrix().apply{when(orientation){
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL->setScale(-1f,1f)
        ExifInterface.ORIENTATION_ROTATE_180->setRotate(180f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL->setScale(1f,-1f)
        ExifInterface.ORIENTATION_TRANSPOSE->{setRotate(90f);postScale(-1f,1f)}
        ExifInterface.ORIENTATION_ROTATE_90->setRotate(90f)
        ExifInterface.ORIENTATION_TRANSVERSE->{setRotate(-90f);postScale(-1f,1f)}
        ExifInterface.ORIENTATION_ROTATE_270->setRotate(-90f)
    }}
    val bitmap=if(matrix.isIdentity)decoded else try{
        Bitmap.createBitmap(decoded,0,0,decoded.width,decoded.height,matrix,true)
    }finally{decoded.recycle()}
    return NativeDecodedImage(bitmap,originalSize,bounds.outMimeType?:"image/png")
}

internal suspend fun prepareNativeImageUpload(bytes:ByteArray):NativePreparedImageUpload {
    require(bytes.isNotEmpty()){ "图片为空" }
    require(bytes.size<=NativePickedImageLimit){"原图片不能超过 20 MB"}
    val mime=nativeImageContentMime(bytes)
    val orientation=nativeImageOrientation(bytes,mime)
    if(bytes.size<=NativeUploadedImageLimit&&!hasImageTransform(orientation)&&mime in setOf("image/png","image/jpeg","image/gif","image/webp"))
        return NativePreparedImageUpload(bytes,mime!!)
    currentCoroutineContext().ensureActive()
    var bitmap=decodeNativeImage(bytes,mime,orientation,::nativeImageUploadSize).bitmap
    try {
        repeat(4){attempt->
            currentCoroutineContext().ensureActive()
            val alpha=bitmap.hasAlpha()
            val output=ByteArrayOutputStream()
            val format=if(alpha)Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
            check(bitmap.compress(format,if(attempt==0)94 else 84,output)){"图片转换失败"}
            if(output.size()<=NativeUploadedImageLimit)return NativePreparedImageUpload(output.toByteArray(),if(alpha)"image/png" else "image/jpeg")
            val next=Bitmap.createScaledBitmap(bitmap,maxOf(1,(bitmap.width*.75f).toInt()),maxOf(1,(bitmap.height*.75f).toInt()),true)
            if(next!==bitmap)bitmap.recycle()
            bitmap=next
        }
        error("图片转换后仍超过 5 MB，请裁剪后上传")
    }finally{bitmap.recycle()}
}
