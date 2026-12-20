/**
 * Model config validation primitives.
 *
 * The block between the MIT markers below is copied verbatim (names kept) from
 * @deepseek-ai/dsh-client-ui-settings-models 0.2.0-rc.2, lib/client.js lines
 * 306-377 (`parseCapacity`, `formatCapacity`, `modelDrafts`,
 * `validateDeepSeekModels`), renamed `validateModels` for this module.
 * Source: https://github.com/deepseek-ai/deepseek-harness
 * (packages/client-ui-settings-models), local copy:
 * D:/codex/tools/harnesses/deepseek/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * ===== BEGIN DSH MIT BLOCK ===== */

/** Row index encoded in an editing-buffer key. */
function rowOf(key) {
	return Number(key.slice(0, key.indexOf(":")));
}

/** Accepted capacity spellings: a decimal count with an optional K/M suffix. */
const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)([km])?$/i;
/** Decimal suffix scales — `1M` is 1000K, matching how model capacities are quoted. */
const CAPACITY_SCALE = {
	k: 1e3,
	m: 1e6
};

/**
* Read a typed capacity, so a user can write `256K` or `1M` instead of counting
* zeroes. The stored value stays a plain token count.
* @param text - raw field text.
* @returns the count; `undefined` when blank (inherit), `NaN` when unreadable
* (rejected by {@link validateModels} before any write).
*/
function parseCapacity(text) {
	const trimmed = text.trim();
	if (trimmed.length === 0) return void 0;
	const match = CAPACITY_PATTERN.exec(trimmed);
	if (match === null) return NaN;
	const suffix = match[2]?.toLowerCase();
	const scale = suffix === "k" || suffix === "m" ? CAPACITY_SCALE[suffix] : 1;
	const scaled = Number(match[1]) * scale;
	const rounded = Math.round(scaled);
	return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled;
}

/**
* Spell a stored count back in the shortest form that survives a round trip
* through {@link parseCapacity}; a count that is not a whole number of
* thousands stays written out.
* @param value - stored capacity.
* @returns the field text.
*/
function formatCapacity(value) {
	if (!Number.isInteger(value) || value <= 0) return String(value);
	if (value % CAPACITY_SCALE.m === 0) return `${String(value / CAPACITY_SCALE.m)}M`;
	if (value % CAPACITY_SCALE.k === 0) return `${String(value / CAPACITY_SCALE.k)}K`;
	return String(value);
}

/** Convert a schema-validated catalog value into records without dropping hidden fields. */
function modelDrafts(value) {
	if (!Array.isArray(value)) return [];
	return value.map((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) ? entry : {});
}

/**
* Validate adapter constraints that the serialized schema cannot express.
* @param value - user-owned `models` value, or undefined while inherited.
* @returns the first invalid row, or undefined when the adapter will accept it.
*/
function validateModels(value) {
	if (value === void 0) return void 0;
	const models = modelDrafts(value);
	const seen = /* @__PURE__ */ new Set();
	for (const [index, model] of models.entries()) {
		const id = model["id"];
		const trimmed = typeof id === "string" ? id.trim() : void 0;
		if (trimmed === void 0 || trimmed.length === 0) return {
			index,
			key: "modelIdRequired"
		};
		if (seen.has(trimmed)) return {
			index,
			key: "modelIdDuplicate"
		};
		seen.add(trimmed);
		const name = model["name"];
		if (name !== void 0 && (typeof name !== "string" || name.length === 0)) return {
			index,
			key: "modelNameInvalid"
		};
		const contextWindow = model["contextWindow"];
		if (contextWindow !== void 0 && (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow <= 0)) return {
			index,
			key: "modelContextInvalid"
		};
		const maxTokens = model["maxTokens"];
		if (maxTokens !== void 0 && (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens <= 0)) return {
			index,
			key: "modelMaxTokensInvalid"
		};
	}
}

/** ===== END DSH MIT BLOCK ===== */

/*
 * Local extensions below are NOT part of the DSH copy. They reuse the DSH
 * primitives to enforce this console's rules: the console server accepts a
 * context window of 4096-2000000 and a display name of at most 160 chars
 * (components/local-console/src/model-settings.mjs validateModelSettings), and
 * a window/max-output combination must stay consistent before anything is
 * written. Never default a capacity here: `undefined` means "inherit" and the
 * UI must label it as such.
 */

export const CONTEXT_WINDOW_MIN = 4096;
export const CONTEXT_WINDOW_MAX = 2000000;
export const DISPLAY_NAME_MAX = 160;

/** User-facing wording for the DSH validation keys. */
export const validationMessages = {
	modelIdRequired: "模型 API 标识不能为空",
	modelIdDuplicate: "模型 API 标识重复",
	modelNameInvalid: "模型名称无效",
	modelContextInvalid: "上下文窗口必须是正整数",
	modelMaxTokensInvalid: "最大输出必须是正整数",
	modelMaxTokensExceedsContext: "最大输出不能大于上下文窗口",
	contextOutOfRange: `上下文窗口范围 ${CONTEXT_WINDOW_MIN}-${formatCapacity(CONTEXT_WINDOW_MAX)}`,
	displayNameTooLong: `显示名最多 ${DISPLAY_NAME_MAX} 个字符`,
	capacityUnreadable: "容量格式无效，可用 256K / 1M / 裸数字",
};

export { parseCapacity, formatCapacity, validateModels, modelDrafts };

/**
 * Validate one edited model row draft. Blank capacity text means "inherit":
 * it is reported as `undefined` and must surface in the UI as an explicit
 * 继承 state, never as a hardcoded fallback number.
 * @param draft - `{displayName, contextWindowText, maxOutputText}` raw inputs.
 * @returns parsed numbers plus the first blocking error, if any.
 */
export function validateRowDraft({ displayName, contextWindowText, maxOutputText } = {}) {
	const name = typeof displayName === "string" ? displayName.trim() : "";
	if (name.length > DISPLAY_NAME_MAX) return { error: { field: "displayName", key: "displayNameTooLong", message: validationMessages.displayNameTooLong } };
	const contextWindow = parseCapacity(contextWindowText ?? "");
	if (Number.isNaN(contextWindow)) return { displayName: name, error: { field: "contextWindow", key: "capacityUnreadable", message: validationMessages.capacityUnreadable } };
	if (contextWindow !== undefined && (contextWindow < CONTEXT_WINDOW_MIN || contextWindow > CONTEXT_WINDOW_MAX)) return { displayName: name, contextWindow, error: { field: "contextWindow", key: "contextOutOfRange", message: validationMessages.contextOutOfRange } };
	const maxOutputTokens = parseCapacity(maxOutputText ?? "");
	if (Number.isNaN(maxOutputTokens)) return { displayName: name, contextWindow, error: { field: "maxOutputTokens", key: "capacityUnreadable", message: validationMessages.capacityUnreadable } };
	if (maxOutputTokens !== undefined && maxOutputTokens <= 0) return { displayName: name, contextWindow, maxOutputTokens, error: { field: "maxOutputTokens", key: "modelMaxTokensInvalid", message: validationMessages.modelMaxTokensInvalid } };
	if (contextWindow !== undefined && maxOutputTokens !== undefined && maxOutputTokens > contextWindow) return { displayName: name, contextWindow, maxOutputTokens, error: { field: "maxOutputTokens", key: "modelMaxTokensExceedsContext", message: validationMessages.modelMaxTokensExceedsContext } };
	return { displayName: name, contextWindow, maxOutputTokens };
}

/**
 * Check a chosen effort value against the harness's live capability list.
 * Choices always come from a runtime endpoint; an empty choice means "model
 * default". Returns null when acceptable, else a message.
 */
export function validateEffortChoice(choices, value) {
	if (value === "" || value === undefined || value === null) return null;
	const options = Array.isArray(choices) ? choices : [];
	if (!options.length) return null; // harness exposes no choices: inherit model default
	return options.some((choice) => (choice?.reasoningEffort ?? choice) === value) ? null : "思考档位不在该模型支持的档位列表中，请重新读取";
}
