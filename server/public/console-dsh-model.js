

/* DSH-MODEL-BEGIN */
/*
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


Sources: https://github.com/deepseek-ai/deepseek-harness/tree/fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159/packages/client
DOM integration: Codex Mobile Control.
*/
const TOOL_VARIANTS = {
  bash: "bash",
  // The PowerShell twin is a shell tool: the bash row family (icon, colors)
  // with its own title from TOOL_TITLE_KEYS, not the generic `others` row.
  pwsh: "bash",
  read: "read",
  // read_image is a single-file read: the same browse icon and the same openable
  // path summary (FILE_PATH_VARIANTS covers `read`), with its own title key below.
  // Left unclassified it falls to `others`, which titles the row generically and
  // derives no filePath — so the path the row advertises as openable never is.
  read_image: "read",
  web_fetch: "read",
  web_search: "search",
  grep: "search",
  glob: "search",
  write: "write",
  edit: "edit",
  apply_patch: "edit",
  run_code: "code",
  cordis_package_inspect: "read",
  cordis_runtime_inspect: "read",
  // The three run-control verbs take one package id and produce a receipt, so
  // the generic row is the decided intent, not an unclassified default: there is
  // no program to show (that is `cordis_define`'s card) and no file to open. The
  // id lands in the summary slot, and the titles below name the act.
  cordis_run: "others",
  cordis_stop: "others",
  cordis_undefine: "others"
};
function classifyTool(toolName) {
  return TOOL_VARIANTS[toolName] ?? "others";
}
function parseArgs(argsRaw) {
  try {
    return JSON.parse(argsRaw);
  } catch {
    return void 0;
  }
}
function firstLine(text) {
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
}
function pickString(args, keys) {
  for (const key of keys) {
    const v = args[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return void 0;
}
const SUMMARY_KEYS = {
  bash: ["description", "command"],
  read: ["path", "file_path", "url"],
  search: ["query", "pattern", "url"],
  write: ["path", "file_path"],
  edit: ["path", "file_path"],
  code: ["description"],
  others: []
};
function deriveSummary(variant, argsRaw) {
  const parsed = parseArgs(argsRaw);
  if (typeof parsed !== "object" || parsed === null) return firstLine(argsRaw);
  const args = parsed;
  if (variant === "search" && Array.isArray(args.queries)) {
    const queries = args.queries.filter((query) => typeof query === "string" && query !== "");
    if (queries.length > 0) return queries.map(firstLine).join(", ");
  }
  const picked = pickString(args, SUMMARY_KEYS[variant]);
  if (picked !== void 0) return firstLine(picked);
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v !== "") return firstLine(v);
  }
  return firstLine(argsRaw);
}
function formatToolBody(variant, argsRaw) {
  if (argsRaw === "") return null;
  const parsed = parseArgs(argsRaw);
  if (parsed === void 0) return argsRaw;
  if (variant === "code" && typeof parsed === "object" && parsed !== null) {
    const code = parsed.code;
    if (typeof code === "string" && code !== "") return code;
  }
  return JSON.stringify(parsed, null, 2);
}
function reasoningText(text) {
  if (text[0] !== "<") return text;
  const opening = "<signature>";
  if (opening.startsWith(text)) return "";
  if (!text.startsWith(opening)) return text;
  const closing = "</signature>";
  const end = text.indexOf(closing, opening.length);
  if (end === -1) return "";
  let start = end + closing.length;
  while (start < text.length) {
    if (text[start] === "\n") start++;
    else if (text[start] === "\r" && text[start + 1] === "\n") start += 2;
    else break;
  }
  return text.slice(start);
}
function processTitle(summary, t) {
  const labels = summary.counts.slice(0, 3).map(({ kind }) => t(`message.stepProcess.done.${kind}`));
  const first = labels[0];
  if (first === void 0) return t("message.stepProcess.done.thinking");
  const continuation = (label) => label.charAt(0).toLowerCase() + label.slice(1);
  const second = labels[1];
  if (second === void 0) return first;
  if (labels.length === 2) {
    const prefix = t("message.stepProcess.sharedPrefix");
    const shared = prefix !== "" && first.startsWith(prefix) && second.startsWith(prefix);
    return t("message.stepProcess.joinTwo", { first, second: continuation(shared ? second.slice(prefix.length) : second) });
  }
  const title = [first, ...labels.slice(1).map(continuation)].join(t("message.stepProcess.comma"));
  return summary.counts.length > 3 ? t("message.stepProcess.more", { title }) : title;
}
function latestCompletedParagraphFirstLine(text) {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd = nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}
export {
  classifyTool,
  deriveSummary,
  formatToolBody,
  latestCompletedParagraphFirstLine,
  processTitle,
  reasoningText
};

/*
ZCode - https://github.com/zai-org/ZCode
Revision: c5904686ea8341826b3affe5d993d06a134fa779
License: Apache-2.0 (LICENSE)

Copied sources:
packages/shared/src/tool-identity.ts -> tool-identity.ts (unchanged)
packages/ui/src/lib/toolIdentity.ts -> toolIdentity.ts (local import paths)
packages/ui/src/lib/askUserQuestion.ts -> askUserQuestion.ts (unchanged)
packages/ui/src/lib/mapToolStatus.ts -> mapToolStatus.ts (standalone state type)
packages/shared/src/tool-plan-adapter.ts -> tool-plan-adapter.ts (unchanged; type imports removed by build)
packages/ui/src/ToolCallBlocks/renderers/execute.tsx -> execute-command.ts (getExecuteSecondaryText only)
Gateway adaptation: process-model.ts and console-process.js.


                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2026 Z.AI Co., Ltd

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

*/
// vendor/zcode/tool-identity.ts
var ZCODE_KNOWN_TOOL_NAMES = [
  "Read",
  "Write",
  "Edit",
  "ApplyPatch",
  "Bash",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "web_search",
  "TodoRead",
  "TodoWrite",
  "GoalRead",
  "ReadSessionContext",
  "AskUserQuestion",
  "SendMessage",
  "RespondToCoordinator",
  "TaskOutput",
  "TaskStop",
  "js",
  "js_reset",
  "js_add_node_module_dir",
  "mcp__node_repl__js",
  "mcp__node_repl__js_reset",
  "mcp__node_repl__js_add_node_module_dir",
  "Agent",
  "Task",
  "Skill",
  "CreateWorkflow",
  // 修订入口：登记进 workflow family 让确认窗
  // 按 family 选中运行确认块；工具行侧则按名先分流（resolveRenderer.ts），family 兜底不会吞掉它。
  "AmendWorkflow",
  // 留白补全（docs/dynamic-workflow/launch.md「The `FillWorkflowHole` tool」）：同 AmendWorkflow 登记进
  // workflow family——确认窗按 family 选运行确认块；工具行侧按名先分流到 CreateWorkflow 渲染器换留白词汇。
  "FillWorkflowHole",
  // wire 名就是 snake_case 的 submit_result（仓库里唯一一个），下划线必须字面在场：
  // 未登记时 UI identity 退回 unknown，动态工作流 actor 的提交会落到 raw fallback renderer。
  "submit_result"
];
var TOOL_FAMILY_BY_NAME = {
  Read: "file-read",
  Write: "file-write",
  Edit: "file-write",
  ApplyPatch: "file-write",
  Bash: "shell",
  Glob: "search",
  Grep: "search",
  WebFetch: "web-fetch",
  WebSearch: "search",
  web_search: "search",
  TodoRead: "todo",
  TodoWrite: "todo",
  GoalRead: "goal",
  ReadSessionContext: "session-context",
  AskUserQuestion: "ask-user-question",
  SendMessage: "message",
  RespondToCoordinator: "message",
  TaskOutput: "task-control",
  // TaskStop 未登记时 UI identity 会退回 unknown，最终落到 raw fallback renderer。
  TaskStop: "task-control",
  js: "node-repl",
  js_reset: "node-repl",
  js_add_node_module_dir: "node-repl",
  // node_repl 由 MCP 暴露，进入 UI 的工具名因此带 MCP 前缀。
  // 若这里只登记旧 built-in 名称，专用 REPL renderer 会退回 unknown fallback。
  mcp__node_repl__js: "node-repl",
  mcp__node_repl__js_reset: "node-repl",
  mcp__node_repl__js_add_node_module_dir: "node-repl",
  Agent: "agent",
  Task: "agent",
  Skill: "skill",
  CreateWorkflow: "workflow",
  AmendWorkflow: "workflow",
  FillWorkflowHole: "workflow",
  submit_result: "workflow"
};
var TOOL_NAME_BY_LOWER = new Map(
  ZCODE_KNOWN_TOOL_NAMES.map((toolName) => [toolName.toLowerCase(), toolName])
);
function normalizeZCodeToolName(value) {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  return TOOL_NAME_BY_LOWER.get(normalized.toLowerCase()) ?? null;
}
function getZCodeToolFamilyForName(value) {
  const toolName = normalizeZCodeToolName(value);
  return toolName ? TOOL_FAMILY_BY_NAME[toolName] : null;
}

// vendor/zcode/askUserQuestion.ts
var CUSTOM_INPUT_FLAGS = [
  "requiresInput",
  "customInput",
  "isCustom",
  "freeText",
  "allowFreeText"
];
var CUSTOM_INPUT_LABEL_PATTERN = /(其他|其它|自定义|自行|自己|补充|填写|填入|输入|other|custom|free\s*text|specify|write\s*in)/i;
function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return void 0;
}
function readBoolean(record, keys) {
  return keys.some((key) => record[key] === true);
}
function normalizeOption(value, index) {
  if (typeof value === "string") {
    return {
      id: `option-${index}`,
      label: value,
      requiresInput: false
    };
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  const label = readString(value, ["label", "name", "title", "text", "value"]) ?? JSON.stringify(value);
  const id = readString(value, ["id", "optionId", "value", "key"]) ?? label;
  const placeholder = readString(value, [
    "placeholder",
    "customInputPlaceholder",
    "freeTextPlaceholder",
    "inputPlaceholder"
  ]);
  return {
    id,
    label,
    description: readString(value, ["description", "detail", "help", "hint"]),
    placeholder,
    requiresInput: readBoolean(value, CUSTOM_INPUT_FLAGS) || index >= 0 && placeholder !== void 0
  };
}
function isImplicitCustomInputOption(option) {
  if (!option) {
    return false;
  }
  return CUSTOM_INPUT_LABEL_PATTERN.test(option.label);
}
function readQuestions(input) {
  if (!isPlainRecord(input)) {
    return [];
  }
  const questions = input.questions;
  if (Array.isArray(questions)) {
    return questions;
  }
  return typeof input.question === "string" && Array.isArray(input.options) ? [input] : [];
}
function readAnswers(input) {
  if (!isPlainRecord(input)) {
    return void 0;
  }
  const answers = input.answers;
  return isPlainRecord(answers) ? answers : void 0;
}
function normalizeQuestion(value, index) {
  if (!isPlainRecord(value)) {
    return null;
  }
  const question = readString(value, ["question", "prompt", "label", "title", "text"]);
  if (!question) {
    return null;
  }
  const rawOptions = Array.isArray(value.options) ? value.options : [];
  const options = rawOptions.map((option, optionIndex) => normalizeOption(option, optionIndex)).filter((option) => option !== null);
  const questionPlaceholder = readString(value, [
    "customInputPlaceholder",
    "freeTextPlaceholder",
    "inputPlaceholder"
  ]);
  const lastOption = options.at(-1);
  const lastOptionIsCustomInput = lastOption !== void 0 && (lastOption.requiresInput === true || isImplicitCustomInputOption(lastOption));
  const customInput = lastOptionIsCustomInput && lastOption ? {
    ...lastOption,
    placeholder: lastOption.placeholder ?? lastOption.label,
    requiresInput: true
  } : questionPlaceholder ? {
    id: `custom-${index}`,
    label: questionPlaceholder,
    placeholder: questionPlaceholder,
    requiresInput: true
  } : void 0;
  const normalizedOptions = lastOptionIsCustomInput ? options.slice(0, -1) : options;
  const type = value.multiple === true || value.multiSelect === true || value.type === "multiple" || value.type === "multi" ? "multiple" : "single";
  return {
    id: readString(value, ["id", "key", "name"]) ?? `question-${index}`,
    question,
    type,
    options: normalizedOptions,
    customInput
  };
}
function normalizeAskUserQuestionInput(input) {
  return {
    questions: readQuestions(input).map((question, index) => normalizeQuestion(question, index)).filter((question) => question !== null),
    answers: readAnswers(input)
  };
}
function readAskUserQuestionInput(value) {
  if (readQuestions(value.input).length > 0) {
    return value.input;
  }
  if (isPlainRecord(value.raw)) {
    if (readQuestions(value.raw.rawInput).length > 0) {
      return value.raw.rawInput;
    }
    if (readQuestions(value.raw.input).length > 0) {
      return value.raw.input;
    }
  }
  return value.input;
}

// vendor/zcode/tool-plan-adapter.ts
var TODO_TOOL_NAME_PATTERN = /(?:^|[_\s-])(?:todo[_\s-]*(?:read|write)|update[_\s-]*plan)(?:$|[_\s-])/i;
var PLAN_COLLECTION_KEYS = ["todos", "plan", "steps", "items"];
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString2(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function normalizePlanStatus(value) {
  const status = readString2(value)?.replace(/-/g, "_").toLowerCase();
  if (status === "pending" || status === "in_progress" || status === "completed") {
    return status;
  }
  return null;
}
function parsePlanStep(value, index) {
  if (typeof value === "string") {
    const title2 = value.trim();
    return title2 ? { id: title2, title: title2, status: index === 0 ? "in_progress" : "pending" } : null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const title = readString2(value.content) ?? readString2(value.step) ?? readString2(value.title) ?? readString2(value.text) ?? readString2(value.activeForm);
  const status = normalizePlanStatus(value.status);
  if (!title || !status) {
    return null;
  }
  return {
    id: readString2(value.id) ?? title,
    title,
    status
  };
}
function parseJsonValue(value) {
  try {
    return JSON.parse(value);
  } catch {
    return void 0;
  }
}
function readPlanCollection(input) {
  const value = typeof input === "string" ? parseJsonValue(input) : input;
  if (!isRecord(value)) {
    return null;
  }
  for (const key of PLAN_COLLECTION_KEYS) {
    const collection = value[key];
    if (Array.isArray(collection)) {
      return collection;
    }
  }
  return null;
}
function extractPlanStepsFromValue(value) {
  const collection = readPlanCollection(value);
  if (!collection || collection.length === 0) {
    return null;
  }
  const steps = collection.map((item, index) => parsePlanStep(item, index)).filter((step) => step !== null);
  return steps.length === collection.length ? steps : null;
}
function collectOutputCandidates(output) {
  const candidates = [output];
  const parsedOutput = typeof output === "string" ? parseJsonValue(output) : void 0;
  if (parsedOutput !== void 0) {
    candidates.push(parsedOutput);
  }
  if (isRecord(output)) {
    for (const key of ["content", "output", "result"]) {
      const value = output[key];
      candidates.push(value);
      if (typeof value === "string") {
        const parsedValue = parseJsonValue(value);
        if (parsedValue !== void 0) {
          candidates.push(parsedValue);
        }
      }
    }
  }
  return candidates;
}
function isTodoPlanToolName(value) {
  return typeof value === "string" && TODO_TOOL_NAME_PATTERN.test(value.trim());
}
function extractPlanStepsFromToolInput(params) {
  const fingerprint = [params.title, params.kind].filter(Boolean).join(" ");
  if (!isTodoPlanToolName(fingerprint)) {
    return null;
  }
  return extractPlanStepsFromValue(params.input);
}
function extractPlanStepsFromToolOutput(params) {
  const fingerprint = [params.title, params.kind].filter(Boolean).join(" ");
  if (!isTodoPlanToolName(fingerprint)) {
    return null;
  }
  for (const candidate of collectOutputCandidates(params.output)) {
    const steps = extractPlanStepsFromValue(candidate);
    if (steps) {
      return steps;
    }
  }
  return null;
}

// vendor/zcode/toolIdentity.ts
var UNKNOWN_TOOL_IDENTITY = {
  toolName: null,
  family: "unknown",
  source: "unknown",
  isLegacy: false
};
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readString3(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : void 0;
}
function readNestedString(value, path) {
  let current = value;
  for (const key of path) {
    if (!isRecord2(current)) {
      return void 0;
    }
    current = current[key];
  }
  return readString3(current);
}
function normalizeLegacyToken(value) {
  return value?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
}
function identityFromKnownToolName(value, source) {
  if (["fetch", "web_fetch"].includes(normalizeLegacyToken(value))) {
    return identityFromLegacyFamily(value?.trim() ?? "WebFetch", "web-fetch", source);
  }
  const toolName = normalizeZCodeToolName(value);
  if (!toolName) {
    return null;
  }
  const family = getZCodeToolFamilyForName(toolName);
  if (!family) {
    return null;
  }
  return {
    toolName,
    family,
    source,
    isLegacy: false
  };
}
function identityFromLegacyFamily(toolName, family, source) {
  return {
    toolName,
    family,
    source,
    isLegacy: true
  };
}
function readRawToolNameCandidates(raw) {
  return {
    direct: readNestedString(raw, ["toolName"]) ?? readNestedString(raw, ["tool_name"]) ?? readNestedString(raw, ["name"]),
    zcode: readNestedString(raw, ["_meta", "zcode", "toolName"]),
    claudeCode: readNestedString(raw, ["_meta", "claudeCode", "toolName"]),
    rawKind: readNestedString(raw, ["kind"]),
    rawTitle: readNestedString(raw, ["title"])
  };
}
function isLegacyAgentTool(toolCall, rawNames) {
  const kind = normalizeLegacyToken(toolCall.kind);
  const title = normalizeLegacyToken(toolCall.title);
  const rawDirect = normalizeLegacyToken(rawNames.direct);
  const rawZCode = normalizeLegacyToken(rawNames.zcode);
  const rawClaude = normalizeLegacyToken(rawNames.claudeCode);
  return rawClaude === "agent" || rawClaude === "task" || rawZCode === "agent" || rawZCode === "spawn_agent" || rawDirect === "agent" || rawDirect === "spawn_agent" || kind === "agent" || kind === "spawn_agent" || kind === "think" && (title === "agent" || title === "task") || kind === "think" && isRecord2(toolCall.input) && typeof toolCall.input.subagent_type === "string";
}
function isLegacySkillTool(toolCall, rawNames) {
  const kind = normalizeLegacyToken(toolCall.kind);
  const title = normalizeLegacyToken(toolCall.title);
  const rawClaude = normalizeLegacyToken(rawNames.claudeCode);
  return rawClaude === "skill" || title === "skill" || kind === "skill" || kind === "other" && isRecord2(toolCall.input) && typeof toolCall.input.skill === "string";
}
function hasAskUserQuestionPayload(toolCall) {
  return normalizeAskUserQuestionInput(readAskUserQuestionInput(toolCall)).questions.length > 0;
}
function isLegacyGoalToolToken(value) {
  return value === "goalcreate" || value === "goalupdate";
}
function resolveLegacyKindFamily(kind) {
  if (/^(?:read|view|open|cat|head|tail|read_file)(?:_|$)/i.test(kind)) {
    return "file-read";
  }
  if (/(?:^|_)(?:edit|patch|replace|multi_edit|multiedit|write|create|save|apply_patch)(?:_|$)/i.test(
    kind
  )) {
    return "file-write";
  }
  if (/^(?:execute|run|exec|bash|shell|command|terminal)(?:_|$)/i.test(kind)) {
    return "shell";
  }
  if (/^(?:fetch|web_fetch|webfetch)$/i.test(kind)) {
    return "web-fetch";
  }
  if (/^(?:search|grep|find|fetch|web_search|web_fetch|webfetch|query|lookup|glob|list|ls|dir|tree)(?:_|$)/i.test(
    kind
  )) {
    return "search";
  }
  if (/^(?:explore|inspect)(?:_|$)/i.test(kind)) {
    return "explore";
  }
  return null;
}
function isPlanModeExitToken(value) {
  return value === "switch_mode" || value === "switchmode" || value === "exited_plan_mode" || value === "exitedplanmode" || value === "exit_plan_mode" || value === "exitplanmode";
}
function resolveToolCallIdentity(toolCall) {
  const rawNames = readRawToolNameCandidates(toolCall.raw);
  const normalizedKind = normalizeLegacyToken(toolCall.kind);
  const normalizedTitle = normalizeLegacyToken(toolCall.title);
  if (normalizedKind === "explore") {
    return identityFromLegacyFamily("Explore", "explore", "legacy-kind");
  }
  for (const candidate of [
    { value: toolCall.toolName, source: "toolName" },
    { value: toolCall.kind, source: "kind" },
    { value: rawNames.direct, source: "raw" },
    { value: rawNames.zcode, source: "raw-zcode-meta" }
  ]) {
    const identity = identityFromKnownToolName(candidate.value, candidate.source);
    if (identity) {
      return identity;
    }
  }
  if (isLegacyAgentTool(toolCall, rawNames)) {
    return identityFromLegacyFamily(
      rawNames.direct ?? rawNames.zcode ?? rawNames.claudeCode ?? "Agent",
      "agent",
      "legacy-payload"
    );
  }
  const titleIdentity = identityFromKnownToolName(toolCall.title, "title");
  if (titleIdentity) {
    return titleIdentity;
  }
  if ([
    toolCall.toolName,
    toolCall.kind,
    toolCall.title,
    rawNames.direct,
    rawNames.rawKind,
    rawNames.rawTitle
  ].filter((value) => typeof value === "string").some(isTodoPlanToolName)) {
    return identityFromLegacyFamily("TodoWrite", "todo", "legacy-title");
  }
  if (
    // GoalCreate/GoalUpdate 已不再是现役模型工具，但历史 session 仍可能有这些
    // tool call；这里作为 legacy goal 渲染，避免重新把它们放回 shared known tool list。
    [
      toolCall.toolName,
      toolCall.kind,
      toolCall.title,
      rawNames.direct,
      rawNames.rawKind,
      rawNames.rawTitle
    ].filter((value) => typeof value === "string").map(normalizeLegacyToken).some(isLegacyGoalToolToken)
  ) {
    return identityFromLegacyFamily(
      toolCall.toolName?.trim() ?? toolCall.kind?.trim() ?? "GoalUpdate",
      "goal",
      "legacy-title"
    );
  }
  if (normalizedTitle === "enterplanmode" || normalizeLegacyToken(rawNames.claudeCode) === "enterplanmode") {
    return identityFromLegacyFamily("EnterPlanMode", "plan-guidance", "legacy-title");
  }
  if (
    // 当前 ZCode Agent 传给 app 的 plan mode 退出工具是 ExitPlanMode，
    // normalize 后没有下划线；旧兼容只认 switch_mode / Exited Plan Mode，导致计划卡片走 fallback。
    [
      toolCall.toolName,
      toolCall.kind,
      toolCall.title,
      rawNames.direct,
      rawNames.zcode,
      rawNames.claudeCode,
      rawNames.rawKind,
      rawNames.rawTitle
    ].filter((value) => typeof value === "string").map(normalizeLegacyToken).some(isPlanModeExitToken)
  ) {
    return identityFromLegacyFamily("switch_mode", "switch-mode", "legacy-kind");
  }
  if (isLegacySkillTool(toolCall, rawNames)) {
    return identityFromLegacyFamily("Skill", "skill", "legacy-payload");
  }
  if (normalizedKind === "ask_question" || normalizedTitle === "askuserquestion" || normalizeLegacyToken(rawNames.claudeCode) === "askuserquestion" || hasAskUserQuestionPayload(toolCall)) {
    return identityFromLegacyFamily("AskUserQuestion", "ask-user-question", "legacy-payload");
  }
  const legacyKindFamily = resolveLegacyKindFamily(normalizedKind);
  if (legacyKindFamily) {
    return identityFromLegacyFamily(toolCall.kind?.trim() ?? null, legacyKindFamily, "legacy-kind");
  }
  const titlePrefixFamily = resolveLegacyKindFamily(
    normalizeLegacyToken(toolCall.title).split("_")[0] ?? ""
  );
  if (titlePrefixFamily === "file-read") {
    return identityFromLegacyFamily(toolCall.title?.trim() ?? null, "file-read", "legacy-title");
  }
  const claudeIdentity = identityFromKnownToolName(rawNames.claudeCode, "raw-claude-meta");
  if (claudeIdentity) {
    return {
      ...claudeIdentity,
      isLegacy: true
    };
  }
  return UNKNOWN_TOOL_IDENTITY;
}

// vendor/zcode/mapToolStatus.ts
var statusMap = {
  pending: "input-streaming",
  in_progress: "input-available",
  completed: "output-available",
  failed: "output-error",
  stopped: "output-error",
  denied: "output-denied"
  // todo ZCode schema 定义里没这个字段
};
function mapToolStatus(status) {
  return statusMap[status] ?? "input-streaming";
}

// vendor/zcode/execute-command.ts
function getExecuteSecondaryText(input) {
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : void 0;
  }
  if (Array.isArray(input) && input.every((item) => typeof item === "string")) {
    const parts = input.map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0) {
      return void 0;
    }
    const shellCommandIndex = parts.findIndex((part) => part === "-lc");
    if (shellCommandIndex >= 0 && parts[shellCommandIndex + 1]) {
      return parts[shellCommandIndex + 1];
    }
    return parts.join(" ");
  }
  if (typeof input !== "object" || input === null) {
    return void 0;
  }
  const record = input;
  const parsedCommand = record.parsed_cmd;
  if (Array.isArray(parsedCommand)) {
    for (const item of parsedCommand) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
        continue;
      }
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const parsedRecord = item;
      if (typeof parsedRecord.cmd === "string" && parsedRecord.cmd.trim().length > 0) {
        return parsedRecord.cmd.trim();
      }
    }
  }
  for (const key of ["command", "cmd", "script", "parsed_cmd"]) {
    const candidate = record[key];
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return void 0;
}

// vendor/zcode/process-model.ts
var aliases = {
  exec_command: "Bash",
  execute: "Bash",
  shell: "Bash",
  shell_command: "Bash",
  pwsh: "Bash",
  powershell: "Bash",
  bash: "Bash",
  sh: "Bash",
  cmd: "Bash",
  zsh: "Bash",
  fish: "Bash",
  run_command: "Bash",
  run_terminal_cmd: "Bash",
  read_file: "Read",
  read_text_file: "Read",
  view_file: "Read",
  read_image: "Read",
  view_image: "Read",
  imageview: "Read",
  write_file: "Write",
  write_to_file: "Write",
  create_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  apply_patch: "ApplyPatch",
  patch: "ApplyPatch",
  grep_search: "Grep",
  search_files: "Grep",
  file_search: "Glob",
  find_by_name: "Glob",
  list_dir: "Glob",
  list_directory: "Glob",
  ls: "Glob",
  web_fetch: "WebFetch",
  fetch: "WebFetch",
  read_url_content: "WebFetch",
  web_search: "WebSearch",
  search_web: "WebSearch",
  todo_write: "TodoWrite",
  todowrite: "TodoWrite",
  update_plan: "TodoWrite",
  write_todos: "TodoWrite",
  spawn_agent: "Agent",
  invoke_subagent: "Agent",
  subagent: "Agent",
  cross_harness_start: "Agent",
  cross_harness_followup: "Agent",
  wait_agent: "TaskOutput",
  cross_harness_wait: "TaskOutput",
  cross_harness_status: "TaskOutput",
  send_message: "SendMessage",
  cross_harness_stop: "TaskStop",
  ask_question: "AskUserQuestion",
  request_user_input: "AskUserQuestion",
  create_workflow: "CreateWorkflow",
  "\u8FD0\u884C\u547D\u4EE4": "Bash",
  "\u6267\u884C\u547D\u4EE4": "Bash",
  "\u8BFB\u53D6\u6587\u4EF6": "Read",
  "\u7F16\u8F91\u6587\u4EF6": "Edit",
  "\u67E5\u770B\u56FE\u7247": "Read",
  "\u641C\u7D22": "Grep"
};
function processToolIdentity(source) {
  const name = source.toolName || source.title || "";
  const leaf = name.replace(/\.exe$/i, "").replace(/^.*(?:__|\.)/, "").toLowerCase();
  return resolveToolCallIdentity({ toolName: aliases[leaf] || name, kind: source.toolKind, title: source.title });
}
function processToolState(status, { started = false, ended = false, running = false } = {}) {
  if (["cancelled", "canceled", "interrupted", "aborted", "stopped"].includes(status)) return "stopped";
  const canonical = { ok: "completed", success: "completed", error: "failed", running: "in_progress", queued: "pending", preparing: "pending" };
  if (!status) return ended ? "ok" : started && running ? "running" : "unknown";
  const mapped = mapToolStatus(canonical[status] || status);
  if (mapped === "output-error" || mapped === "output-denied") return "error";
  if (mapped === "output-available") return "ok";
  if (mapped === "input-available") return running ? "running" : "unknown";
  return ["pending", "queued", "preparing"].includes(status) ? "preparing" : "unknown";
}
export {
  extractPlanStepsFromToolInput,
  extractPlanStepsFromToolOutput,
  getExecuteSecondaryText,
  processToolIdentity,
  processToolState
};

/* DSH-MODEL-END */
