package com.localcodex.control

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class NativeUsageQuotaStatusTest {
    private val shanghai: ZoneId = ZoneId.of("Asia/Shanghai")
    private val utc: ZoneId = ZoneId.of("UTC")
    private val sampleIso = "2026-12-12T02:00:00Z"
    private val sampleMillis: Long = Instant.parse(sampleIso).toEpochMilli()

    @Test fun agyRefreshingStaleWithWindowsSuppressesUnavailableNotice(){
        val quota=JSONObject()
            .put("stale",true)
            .put("refreshing",true)
            .put("reason","上一次刷新失败")
            .put("updatedAt",sampleIso)
        val status=quotaStatusText(quota,usageLoading=false,hasWindows=true,isAgy=true)
        assertTrue(status.refreshing)
        assertTrue(status.stale)
        assertEquals(sampleMillis,status.sampledAtMillis)
        assertNull(status.notice)
        assertEquals("刷新中 · 上次采样 12月12日 10:00",quotaRefreshingText(status.sampledAtMillis,shanghai))
    }

    @Test fun usageLoadingWithCachedWindowsCountsAsRefreshing(){
        val quota=JSONObject().put("stale",true).put("updatedAt",sampleIso)
        val status=quotaStatusText(quota,usageLoading=true,hasWindows=true,isAgy=true)
        assertTrue(status.refreshing)
        assertNull(status.notice)
    }

    @Test fun usageLoadingWithoutCacheIsNotRefreshing(){
        val quota=JSONObject().put("stale",true)
        val status=quotaStatusText(quota,usageLoading=true,hasWindows=false,isAgy=true)
        assertFalse(status.refreshing)
        assertEquals("额度暂不可用",status.notice)
    }

    @Test fun settledAgyFailureShowsSpecificReason(){
        val quota=JSONObject().put("stale",true).put("refreshing",false).put("reason","额度刷新失败：timeout")
        val status=quotaStatusText(quota,usageLoading=false,hasWindows=true,isAgy=true)
        assertFalse(status.refreshing)
        assertEquals("额度刷新失败：timeout",status.notice)
    }

    @Test fun settledFailureWithWindowsShowsLastRecordNotice(){
        val quota=JSONObject().put("stale",true)
        val status=quotaStatusText(quota,usageLoading=false,hasWindows=true,isAgy=false)
        assertEquals("实时额度不可用，显示上次记录",status.notice)
    }

    @Test fun settledFailureWithoutWindowsShowsUnavailable(){
        val quota=JSONObject().put("stale",true).put("reason","不应在非 AGY 卡片直接展示")
        val status=quotaStatusText(quota,usageLoading=false,hasWindows=false,isAgy=false)
        assertEquals("额度暂不可用",status.notice)
    }

    @Test fun freshPayloadHasNoNoticeAndPayloadRefreshingStillRefreshes(){
        val fresh=JSONObject().put("stale",false).put("updatedAt",sampleIso)
        val freshStatus=quotaStatusText(fresh,usageLoading=false,hasWindows=true,isAgy=true)
        assertFalse(freshStatus.refreshing)
        assertNull(freshStatus.notice)
        val refreshingFresh=JSONObject().put("stale",false).put("refreshing",true).put("updatedAt",sampleIso)
        val refreshingStatus=quotaStatusText(refreshingFresh,usageLoading=false,hasWindows=true,isAgy=true)
        assertTrue(refreshingStatus.refreshing)
        assertNull(refreshingStatus.notice)
    }

    @Test fun utcIsoFormatsInLocalZone(){
        assertEquals(sampleMillis,parseQuotaInstantMillis(sampleIso))
        assertEquals("12月12日 10:00",formatQuotaLocalTime(sampleMillis,shanghai))
        assertEquals("12月12日 02:00",formatQuotaLocalTime(sampleMillis,utc))
        assertEquals("12月11日 21:00",formatQuotaLocalTime(sampleMillis,ZoneId.of("America/New_York")))
    }

    @Test fun offsetAndEpochFormsParseToSameInstant(){
        assertEquals(sampleMillis,parseQuotaInstantMillis("2026-12-12T10:00:00+08:00"))
        assertEquals(sampleMillis,parseQuotaInstantMillis(Instant.parse(sampleIso).epochSecond.toString()))
        assertEquals(sampleMillis,parseQuotaInstantMillis(sampleMillis.toString()))
        assertEquals(sampleMillis,quotaInstantMillis(JSONObject().put("updatedAt",Instant.parse(sampleIso).epochSecond),"updatedAt"))
    }

    @Test fun invalidQuotaTimesAreNull(){
        assertNull(parseQuotaInstantMillis(null))
        assertNull(parseQuotaInstantMillis(""))
        assertNull(parseQuotaInstantMillis("null"))
        assertNull(parseQuotaInstantMillis("not-a-time"))
        assertNull(quotaSampledAtMillis(null))
        assertNull(quotaSampledAtMillis(JSONObject().put("updatedAt",JSONObject.NULL)))
    }

    @Test fun sampledAtPicksMostRecentValidTimeIncludingAccounts(){
        val quota=JSONObject()
            .put("updatedAt","2026-12-12T01:00:00Z")
            .put("checkedAt","2026-12-12T03:00:00Z")
            .put("sampledAt","2026-12-12T00:30:00Z")
            .put("accounts",JSONArray().put(JSONObject().put("updatedAt","2026-12-12T02:30:00Z")))
        assertEquals(Instant.parse("2026-12-12T03:00:00Z").toEpochMilli(),quotaSampledAtMillis(quota))
        val accountOnly=JSONObject().put("accounts",JSONArray()
            .put(JSONObject().put("updatedAt","2026-12-12T01:00:00Z"))
            .put(JSONObject().put("updatedAt","2026-12-12T04:00:00Z")))
        assertEquals(Instant.parse("2026-12-12T04:00:00Z").toEpochMilli(),quotaSampledAtMillis(accountOnly))
    }

    @Test fun providerSourceRefreshingRules(){
        val payloadRefreshing=JSONObject().put("refreshing",true)
        assertTrue(quotaSourceRefreshing(payloadRefreshing,usageLoading=false))
        val cached=JSONObject().put("accounts",JSONArray().put(JSONObject().put("updatedAt",sampleIso)))
        assertTrue(quotaSourceRefreshing(cached,usageLoading=true))
        assertFalse(quotaSourceRefreshing(cached,usageLoading=false))
        assertFalse(quotaSourceRefreshing(JSONObject(),usageLoading=true))
        assertFalse(quotaSourceRefreshing(null,usageLoading=true))
    }

    @Test fun displayCopyStripsStaleErrorOnlyWhileRefreshing(){
        val account=JSONObject().put("id","a1").put("stale",true).put("reason","旧失败").put("updatedAt",sampleIso)
        val source=JSONObject().put("source","ecnu").put("error","旧错误").put("reason","旧原因")
            .put("accounts",JSONArray().put(account))
        val copy=quotaForDisplay(source,refreshing=true)!!
        assertEquals("",copy.optString("error"))
        assertEquals("",copy.optString("reason"))
        assertFalse(copy.optBoolean("stale"))
        val copiedAccount=copy.optJSONArray("accounts")!!.optJSONObject(0)!!
        assertFalse(copiedAccount.optBoolean("stale"))
        assertEquals("",copiedAccount.optString("reason"))
        assertEquals(sampleIso,copiedAccount.optString("updatedAt"))
        // The retained payload is never mutated.
        assertTrue(source.optJSONArray("accounts")!!.optJSONObject(0)!!.optBoolean("stale"))
        assertEquals("旧失败",source.optJSONArray("accounts")!!.optJSONObject(0)!!.optString("reason"))
        assertSame(source,quotaForDisplay(source,refreshing=false))
    }

    @Test fun refreshingTextWithoutSample(){
        assertEquals("刷新中…",quotaRefreshingText(null,shanghai))
    }
}
