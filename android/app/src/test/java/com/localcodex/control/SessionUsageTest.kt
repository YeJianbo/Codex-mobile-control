package com.localcodex.control

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionUsageTest {
    @Test fun cacheHitRateUsesInputAsPromptTotal(){
        assertEquals("25.0%",nativeSessionCacheHit(JSONObject().put("input",10000).put("cached",2500)))
        assertEquals("92.4%",nativeSessionCacheHit(JSONObject().put("input",584528).put("cached",540288)))
    }

    @Test fun cacheAboveInputShowsUnknownInsteadOfImpossiblePercentage(){
        assertEquals("—",nativeSessionCacheHit(JSONObject().put("input",44240).put("cached",540288)))
    }

    @Test fun missingOrZeroCountsShowUnknown(){
        assertEquals("—",nativeSessionCacheHit(null))
        assertEquals("—",nativeSessionCacheHit(JSONObject().put("input",JSONObject.NULL).put("cached",10)))
        assertEquals("—",nativeSessionCacheHit(JSONObject().put("input",0).put("cached",0)))
        assertEquals("—",nativeSessionCacheHit(JSONObject().put("input",100).put("cached",JSONObject.NULL)))
    }

    @Test fun zeroCacheIsARealZero(){
        assertEquals("0.0%",nativeSessionCacheHit(JSONObject().put("input",100).put("cached",0)))
    }
}
