package com.localcodex.control

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.ExifInterface
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import okhttp3.mockwebserver.*
import org.json.JSONObject
import org.junit.Test
import org.junit.Assert.*
import java.io.File
import java.util.concurrent.TimeUnit

class NativeImageTransportTest {
 private val colors=intArrayOf(Color.RED,Color.GREEN,Color.BLUE,Color.YELLOW)

 private fun orientedPhoto(format:Bitmap.CompressFormat,orientation:Int):ByteArray {
  val cache=InstrumentationRegistry.getInstrumentation().targetContext.cacheDir
  val file=File.createTempFile("image-orientation","",cache)
  val bitmap=Bitmap.createBitmap(120,80,Bitmap.Config.ARGB_8888)
  try {
   bitmap.setPixels(IntArray(120*80){index->colors[(if(index/120<40)0 else 2)+(if(index%120<60)0 else 1)]},0,120,0,0,120,80)
   bitmap.setHasAlpha(false)
   file.outputStream().use{check(bitmap.compress(format,100,it))}
   ExifInterface(file.absolutePath).apply{
    setAttribute(ExifInterface.TAG_ORIENTATION,orientation.toString())
    saveAttributes()
   }
   return file.readBytes()
  } finally {
   bitmap.recycle()
   file.delete()
  }
 }

 private fun assertPhotoCorners(bitmap:Bitmap,orientation:Int,expectedCorners:List<Int>) {
  val swapsAxes=orientation>=5
  assertEquals(if(swapsAxes)80 else 120,bitmap.width)
  assertEquals(if(swapsAxes)120 else 80,bitmap.height)
  val left=bitmap.width/4
  val right=3*bitmap.width/4
  val top=bitmap.height/4
  val bottom=3*bitmap.height/4
  val pixels=listOf(bitmap.getPixel(left,top),bitmap.getPixel(right,top),bitmap.getPixel(left,bottom),bitmap.getPixel(right,bottom))
  val actual=pixels.map{pixel->colors.indices.minByOrNull{index->
   val color=colors[index]
   kotlin.math.abs(Color.red(pixel)-Color.red(color))+kotlin.math.abs(Color.green(pixel)-Color.green(color))+kotlin.math.abs(Color.blue(pixel)-Color.blue(color))
  }}
  assertEquals("EXIF orientation $orientation",expectedCorners,actual)
 }

 @Test fun uploadNormalizesAllJpegOrientationsBeforeSendingBytes()=runBlocking {
  val server=MockWebServer()
  server.start()
  val client=GatewayClient(server.url("/").toString().trimEnd('/'),"synthetic")
  val corners=listOf(
   listOf(0,1,2,3),listOf(1,0,3,2),listOf(3,2,1,0),listOf(2,3,0,1),
   listOf(0,2,1,3),listOf(2,0,3,1),listOf(3,1,2,0),listOf(1,3,0,2),
  )
  try {
   for(orientation in 1..8){
    val original=orientedPhoto(Bitmap.CompressFormat.JPEG,orientation)
    server.enqueue(MockResponse().setBody("""{"id":"photo.jpg","name":"photo"}"""))
    client.nativeUpload(original,"image/jpeg","photo")
    val request=withContext(Dispatchers.IO){checkNotNull(server.takeRequest(3,TimeUnit.SECONDS))}
    assertEquals("/api/uploads/images",request.path)
    val sent=Base64.decode(JSONObject(request.body.readUtf8()).getString("dataUrl").substringAfter(','),Base64.DEFAULT)
    if(orientation==1)assertArrayEquals(original,sent)
    val bitmap=checkNotNull(BitmapFactory.decodeByteArray(sent,0,sent.size))
    try {assertPhotoCorners(bitmap,orientation,corners[orientation-1])} finally {bitmap.recycle()}
    if(orientation!=1){
     val tag=ExifInterface(sent.inputStream()).getAttributeInt(ExifInterface.TAG_ORIENTATION,ExifInterface.ORIENTATION_NORMAL)
     assertTrue("Normalized upload must not request another transform",
      tag==ExifInterface.ORIENTATION_UNDEFINED||tag==ExifInterface.ORIENTATION_NORMAL)
    }
   }
  } finally {server.shutdown()}
 }

 @Test fun previewsUseOrientedPixelsAndDimensionsForExistingAttachments()=runBlocking {
  for(format in listOf(Bitmap.CompressFormat.JPEG,Bitmap.CompressFormat.PNG,Bitmap.CompressFormat.WEBP)){
   val photo=orientedPhoto(format,6)
   val decoded=decodeNativeImage(photo){width,height->width to height}
   try {
    assertEquals(80,decoded.originalSize.width)
    assertEquals(120,decoded.originalSize.height)
    assertPhotoCorners(decoded.bitmap,6,listOf(2,0,3,1))
   } finally {decoded.bitmap.recycle()}
   val prepared=prepareNativeImageUpload(photo)
   val pixels=checkNotNull(BitmapFactory.decodeByteArray(prepared.bytes,0,prepared.bytes.size))
   try {assertPhotoCorners(pixels,6,listOf(2,0,3,1))} finally {pixels.recycle()}
  }
 }

 @Test fun mutablePreviewReadsUpdatedContentFromTheSameUrl()=runBlocking {
  val server=MockWebServer()
  for(contents in listOf("original","updated"))server.enqueue(MockResponse().setHeader("Cache-Control","max-age=86400").setBody(contents))
  server.start()
  val client=GatewayClient(server.url("/").toString().trimEnd('/'),"synthetic")
  try{
   val route="/raw/projects/sample/file?path=chart.png"
   assertEquals("original",client.nativeImageBytes(route).decodeToString())
   assertEquals("updated",client.nativeImageBytes(route).decodeToString())
   repeat(2){
    val request=withContext(Dispatchers.IO){checkNotNull(server.takeRequest(3,TimeUnit.SECONDS))}
    assertEquals(route,request.path);assertTrue(request.getHeader("Cache-Control").orEmpty().contains("no-cache"))
   }
  }finally{server.shutdown()}
 }
 @Test fun canceledViewerDoesNotWaitForTheImageReadTimeout()=runBlocking {
  val server=MockWebServer();server.enqueue(MockResponse().setBody("synthetic bytes").setHeadersDelay(2,TimeUnit.SECONDS));server.start()
  val client=GatewayClient(server.url("/").toString().trimEnd('/'),"synthetic")
  try{
   val load=async(Dispatchers.IO){client.nativeImageBytes("/image")}
   assertNotNull(withContext(Dispatchers.IO){server.takeRequest(3,TimeUnit.SECONDS)})
   val start=System.nanoTime();load.cancelAndJoin()
   assertTrue("Cancel must return before the network read timeout",(System.nanoTime()-start)/1000000<500)
  }finally{server.shutdown()}
 }
 @Test fun unknownLengthImageCannotExceedThePreviewByteBudget()=runBlocking {
  val server=MockWebServer();server.enqueue(MockResponse().setChunkedBody("0123456789",3));server.start()
  val client=GatewayClient(server.url("/").toString().trimEnd('/'),"synthetic")
  try{assertTrue(runCatching{client.nativeImageBytes("/large",8)}.exceptionOrNull() is IllegalArgumentException)}finally{server.shutdown()}
 }
}
