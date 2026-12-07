package com.localcodex.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 模型 ID 模糊搜索：与 Web 端同一语义的排序与去分隔符行为。 */
class NativeModelSearchTest {
    @Test fun separatorInsensitivePartialIdMatches() {
        // `glm53` 命中 GLM-5.3-Flash：分隔符在两侧都被归一化
        assertTrue(fuzzyModelScore("glm53", "zcode::GLM-5.3-Flash", "GLM-5.3-Flash", "bigmodel-start-plan") > 0)
        assertTrue(fuzzyModelScore("glm-5-3", "zcode::GLM-5.3-Flash", "GLM-5.3-Flash", "bigmodel-start-plan") > 0)
    }

    @Test fun multiTermRequiresAllTerms() {
        // `deepseek flash`：deepseek 命中 ID，flash 需在 ID 或显示名命中
        assertTrue(fuzzyModelScore("deepseek flash", "pi::deepseek/deepseek-chat", "DeepSeek Chat", "deepseek") > 0
            || fuzzyModelScore("deepseek flash", "opencode::go/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "go") > 0)
        assertEquals(-1, fuzzyModelScore("deepseek nomatch", "pi::deepseek/deepseek-chat", "DeepSeek Chat", "deepseek"))
    }

    @Test fun exactIdBeatsPrefixBeatsContainsBeatsProvider() {
        val exact = fuzzyModelScore("glm53", "zcode::glm53", "glm53", "other")
        val prefix = fuzzyModelScore("glm53", "zcode::glm53-flash", "GLM 53 Flash", "other")
        val contains = fuzzyModelScore("glm53", "zcode::x-glm53-x", "X GLM53 X", "other")
        val provider = fuzzyModelScore("glm53", "zcode::other-model", "Other Model", "glm53-provider")
        assertTrue(exact > prefix && prefix > contains && contains > provider)
    }

    @Test fun rankingStableAcrossProviders() {
        val query = "glm53"
        val a = fuzzyModelScore(query, "zcode::GLM-5.3-Flash", "GLM-5.3-Flash", "bigmodel")
        val b = fuzzyModelScore(query, "relay-b::GLM-5.3-Flash", "GLM-5.3-Flash", "relay-b")
        assertEquals(a, b) // 不同供应商的同名模型各自命中，不合并，分数一致由 ID 决断排序
    }

    @Test fun normalizeKeyStripsSeparators() {
        assertEquals("glm53flash", normalizeModelKey("GLM-5.3 Flash"))
        assertEquals("glm53flash", normalizeModelKey("glm_5.3_flash"))
    }
}
