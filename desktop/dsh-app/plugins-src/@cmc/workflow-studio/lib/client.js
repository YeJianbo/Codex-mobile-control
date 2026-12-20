// @cmc/workflow-studio — built from plugins-src/@cmc/workflow-studio/src/client.tsx by
// dsh-app/build-cmc-plugins.mjs (esbuild). Do not edit this generated file.
window.__ModuleLoader__.load({
	id: "@cmc/workflow-studio",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
/*! ZCode workflow UI, zai-org/ZCode 82a618d, Apache-2.0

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
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// ../../components/local-console/node_modules/clsx/dist/clsx.mjs
function r(e) {
  var t, f, n = "";
  if ("string" == typeof e || "number" == typeof e) n += e;
  else if ("object" == typeof e) if (Array.isArray(e)) {
    var o = e.length;
    for (t = 0; t < o; t++) e[t] && (f = r(e[t])) && (n && (n += " "), n += f);
  } else for (f in e) e[f] && (n && (n += " "), n += f);
  return n;
}
function clsx() {
  for (var e, t, f = 0, n = "", o = arguments.length; f < o; f++) (e = arguments[f]) && (t = r(e)) && (n && (n += " "), n += t);
  return n;
}
var init_clsx = __esm({
  "../../components/local-console/node_modules/clsx/dist/clsx.mjs"() {
  }
});

// ../../components/local-console/node_modules/tailwind-merge/dist/bundle-mjs.mjs
var concatArrays, createClassValidatorObject, createClassPartObject, CLASS_PART_SEPARATOR, EMPTY_CONFLICTS, ARBITRARY_PROPERTY_PREFIX, createClassGroupUtils, getGroupRecursive, getGroupIdForArbitraryProperty, createClassMap, processClassGroups, processClassesRecursively, processClassDefinition, processStringDefinition, processFunctionDefinition, processObjectDefinition, getPart, isThemeGetter, createLruCache, IMPORTANT_MODIFIER, MODIFIER_SEPARATOR, EMPTY_MODIFIERS, createResultObject, createParseClassName, createSortModifiers, createConfigUtils, createPostfixLookupClassGroupIds, SPLIT_CLASSES_REGEX, mergeClassList, twJoin, toValue, createTailwindMerge, fallbackThemeArr, fromTheme, arbitraryValueRegex, arbitraryVariableRegex, fractionRegex, tshirtUnitRegex, lengthUnitRegex, fontRelativeLengthRegex, colorFunctionRegex, maskPositionRegex, shadowRegex, imageRegex, isFraction, isNumber, isInteger, isPercent, isTshirtSize, isAny, isLengthOnly, isMaskPosition, isNever, isShadow, isImage, isAnyNonArbitrary, isNamedContainerQuery, isArbitrarySize, isArbitraryValue, isArbitraryLength, isArbitraryMaskPosition, isArbitraryNumber, isArbitraryWeight, isArbitraryFamilyName, isArbitraryPosition, isArbitraryImage, isArbitraryShadow, isArbitraryVariable, isArbitraryVariableLength, isArbitraryVariableMaskPosition, isArbitraryVariableFamilyName, isArbitraryVariablePosition, isArbitraryVariableSize, isArbitraryVariableImage, isArbitraryVariableShadow, isArbitraryVariableWeight, getIsArbitraryValue, getIsArbitraryVariable, isLabelPosition, isLabelImage, isLabelSize, isLabelLength, isLabelMaskPosition, isLabelNumber, isLabelFamilyName, isLabelWeight, isLabelShadow, getDefaultConfig, mergeConfigs, overrideProperty, overrideConfigProperties, mergeConfigProperties, mergeArrayProperties, extendTailwindMerge;
var init_bundle_mjs = __esm({
  "../../components/local-console/node_modules/tailwind-merge/dist/bundle-mjs.mjs"() {
    concatArrays = (array1, array2) => {
      const combinedArray = new Array(array1.length + array2.length);
      for (let i = 0; i < array1.length; i++) {
        combinedArray[i] = array1[i];
      }
      for (let i = 0; i < array2.length; i++) {
        combinedArray[array1.length + i] = array2[i];
      }
      return combinedArray;
    };
    createClassValidatorObject = (classGroupId, validator) => ({
      classGroupId,
      validator
    });
    createClassPartObject = (nextPart = /* @__PURE__ */ new Map(), validators = null, classGroupId) => ({
      nextPart,
      validators,
      classGroupId
    });
    CLASS_PART_SEPARATOR = "-";
    EMPTY_CONFLICTS = [];
    ARBITRARY_PROPERTY_PREFIX = "arbitrary..";
    createClassGroupUtils = (config) => {
      const classMap = createClassMap(config);
      const {
        conflictingClassGroups,
        conflictingClassGroupModifiers
      } = config;
      const getClassGroupId = (className) => {
        if (className.startsWith("[") && className.endsWith("]")) {
          return getGroupIdForArbitraryProperty(className);
        }
        const classParts = className.split(CLASS_PART_SEPARATOR);
        const startIndex = classParts[0] === "" && classParts.length > 1 ? 1 : 0;
        return getGroupRecursive(classParts, startIndex, classMap);
      };
      const getConflictingClassGroupIds = (classGroupId, hasPostfixModifier) => {
        if (hasPostfixModifier) {
          const modifierConflicts = conflictingClassGroupModifiers[classGroupId];
          const baseConflicts = conflictingClassGroups[classGroupId];
          if (modifierConflicts) {
            if (baseConflicts) {
              return concatArrays(baseConflicts, modifierConflicts);
            }
            return modifierConflicts;
          }
          return baseConflicts || EMPTY_CONFLICTS;
        }
        return conflictingClassGroups[classGroupId] || EMPTY_CONFLICTS;
      };
      return {
        getClassGroupId,
        getConflictingClassGroupIds
      };
    };
    getGroupRecursive = (classParts, startIndex, classPartObject) => {
      const classPathsLength = classParts.length - startIndex;
      if (classPathsLength === 0) {
        return classPartObject.classGroupId;
      }
      const currentClassPart = classParts[startIndex];
      const nextClassPartObject = classPartObject.nextPart.get(currentClassPart);
      if (nextClassPartObject) {
        const result = getGroupRecursive(classParts, startIndex + 1, nextClassPartObject);
        if (result) return result;
      }
      const validators = classPartObject.validators;
      if (validators === null) {
        return void 0;
      }
      const classRest = startIndex === 0 ? classParts.join(CLASS_PART_SEPARATOR) : classParts.slice(startIndex).join(CLASS_PART_SEPARATOR);
      const validatorsLength = validators.length;
      for (let i = 0; i < validatorsLength; i++) {
        const validatorObj = validators[i];
        if (validatorObj.validator(classRest)) {
          return validatorObj.classGroupId;
        }
      }
      return void 0;
    };
    getGroupIdForArbitraryProperty = (className) => className.slice(1, -1).indexOf(":") === -1 ? void 0 : (() => {
      const content = className.slice(1, -1);
      const colonIndex = content.indexOf(":");
      const property = content.slice(0, colonIndex);
      return property ? ARBITRARY_PROPERTY_PREFIX + property : void 0;
    })();
    createClassMap = (config) => {
      const {
        theme,
        classGroups
      } = config;
      return processClassGroups(classGroups, theme);
    };
    processClassGroups = (classGroups, theme) => {
      const classMap = createClassPartObject();
      for (const classGroupId in classGroups) {
        const group = classGroups[classGroupId];
        processClassesRecursively(group, classMap, classGroupId, theme);
      }
      return classMap;
    };
    processClassesRecursively = (classGroup, classPartObject, classGroupId, theme) => {
      const len = classGroup.length;
      for (let i = 0; i < len; i++) {
        const classDefinition = classGroup[i];
        processClassDefinition(classDefinition, classPartObject, classGroupId, theme);
      }
    };
    processClassDefinition = (classDefinition, classPartObject, classGroupId, theme) => {
      if (typeof classDefinition === "string") {
        processStringDefinition(classDefinition, classPartObject, classGroupId);
        return;
      }
      if (typeof classDefinition === "function") {
        processFunctionDefinition(classDefinition, classPartObject, classGroupId, theme);
        return;
      }
      processObjectDefinition(classDefinition, classPartObject, classGroupId, theme);
    };
    processStringDefinition = (classDefinition, classPartObject, classGroupId) => {
      const classPartObjectToEdit = classDefinition === "" ? classPartObject : getPart(classPartObject, classDefinition);
      classPartObjectToEdit.classGroupId = classGroupId;
    };
    processFunctionDefinition = (classDefinition, classPartObject, classGroupId, theme) => {
      if (isThemeGetter(classDefinition)) {
        processClassesRecursively(classDefinition(theme), classPartObject, classGroupId, theme);
        return;
      }
      if (classPartObject.validators === null) {
        classPartObject.validators = [];
      }
      classPartObject.validators.push(createClassValidatorObject(classGroupId, classDefinition));
    };
    processObjectDefinition = (classDefinition, classPartObject, classGroupId, theme) => {
      const entries = Object.entries(classDefinition);
      const len = entries.length;
      for (let i = 0; i < len; i++) {
        const [key, value] = entries[i];
        processClassesRecursively(value, getPart(classPartObject, key), classGroupId, theme);
      }
    };
    getPart = (classPartObject, path) => {
      let current = classPartObject;
      const parts = path.split(CLASS_PART_SEPARATOR);
      const len = parts.length;
      for (let i = 0; i < len; i++) {
        const part = parts[i];
        let next = current.nextPart.get(part);
        if (!next) {
          next = createClassPartObject();
          current.nextPart.set(part, next);
        }
        current = next;
      }
      return current;
    };
    isThemeGetter = (func) => "isThemeGetter" in func && func.isThemeGetter === true;
    createLruCache = (maxCacheSize) => {
      if (maxCacheSize < 1) {
        return {
          get: () => void 0,
          set: () => {
          }
        };
      }
      let cacheSize = 0;
      let cache = /* @__PURE__ */ Object.create(null);
      let previousCache = /* @__PURE__ */ Object.create(null);
      const update = (key, value) => {
        cache[key] = value;
        cacheSize++;
        if (cacheSize > maxCacheSize) {
          cacheSize = 0;
          previousCache = cache;
          cache = /* @__PURE__ */ Object.create(null);
        }
      };
      return {
        get(key) {
          let value = cache[key];
          if (value !== void 0) {
            return value;
          }
          if ((value = previousCache[key]) !== void 0) {
            update(key, value);
            return value;
          }
        },
        set(key, value) {
          if (key in cache) {
            cache[key] = value;
          } else {
            update(key, value);
          }
        }
      };
    };
    IMPORTANT_MODIFIER = "!";
    MODIFIER_SEPARATOR = ":";
    EMPTY_MODIFIERS = [];
    createResultObject = (modifiers, hasImportantModifier, baseClassName, maybePostfixModifierPosition, isExternal) => ({
      modifiers,
      hasImportantModifier,
      baseClassName,
      maybePostfixModifierPosition,
      isExternal
    });
    createParseClassName = (config) => {
      const {
        prefix,
        experimentalParseClassName
      } = config;
      let parseClassName = (className) => {
        const modifiers = [];
        let bracketDepth = 0;
        let parenDepth = 0;
        let modifierStart = 0;
        let postfixModifierPosition;
        const len = className.length;
        for (let index = 0; index < len; index++) {
          const currentCharacter = className[index];
          if (bracketDepth === 0 && parenDepth === 0) {
            if (currentCharacter === MODIFIER_SEPARATOR) {
              modifiers.push(className.slice(modifierStart, index));
              modifierStart = index + 1;
              continue;
            }
            if (currentCharacter === "/") {
              postfixModifierPosition = index;
              continue;
            }
          }
          if (currentCharacter === "[") bracketDepth++;
          else if (currentCharacter === "]") bracketDepth--;
          else if (currentCharacter === "(") parenDepth++;
          else if (currentCharacter === ")") parenDepth--;
          else if (currentCharacter === "\\") index++;
          else if (currentCharacter === '"' || currentCharacter === "'") {
            while (++index < len) {
              const quotedCharacter = className[index];
              if (quotedCharacter === "\\") index++;
              else if (quotedCharacter === currentCharacter) break;
            }
          }
        }
        const baseClassNameWithImportantModifier = modifiers.length === 0 ? className : className.slice(modifierStart);
        let baseClassName = baseClassNameWithImportantModifier;
        let hasImportantModifier = false;
        if (baseClassNameWithImportantModifier.endsWith(IMPORTANT_MODIFIER)) {
          baseClassName = baseClassNameWithImportantModifier.slice(0, -1);
          hasImportantModifier = true;
        } else if (
          /**
           * In Tailwind CSS v3 the important modifier was at the start of the base class name. This is still supported for legacy reasons.
           * @see https://github.com/dcastil/tailwind-merge/issues/513#issuecomment-2614029864
           */
          baseClassNameWithImportantModifier.startsWith(IMPORTANT_MODIFIER)
        ) {
          baseClassName = baseClassNameWithImportantModifier.slice(1);
          hasImportantModifier = true;
        }
        const importantModifierOffset = hasImportantModifier && baseClassNameWithImportantModifier.startsWith(IMPORTANT_MODIFIER) ? IMPORTANT_MODIFIER.length : 0;
        const maybePostfixModifierPosition = postfixModifierPosition && postfixModifierPosition > modifierStart ? postfixModifierPosition - modifierStart - importantModifierOffset : void 0;
        return createResultObject(modifiers, hasImportantModifier, baseClassName, maybePostfixModifierPosition);
      };
      if (prefix) {
        const fullPrefix = prefix + MODIFIER_SEPARATOR;
        const parseClassNameOriginal = parseClassName;
        parseClassName = (className) => className.startsWith(fullPrefix) ? parseClassNameOriginal(className.slice(fullPrefix.length)) : createResultObject(EMPTY_MODIFIERS, false, className, void 0, true);
      }
      if (experimentalParseClassName) {
        const parseClassNameOriginal = parseClassName;
        parseClassName = (className) => experimentalParseClassName({
          className,
          parseClassName: parseClassNameOriginal
        });
      }
      return parseClassName;
    };
    createSortModifiers = (config) => {
      const modifierWeights = /* @__PURE__ */ new Map();
      config.orderSensitiveModifiers.forEach((mod, index) => {
        modifierWeights.set(mod, 1e6 + index);
      });
      return (modifiers) => {
        const result = [];
        let currentSegment = [];
        for (let i = 0; i < modifiers.length; i++) {
          const modifier = modifiers[i];
          const isArbitrary = modifier[0] === "[";
          const isOrderSensitive = modifierWeights.has(modifier);
          if (isArbitrary || isOrderSensitive) {
            if (currentSegment.length > 0) {
              currentSegment.sort();
              result.push(...currentSegment);
              currentSegment = [];
            }
            result.push(modifier);
          } else {
            currentSegment.push(modifier);
          }
        }
        if (currentSegment.length > 0) {
          currentSegment.sort();
          result.push(...currentSegment);
        }
        return result;
      };
    };
    createConfigUtils = (config) => ({
      cache: createLruCache(config.cacheSize),
      parseClassName: createParseClassName(config),
      sortModifiers: createSortModifiers(config),
      postfixLookupClassGroupIds: createPostfixLookupClassGroupIds(config),
      ...createClassGroupUtils(config)
    });
    createPostfixLookupClassGroupIds = (config) => {
      const lookup = /* @__PURE__ */ Object.create(null);
      const classGroupIds = config.postfixLookupClassGroups;
      if (classGroupIds) {
        for (let i = 0; i < classGroupIds.length; i++) {
          lookup[classGroupIds[i]] = true;
        }
      }
      return lookup;
    };
    SPLIT_CLASSES_REGEX = /\s+/;
    mergeClassList = (classList, configUtils) => {
      const {
        parseClassName,
        getClassGroupId,
        getConflictingClassGroupIds,
        sortModifiers,
        postfixLookupClassGroupIds
      } = configUtils;
      const classGroupsInConflict = [];
      const classNames = classList.trim().split(SPLIT_CLASSES_REGEX);
      let result = "";
      for (let index = classNames.length - 1; index >= 0; index -= 1) {
        const originalClassName = classNames[index];
        const {
          isExternal,
          modifiers,
          hasImportantModifier,
          baseClassName,
          maybePostfixModifierPosition
        } = parseClassName(originalClassName);
        if (isExternal) {
          result = originalClassName + (result.length > 0 ? " " + result : result);
          continue;
        }
        let hasPostfixModifier = !!maybePostfixModifierPosition;
        let classGroupId;
        if (hasPostfixModifier) {
          const baseClassNameWithoutPostfix = baseClassName.substring(0, maybePostfixModifierPosition);
          classGroupId = getClassGroupId(baseClassNameWithoutPostfix);
          const classGroupIdWithPostfix = classGroupId && postfixLookupClassGroupIds[classGroupId] ? getClassGroupId(baseClassName) : void 0;
          if (classGroupIdWithPostfix && classGroupIdWithPostfix !== classGroupId) {
            classGroupId = classGroupIdWithPostfix;
            hasPostfixModifier = false;
          }
        } else {
          classGroupId = getClassGroupId(baseClassName);
        }
        if (!classGroupId) {
          if (!hasPostfixModifier) {
            result = originalClassName + (result.length > 0 ? " " + result : result);
            continue;
          }
          classGroupId = getClassGroupId(baseClassName);
          if (!classGroupId) {
            result = originalClassName + (result.length > 0 ? " " + result : result);
            continue;
          }
          hasPostfixModifier = false;
        }
        const variantModifier = modifiers.length === 0 ? "" : modifiers.length === 1 ? modifiers[0] : sortModifiers(modifiers).join(":");
        const modifierId = hasImportantModifier ? variantModifier + IMPORTANT_MODIFIER : variantModifier;
        const classId = modifierId + classGroupId;
        if (classGroupsInConflict.indexOf(classId) > -1) {
          continue;
        }
        classGroupsInConflict.push(classId);
        const conflictGroups = getConflictingClassGroupIds(classGroupId, hasPostfixModifier);
        for (let i = 0; i < conflictGroups.length; ++i) {
          const group = conflictGroups[i];
          classGroupsInConflict.push(modifierId + group);
        }
        result = originalClassName + (result.length > 0 ? " " + result : result);
      }
      return result;
    };
    twJoin = (...classLists) => {
      let index = 0;
      let argument;
      let resolvedValue;
      let string = "";
      while (index < classLists.length) {
        if (argument = classLists[index++]) {
          if (resolvedValue = toValue(argument)) {
            string && (string += " ");
            string += resolvedValue;
          }
        }
      }
      return string;
    };
    toValue = (mix) => {
      if (typeof mix === "string") {
        return mix;
      }
      let resolvedValue;
      let string = "";
      for (let k = 0; k < mix.length; k++) {
        if (mix[k]) {
          if (resolvedValue = toValue(mix[k])) {
            string && (string += " ");
            string += resolvedValue;
          }
        }
      }
      return string;
    };
    createTailwindMerge = (createConfigFirst, ...createConfigRest) => {
      let configUtils;
      let cacheGet;
      let cacheSet;
      let functionToCall;
      const initTailwindMerge = (classList) => {
        const config = createConfigRest.reduce((previousConfig, createConfigCurrent) => createConfigCurrent(previousConfig), createConfigFirst());
        configUtils = createConfigUtils(config);
        cacheGet = configUtils.cache.get;
        cacheSet = configUtils.cache.set;
        functionToCall = tailwindMerge;
        return tailwindMerge(classList);
      };
      const tailwindMerge = (classList) => {
        const cachedResult = cacheGet(classList);
        if (cachedResult) {
          return cachedResult;
        }
        const result = mergeClassList(classList, configUtils);
        cacheSet(classList, result);
        return result;
      };
      functionToCall = initTailwindMerge;
      return (...args) => functionToCall(twJoin(...args));
    };
    fallbackThemeArr = [];
    fromTheme = (key) => {
      const themeGetter = (theme) => theme[key] || fallbackThemeArr;
      themeGetter.isThemeGetter = true;
      themeGetter.themeKey = key;
      return themeGetter;
    };
    arbitraryValueRegex = /^\[(?:(\w[\w-]*):)?(.+)\]$/i;
    arbitraryVariableRegex = /^\((?:(\w[\w-]*):)?(.+)\)$/i;
    fractionRegex = /^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/;
    tshirtUnitRegex = /^(\d+(\.\d+)?)?(xs|sm|md|lg|xl)$/;
    lengthUnitRegex = /\d+(%|px|r?em|[sdl]?v([hwib]|min|max)|pt|pc|in|cm|mm|Q|cap|ch|ex|r?lh|cq(w|h|i|b|min|max))|\b(calc|min|max|clamp)\(.+\)|^--spacing\(.+\)|^0$/;
    fontRelativeLengthRegex = /^[+-]?(?:\d*\.)?\d+(?:[eE][+-]?\d+)?(?:r?ic|r(?:cap|ch|ex))$/;
    colorFunctionRegex = /^(rgba?|hsla?|hwb|(ok)?(lab|lch)|color-mix|color|light-dark|contrast-color|device-cmyk|--alpha)\(.+\)$/i;
    maskPositionRegex = /^(?:_*[+-]?(?:\d|\.\d)|[\w-]+\(|_*(?:inherit|initial|revert(?:-layer)?|unset)_*$)/i;
    shadowRegex = /^(inset_)?-?((\d+)?\.?(\d+)[a-z]+|0)_-?((\d+)?\.?(\d+)[a-z]+|0)/;
    imageRegex = /^(url|image|image-set|cross-fade|element|(repeating-)?(linear|radial|conic)-gradient)\(.+\)$/;
    isFraction = (value) => fractionRegex.test(value);
    isNumber = (value) => !!value && !Number.isNaN(Number(value));
    isInteger = (value) => !!value && Number.isInteger(Number(value));
    isPercent = (value) => value.endsWith("%") && isNumber(value.slice(0, -1));
    isTshirtSize = (value) => tshirtUnitRegex.test(value);
    isAny = () => true;
    isLengthOnly = (value) => (
      // `colorFunctionRegex` check is necessary because color functions can have percentages in them which which would be incorrectly classified as lengths.
      // For example, `hsl(0 0% 0%)` would be classified as a length without this check.
      // I could also use lookbehind assertion in `lengthUnitRegex` but that isn't supported widely enough.
      (lengthUnitRegex.test(value) || fontRelativeLengthRegex.test(value)) && !colorFunctionRegex.test(value)
    );
    isMaskPosition = (value) => (
      // Mask stops default to positions for variables and non-color CSS functions, including angles, so color functions need to be excluded explicitly.
      maskPositionRegex.test(value) && !colorFunctionRegex.test(value)
    );
    isNever = () => false;
    isShadow = (value) => shadowRegex.test(value);
    isImage = (value) => imageRegex.test(value);
    isAnyNonArbitrary = (value) => !isArbitraryValue(value) && !isArbitraryVariable(value);
    isNamedContainerQuery = (value) => value.startsWith("@container") && (value[10] === "/" && value[11] !== void 0 || value[11] === "s" && value[16] !== void 0 && value.startsWith("-size/", 10) || value[11] === "n" && value[18] !== void 0 && value.startsWith("-normal/", 10));
    isArbitrarySize = (value) => getIsArbitraryValue(value, isLabelSize, isNever);
    isArbitraryValue = (value) => arbitraryValueRegex.test(value);
    isArbitraryLength = (value) => getIsArbitraryValue(value, isLabelLength, isLengthOnly);
    isArbitraryMaskPosition = (value) => getIsArbitraryValue(value, isLabelMaskPosition, isMaskPosition);
    isArbitraryNumber = (value) => getIsArbitraryValue(value, isLabelNumber, isNumber);
    isArbitraryWeight = (value) => getIsArbitraryValue(value, isLabelWeight, isAny);
    isArbitraryFamilyName = (value) => getIsArbitraryValue(value, isLabelFamilyName, isNever);
    isArbitraryPosition = (value) => getIsArbitraryValue(value, isLabelPosition, isNever);
    isArbitraryImage = (value) => getIsArbitraryValue(value, isLabelImage, isImage);
    isArbitraryShadow = (value) => getIsArbitraryValue(value, isLabelShadow, isShadow);
    isArbitraryVariable = (value) => arbitraryVariableRegex.test(value);
    isArbitraryVariableLength = (value) => getIsArbitraryVariable(value, isLabelLength);
    isArbitraryVariableMaskPosition = (value) => getIsArbitraryVariable(value, isLabelMaskPosition, true);
    isArbitraryVariableFamilyName = (value) => getIsArbitraryVariable(value, isLabelFamilyName);
    isArbitraryVariablePosition = (value) => getIsArbitraryVariable(value, isLabelPosition);
    isArbitraryVariableSize = (value) => getIsArbitraryVariable(value, isLabelSize);
    isArbitraryVariableImage = (value) => getIsArbitraryVariable(value, isLabelImage);
    isArbitraryVariableShadow = (value) => getIsArbitraryVariable(value, isLabelShadow, true);
    isArbitraryVariableWeight = (value) => getIsArbitraryVariable(value, isLabelWeight, true);
    getIsArbitraryValue = (value, testLabel, testValue) => {
      const result = arbitraryValueRegex.exec(value);
      if (result) {
        if (result[1]) {
          return testLabel(result[1]);
        }
        return testValue(result[2]);
      }
      return false;
    };
    getIsArbitraryVariable = (value, testLabel, shouldMatchNoLabel = false) => {
      const result = arbitraryVariableRegex.exec(value);
      if (result) {
        if (result[1]) {
          return testLabel(result[1]);
        }
        return shouldMatchNoLabel;
      }
      return false;
    };
    isLabelPosition = (label) => label === "position" || label === "percentage";
    isLabelImage = (label) => label === "image" || label === "url";
    isLabelSize = (label) => label === "length" || label === "size" || label === "bg-size";
    isLabelLength = (label) => label === "length";
    isLabelMaskPosition = (label) => label !== "color";
    isLabelNumber = (label) => label === "number";
    isLabelFamilyName = (label) => label === "family-name";
    isLabelWeight = (label) => label === "number" || label === "weight";
    isLabelShadow = (label) => label === "shadow";
    getDefaultConfig = () => {
      const themeColor = fromTheme("color");
      const themeFont = fromTheme("font");
      const themeText = fromTheme("text");
      const themeFontWeight = fromTheme("font-weight");
      const themeTracking = fromTheme("tracking");
      const themeLeading = fromTheme("leading");
      const themeBreakpoint = fromTheme("breakpoint");
      const themeContainer = fromTheme("container");
      const themeSpacing = fromTheme("spacing");
      const themeRadius = fromTheme("radius");
      const themeShadow = fromTheme("shadow");
      const themeInsetShadow = fromTheme("inset-shadow");
      const themeTextShadow = fromTheme("text-shadow");
      const themeDropShadow = fromTheme("drop-shadow");
      const themeBlur = fromTheme("blur");
      const themePerspective = fromTheme("perspective");
      const themeAspect = fromTheme("aspect");
      const themeEase = fromTheme("ease");
      const themeAnimate = fromTheme("animate");
      const scaleBreak = () => ["auto", "avoid", "all", "avoid-page", "page", "left", "right", "column"];
      const scalePosition = () => [
        "center",
        "top",
        "bottom",
        "left",
        "right",
        "top-left",
        // Deprecated since Tailwind CSS v4.1.0, see https://github.com/tailwindlabs/tailwindcss/pull/17378
        "left-top",
        "top-right",
        // Deprecated since Tailwind CSS v4.1.0, see https://github.com/tailwindlabs/tailwindcss/pull/17378
        "right-top",
        "bottom-right",
        // Deprecated since Tailwind CSS v4.1.0, see https://github.com/tailwindlabs/tailwindcss/pull/17378
        "right-bottom",
        "bottom-left",
        // Deprecated since Tailwind CSS v4.1.0, see https://github.com/tailwindlabs/tailwindcss/pull/17378
        "left-bottom"
      ];
      const scalePositionWithArbitrary = () => [...scalePosition(), isArbitraryVariable, isArbitraryValue];
      const scaleOverflow = () => ["auto", "hidden", "clip", "visible", "scroll"];
      const scaleOverscroll = () => ["auto", "contain", "none"];
      const scaleUnambiguousSpacing = () => [isArbitraryVariable, isArbitraryValue, themeSpacing];
      const scaleInset = () => [isFraction, "full", "auto", ...scaleUnambiguousSpacing()];
      const scaleGridTemplateColsRows = () => [isInteger, "none", "subgrid", isArbitraryVariable, isArbitraryValue];
      const scaleGridColRowStartAndEnd = () => ["auto", {
        span: ["full", isInteger, isArbitraryVariable, isArbitraryValue]
      }, isInteger, isArbitraryVariable, isArbitraryValue];
      const scaleGridColRowStartOrEnd = () => [isInteger, "auto", isArbitraryVariable, isArbitraryValue];
      const scaleGridAutoColsRows = () => ["auto", "min", "max", "fr", isNumber, isArbitraryVariable, isArbitraryValue];
      const scaleAlignPrimaryAxis = () => ["start", "end", "center", "between", "around", "evenly", "stretch", "baseline", "center-safe", "end-safe"];
      const scaleAlignSecondaryAxis = () => ["start", "end", "center", "stretch", "center-safe", "end-safe"];
      const scaleMargin = () => ["auto", ...scaleUnambiguousSpacing()];
      const scaleSizing = () => [isFraction, "auto", "full", "dvw", "dvh", "lvw", "lvh", "svw", "svh", "min", "max", "fit", ...scaleUnambiguousSpacing()];
      const scaleSizingInline = () => [themeContainer, isFraction, "screen", "full", "dvw", "lvw", "svw", "min", "max", "fit", ...scaleUnambiguousSpacing()];
      const scaleSizingBlock = () => [isFraction, "screen", "full", "lh", "dvh", "lvh", "svh", "min", "max", "fit", ...scaleUnambiguousSpacing()];
      const scaleColor = () => [themeColor, isArbitraryVariable, isArbitraryValue];
      const scaleBgPosition = () => [...scalePosition(), isArbitraryVariablePosition, isArbitraryPosition, {
        position: [isArbitraryVariable, isArbitraryValue]
      }];
      const scaleBgRepeat = () => ["no-repeat", {
        repeat: ["", "x", "y", "space", "round"]
      }];
      const scaleBgSize = () => ["auto", "cover", "contain", isArbitraryVariableSize, isArbitrarySize, {
        size: [isArbitraryVariable, isArbitraryValue]
      }];
      const scaleGradientStopPosition = () => [isPercent, isArbitraryVariableLength, isArbitraryLength];
      const scaleRadius = () => [
        // Deprecated since Tailwind CSS v4.0.0
        "",
        "none",
        "full",
        themeRadius,
        isArbitraryVariable,
        isArbitraryValue
      ];
      const scaleBorderWidth = () => ["", isNumber, isArbitraryVariableLength, isArbitraryLength];
      const scaleLineStyle = () => ["solid", "dashed", "dotted", "double"];
      const scaleBlendMode = () => ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];
      const scaleMaskImagePosition = () => [isNumber, isPercent, isArbitraryVariableMaskPosition, isArbitraryMaskPosition];
      const scaleBlur = () => [
        // Deprecated since Tailwind CSS v4.0.0
        "",
        "none",
        themeBlur,
        isArbitraryVariable,
        isArbitraryValue
      ];
      const scaleRotate = () => ["none", isNumber, isArbitraryVariable, isArbitraryValue];
      const scaleScale = () => ["none", isNumber, isArbitraryVariable, isArbitraryValue];
      const scaleSkew = () => [isNumber, isArbitraryVariable, isArbitraryValue];
      const scaleTranslate = () => [isFraction, "full", ...scaleUnambiguousSpacing()];
      return {
        cacheSize: 500,
        theme: {
          animate: ["spin", "ping", "pulse", "bounce"],
          aspect: ["video"],
          blur: [isTshirtSize],
          breakpoint: [isTshirtSize],
          color: [isAny],
          container: [isTshirtSize],
          "drop-shadow": [isTshirtSize],
          ease: ["in", "out", "in-out"],
          font: [isAnyNonArbitrary],
          "font-weight": ["thin", "extralight", "light", "normal", "medium", "semibold", "bold", "extrabold", "black"],
          "inset-shadow": [isTshirtSize],
          leading: ["none", "tight", "snug", "normal", "relaxed", "loose"],
          perspective: ["dramatic", "near", "normal", "midrange", "distant", "none"],
          radius: [isTshirtSize],
          shadow: [isTshirtSize],
          spacing: ["px", isNumber],
          text: [isTshirtSize],
          "text-shadow": [isTshirtSize],
          tracking: ["tighter", "tight", "normal", "wide", "wider", "widest"]
        },
        classGroups: {
          // --------------
          // --- Layout ---
          // --------------
          /**
           * Aspect Ratio
           * @see https://tailwindcss.com/docs/aspect-ratio
           */
          aspect: [{
            aspect: ["auto", "square", isFraction, isArbitraryValue, isArbitraryVariable, themeAspect]
          }],
          /**
           * Container
           * @see https://tailwindcss.com/docs/container
           * @deprecated since Tailwind CSS v4.0.0
           */
          container: ["container"],
          /**
           * Container Type
           * @see https://tailwindcss.com/docs/responsive-design#container-queries
           */
          "container-type": [{
            "@container": ["", "normal", "size", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Container Name
           * @see https://tailwindcss.com/docs/responsive-design#named-containers
           */
          "container-named": [isNamedContainerQuery],
          /**
           * Columns
           * @see https://tailwindcss.com/docs/columns
           */
          columns: [{
            columns: [isNumber, "auto", isArbitraryValue, isArbitraryVariable, themeContainer]
          }],
          /**
           * Break After
           * @see https://tailwindcss.com/docs/break-after
           */
          "break-after": [{
            "break-after": scaleBreak()
          }],
          /**
           * Break Before
           * @see https://tailwindcss.com/docs/break-before
           */
          "break-before": [{
            "break-before": scaleBreak()
          }],
          /**
           * Break Inside
           * @see https://tailwindcss.com/docs/break-inside
           */
          "break-inside": [{
            "break-inside": ["auto", "avoid", "avoid-page", "avoid-column"]
          }],
          /**
           * Box Decoration Break
           * @see https://tailwindcss.com/docs/box-decoration-break
           */
          "box-decoration": [{
            "box-decoration": ["slice", "clone"]
          }],
          /**
           * Box Sizing
           * @see https://tailwindcss.com/docs/box-sizing
           */
          box: [{
            box: ["border", "content"]
          }],
          /**
           * Display
           * @see https://tailwindcss.com/docs/display
           */
          display: ["block", "inline-block", "inline", "flex", "inline-flex", "table", "inline-table", "table-caption", "table-cell", "table-column", "table-column-group", "table-footer-group", "table-header-group", "table-row-group", "table-row", "flow-root", "grid", "inline-grid", "contents", "list-item", "hidden"],
          /**
           * Screen Reader Only
           * @see https://tailwindcss.com/docs/display#screen-reader-only
           */
          sr: ["sr-only"],
          /**
           * Not Screen Reader Only
           * @see https://tailwindcss.com/docs/display#screen-reader-only
           */
          "not-sr": ["not-sr-only"],
          /**
           * Floats
           * @see https://tailwindcss.com/docs/float
           */
          float: [{
            float: ["right", "left", "none", "start", "end"]
          }],
          /**
           * Clear
           * @see https://tailwindcss.com/docs/clear
           */
          clear: [{
            clear: ["left", "right", "both", "none", "start", "end"]
          }],
          /**
           * Isolation
           * @see https://tailwindcss.com/docs/isolation
           */
          isolation: ["isolate", "isolation-auto"],
          /**
           * Contain
           * @see https://github.com/tailwindlabs/tailwindcss/pull/12993
           */
          contain: [{
            contain: ["none", "content", "strict", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Contain Size
           * @see https://github.com/tailwindlabs/tailwindcss/pull/12993
           */
          "contain-size": [{
            contain: ["size", "inline-size"]
          }],
          /**
           * Contain Layout
           * @see https://github.com/tailwindlabs/tailwindcss/pull/12993
           */
          "contain-layout": ["contain-layout"],
          /**
           * Contain Paint
           * @see https://github.com/tailwindlabs/tailwindcss/pull/12993
           */
          "contain-paint": ["contain-paint"],
          /**
           * Contain Style
           * @see https://github.com/tailwindlabs/tailwindcss/pull/12993
           */
          "contain-style": ["contain-style"],
          /**
           * Object Fit
           * @see https://tailwindcss.com/docs/object-fit
           */
          "object-fit": [{
            object: ["contain", "cover", "fill", "none", "scale-down"]
          }],
          /**
           * Object Position
           * @see https://tailwindcss.com/docs/object-position
           */
          "object-position": [{
            object: scalePositionWithArbitrary()
          }],
          /**
           * Overflow
           * @see https://tailwindcss.com/docs/overflow
           */
          overflow: [{
            overflow: scaleOverflow()
          }],
          /**
           * Overflow X
           * @see https://tailwindcss.com/docs/overflow
           */
          "overflow-x": [{
            "overflow-x": scaleOverflow()
          }],
          /**
           * Overflow Y
           * @see https://tailwindcss.com/docs/overflow
           */
          "overflow-y": [{
            "overflow-y": scaleOverflow()
          }],
          /**
           * Overscroll Behavior
           * @see https://tailwindcss.com/docs/overscroll-behavior
           */
          overscroll: [{
            overscroll: scaleOverscroll()
          }],
          /**
           * Overscroll Behavior X
           * @see https://tailwindcss.com/docs/overscroll-behavior
           */
          "overscroll-x": [{
            "overscroll-x": scaleOverscroll()
          }],
          /**
           * Overscroll Behavior Y
           * @see https://tailwindcss.com/docs/overscroll-behavior
           */
          "overscroll-y": [{
            "overscroll-y": scaleOverscroll()
          }],
          /**
           * Position
           * @see https://tailwindcss.com/docs/position
           */
          position: ["static", "fixed", "absolute", "relative", "sticky"],
          /**
           * Inset
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          inset: [{
            inset: scaleInset()
          }],
          /**
           * Inset Inline
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          "inset-x": [{
            "inset-x": scaleInset()
          }],
          /**
           * Inset Block
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          "inset-y": [{
            "inset-y": scaleInset()
          }],
          /**
           * Inset Inline Start
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           * @todo class group will be renamed to `inset-s` in next major release
           */
          start: [{
            "inset-s": scaleInset(),
            /**
             * @deprecated since Tailwind CSS v4.2.0 in favor of `inset-s-*` utilities.
             * @see https://github.com/tailwindlabs/tailwindcss/pull/19613
             */
            start: scaleInset()
          }],
          /**
           * Inset Inline End
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           * @todo class group will be renamed to `inset-e` in next major release
           */
          end: [{
            "inset-e": scaleInset(),
            /**
             * @deprecated since Tailwind CSS v4.2.0 in favor of `inset-e-*` utilities.
             * @see https://github.com/tailwindlabs/tailwindcss/pull/19613
             */
            end: scaleInset()
          }],
          /**
           * Inset Block Start
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          "inset-bs": [{
            "inset-bs": scaleInset()
          }],
          /**
           * Inset Block End
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          "inset-be": [{
            "inset-be": scaleInset()
          }],
          /**
           * Top
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          top: [{
            top: scaleInset()
          }],
          /**
           * Right
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          right: [{
            right: scaleInset()
          }],
          /**
           * Bottom
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          bottom: [{
            bottom: scaleInset()
          }],
          /**
           * Left
           * @see https://tailwindcss.com/docs/top-right-bottom-left
           */
          left: [{
            left: scaleInset()
          }],
          /**
           * Visibility
           * @see https://tailwindcss.com/docs/visibility
           */
          visibility: ["visible", "invisible", "collapse"],
          /**
           * Z-Index
           * @see https://tailwindcss.com/docs/z-index
           */
          z: [{
            z: [isInteger, "auto", isArbitraryVariable, isArbitraryValue]
          }],
          // ------------------------
          // --- Flexbox and Grid ---
          // ------------------------
          /**
           * Flex Basis
           * @see https://tailwindcss.com/docs/flex-basis
           */
          basis: [{
            basis: [isFraction, "full", "auto", themeContainer, ...scaleUnambiguousSpacing()]
          }],
          /**
           * Flex Direction
           * @see https://tailwindcss.com/docs/flex-direction
           */
          "flex-direction": [{
            flex: ["row", "row-reverse", "col", "col-reverse"]
          }],
          /**
           * Flex Wrap
           * @see https://tailwindcss.com/docs/flex-wrap
           */
          "flex-wrap": [{
            flex: ["nowrap", "wrap", "wrap-reverse"]
          }],
          /**
           * Flex
           * @see https://tailwindcss.com/docs/flex
           */
          flex: [{
            flex: [isNumber, isFraction, "auto", "initial", "none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Flex Grow
           * @see https://tailwindcss.com/docs/flex-grow
           */
          grow: [{
            grow: ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Flex Shrink
           * @see https://tailwindcss.com/docs/flex-shrink
           */
          shrink: [{
            shrink: ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Order
           * @see https://tailwindcss.com/docs/order
           */
          order: [{
            order: [isInteger, "first", "last", "none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Grid Template Columns
           * @see https://tailwindcss.com/docs/grid-template-columns
           */
          "grid-cols": [{
            "grid-cols": scaleGridTemplateColsRows()
          }],
          /**
           * Grid Column Start / End
           * @see https://tailwindcss.com/docs/grid-column
           */
          "col-start-end": [{
            col: scaleGridColRowStartAndEnd()
          }],
          /**
           * Grid Column Start
           * @see https://tailwindcss.com/docs/grid-column
           */
          "col-start": [{
            "col-start": scaleGridColRowStartOrEnd()
          }],
          /**
           * Grid Column End
           * @see https://tailwindcss.com/docs/grid-column
           */
          "col-end": [{
            "col-end": scaleGridColRowStartOrEnd()
          }],
          /**
           * Grid Template Rows
           * @see https://tailwindcss.com/docs/grid-template-rows
           */
          "grid-rows": [{
            "grid-rows": scaleGridTemplateColsRows()
          }],
          /**
           * Grid Row Start / End
           * @see https://tailwindcss.com/docs/grid-row
           */
          "row-start-end": [{
            row: scaleGridColRowStartAndEnd()
          }],
          /**
           * Grid Row Start
           * @see https://tailwindcss.com/docs/grid-row
           */
          "row-start": [{
            "row-start": scaleGridColRowStartOrEnd()
          }],
          /**
           * Grid Row End
           * @see https://tailwindcss.com/docs/grid-row
           */
          "row-end": [{
            "row-end": scaleGridColRowStartOrEnd()
          }],
          /**
           * Grid Auto Flow
           * @see https://tailwindcss.com/docs/grid-auto-flow
           */
          "grid-flow": [{
            "grid-flow": ["row", "col", "dense", "row-dense", "col-dense"]
          }],
          /**
           * Grid Auto Columns
           * @see https://tailwindcss.com/docs/grid-auto-columns
           */
          "auto-cols": [{
            "auto-cols": scaleGridAutoColsRows()
          }],
          /**
           * Grid Auto Rows
           * @see https://tailwindcss.com/docs/grid-auto-rows
           */
          "auto-rows": [{
            "auto-rows": scaleGridAutoColsRows()
          }],
          /**
           * Gap
           * @see https://tailwindcss.com/docs/gap
           */
          gap: [{
            gap: scaleUnambiguousSpacing()
          }],
          /**
           * Gap X
           * @see https://tailwindcss.com/docs/gap
           */
          "gap-x": [{
            "gap-x": scaleUnambiguousSpacing()
          }],
          /**
           * Gap Y
           * @see https://tailwindcss.com/docs/gap
           */
          "gap-y": [{
            "gap-y": scaleUnambiguousSpacing()
          }],
          /**
           * Justify Content
           * @see https://tailwindcss.com/docs/justify-content
           */
          "justify-content": [{
            justify: [...scaleAlignPrimaryAxis(), "normal"]
          }],
          /**
           * Justify Items
           * @see https://tailwindcss.com/docs/justify-items
           */
          "justify-items": [{
            "justify-items": [...scaleAlignSecondaryAxis(), "normal"]
          }],
          /**
           * Justify Self
           * @see https://tailwindcss.com/docs/justify-self
           */
          "justify-self": [{
            "justify-self": ["auto", ...scaleAlignSecondaryAxis()]
          }],
          /**
           * Align Content
           * @see https://tailwindcss.com/docs/align-content
           */
          "align-content": [{
            content: ["normal", ...scaleAlignPrimaryAxis()]
          }],
          /**
           * Align Items
           * @see https://tailwindcss.com/docs/align-items
           */
          "align-items": [{
            items: [...scaleAlignSecondaryAxis(), {
              baseline: ["", "last"]
            }]
          }],
          /**
           * Align Self
           * @see https://tailwindcss.com/docs/align-self
           */
          "align-self": [{
            self: ["auto", ...scaleAlignSecondaryAxis(), {
              baseline: ["", "last"]
            }]
          }],
          /**
           * Place Content
           * @see https://tailwindcss.com/docs/place-content
           */
          "place-content": [{
            "place-content": scaleAlignPrimaryAxis()
          }],
          /**
           * Place Items
           * @see https://tailwindcss.com/docs/place-items
           */
          "place-items": [{
            "place-items": [...scaleAlignSecondaryAxis(), "baseline"]
          }],
          /**
           * Place Self
           * @see https://tailwindcss.com/docs/place-self
           */
          "place-self": [{
            "place-self": ["auto", ...scaleAlignSecondaryAxis()]
          }],
          // Spacing
          /**
           * Padding
           * @see https://tailwindcss.com/docs/padding
           */
          p: [{
            p: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Inline
           * @see https://tailwindcss.com/docs/padding
           */
          px: [{
            px: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Block
           * @see https://tailwindcss.com/docs/padding
           */
          py: [{
            py: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Inline Start
           * @see https://tailwindcss.com/docs/padding
           */
          ps: [{
            ps: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Inline End
           * @see https://tailwindcss.com/docs/padding
           */
          pe: [{
            pe: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Block Start
           * @see https://tailwindcss.com/docs/padding
           */
          pbs: [{
            pbs: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Block End
           * @see https://tailwindcss.com/docs/padding
           */
          pbe: [{
            pbe: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Top
           * @see https://tailwindcss.com/docs/padding
           */
          pt: [{
            pt: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Right
           * @see https://tailwindcss.com/docs/padding
           */
          pr: [{
            pr: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Bottom
           * @see https://tailwindcss.com/docs/padding
           */
          pb: [{
            pb: scaleUnambiguousSpacing()
          }],
          /**
           * Padding Left
           * @see https://tailwindcss.com/docs/padding
           */
          pl: [{
            pl: scaleUnambiguousSpacing()
          }],
          /**
           * Margin
           * @see https://tailwindcss.com/docs/margin
           */
          m: [{
            m: scaleMargin()
          }],
          /**
           * Margin Inline
           * @see https://tailwindcss.com/docs/margin
           */
          mx: [{
            mx: scaleMargin()
          }],
          /**
           * Margin Block
           * @see https://tailwindcss.com/docs/margin
           */
          my: [{
            my: scaleMargin()
          }],
          /**
           * Margin Inline Start
           * @see https://tailwindcss.com/docs/margin
           */
          ms: [{
            ms: scaleMargin()
          }],
          /**
           * Margin Inline End
           * @see https://tailwindcss.com/docs/margin
           */
          me: [{
            me: scaleMargin()
          }],
          /**
           * Margin Block Start
           * @see https://tailwindcss.com/docs/margin
           */
          mbs: [{
            mbs: scaleMargin()
          }],
          /**
           * Margin Block End
           * @see https://tailwindcss.com/docs/margin
           */
          mbe: [{
            mbe: scaleMargin()
          }],
          /**
           * Margin Top
           * @see https://tailwindcss.com/docs/margin
           */
          mt: [{
            mt: scaleMargin()
          }],
          /**
           * Margin Right
           * @see https://tailwindcss.com/docs/margin
           */
          mr: [{
            mr: scaleMargin()
          }],
          /**
           * Margin Bottom
           * @see https://tailwindcss.com/docs/margin
           */
          mb: [{
            mb: scaleMargin()
          }],
          /**
           * Margin Left
           * @see https://tailwindcss.com/docs/margin
           */
          ml: [{
            ml: scaleMargin()
          }],
          /**
           * Space Between X
           * @see https://tailwindcss.com/docs/margin#adding-space-between-children
           */
          "space-x": [{
            "space-x": scaleUnambiguousSpacing()
          }],
          /**
           * Space Between X Reverse
           * @see https://tailwindcss.com/docs/margin#adding-space-between-children
           */
          "space-x-reverse": ["space-x-reverse"],
          /**
           * Space Between Y
           * @see https://tailwindcss.com/docs/margin#adding-space-between-children
           */
          "space-y": [{
            "space-y": scaleUnambiguousSpacing()
          }],
          /**
           * Space Between Y Reverse
           * @see https://tailwindcss.com/docs/margin#adding-space-between-children
           */
          "space-y-reverse": ["space-y-reverse"],
          // --------------
          // --- Sizing ---
          // --------------
          /**
           * Size
           * @see https://tailwindcss.com/docs/width#setting-both-width-and-height
           */
          size: [{
            size: scaleSizing()
          }],
          /**
           * Inline Size
           * @see https://tailwindcss.com/docs/inline-size
           */
          "inline-size": [{
            inline: ["auto", ...scaleSizingInline()]
          }],
          /**
           * Min-Inline Size
           * @see https://tailwindcss.com/docs/min-inline-size
           */
          "min-inline-size": [{
            "min-inline": ["auto", ...scaleSizingInline()]
          }],
          /**
           * Max-Inline Size
           * @see https://tailwindcss.com/docs/max-inline-size
           */
          "max-inline-size": [{
            "max-inline": ["none", ...scaleSizingInline()]
          }],
          /**
           * Block Size
           * @see https://tailwindcss.com/docs/block-size
           */
          "block-size": [{
            block: ["auto", ...scaleSizingBlock()]
          }],
          /**
           * Min-Block Size
           * @see https://tailwindcss.com/docs/min-block-size
           */
          "min-block-size": [{
            "min-block": ["auto", ...scaleSizingBlock()]
          }],
          /**
           * Max-Block Size
           * @see https://tailwindcss.com/docs/max-block-size
           */
          "max-block-size": [{
            "max-block": ["none", ...scaleSizingBlock()]
          }],
          /**
           * Width
           * @see https://tailwindcss.com/docs/width
           */
          w: [{
            w: [themeContainer, "screen", ...scaleSizing()]
          }],
          /**
           * Min-Width
           * @see https://tailwindcss.com/docs/min-width
           */
          "min-w": [{
            "min-w": [
              themeContainer,
              "screen",
              /** Deprecated. @see https://github.com/tailwindlabs/tailwindcss.com/issues/2027#issuecomment-2620152757 */
              "none",
              ...scaleSizing()
            ]
          }],
          /**
           * Max-Width
           * @see https://tailwindcss.com/docs/max-width
           */
          "max-w": [{
            "max-w": [
              themeContainer,
              "screen",
              "none",
              /** Deprecated since Tailwind CSS v4.0.0. @see https://github.com/tailwindlabs/tailwindcss.com/issues/2027#issuecomment-2620152757 */
              "prose",
              /** Deprecated since Tailwind CSS v4.0.0. @see https://github.com/tailwindlabs/tailwindcss.com/issues/2027#issuecomment-2620152757 */
              {
                screen: [themeBreakpoint]
              },
              ...scaleSizing()
            ]
          }],
          /**
           * Height
           * @see https://tailwindcss.com/docs/height
           */
          h: [{
            h: ["screen", "lh", ...scaleSizing()]
          }],
          /**
           * Min-Height
           * @see https://tailwindcss.com/docs/min-height
           */
          "min-h": [{
            "min-h": ["screen", "lh", "none", ...scaleSizing()]
          }],
          /**
           * Max-Height
           * @see https://tailwindcss.com/docs/max-height
           */
          "max-h": [{
            "max-h": ["screen", "lh", "none", ...scaleSizing()]
          }],
          // ------------------
          // --- Typography ---
          // ------------------
          /**
           * Font Size
           * @see https://tailwindcss.com/docs/font-size
           */
          "font-size": [{
            text: ["base", themeText, isArbitraryVariableLength, isArbitraryLength]
          }],
          /**
           * Font Smoothing
           * @see https://tailwindcss.com/docs/font-smoothing
           */
          "font-smoothing": ["antialiased", "subpixel-antialiased"],
          /**
           * Font Style
           * @see https://tailwindcss.com/docs/font-style
           */
          "font-style": ["italic", "not-italic"],
          /**
           * Font Weight
           * @see https://tailwindcss.com/docs/font-weight
           */
          "font-weight": [{
            font: [themeFontWeight, isArbitraryVariableWeight, isArbitraryWeight]
          }],
          /**
           * Font Stretch
           * @see https://tailwindcss.com/docs/font-stretch
           */
          "font-stretch": [{
            "font-stretch": ["ultra-condensed", "extra-condensed", "condensed", "semi-condensed", "normal", "semi-expanded", "expanded", "extra-expanded", "ultra-expanded", isPercent, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Font Family
           * @see https://tailwindcss.com/docs/font-family
           */
          "font-family": [{
            font: [isArbitraryVariableFamilyName, isArbitraryFamilyName, themeFont]
          }],
          /**
           * Font Feature Settings
           * @see https://tailwindcss.com/docs/font-feature-settings
           */
          "font-features": [{
            "font-features": [isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-normal": ["normal-nums"],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-ordinal": ["ordinal"],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-slashed-zero": ["slashed-zero"],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-figure": ["lining-nums", "oldstyle-nums"],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-spacing": ["proportional-nums", "tabular-nums"],
          /**
           * Font Variant Numeric
           * @see https://tailwindcss.com/docs/font-variant-numeric
           */
          "fvn-fraction": ["diagonal-fractions", "stacked-fractions"],
          /**
           * Letter Spacing
           * @see https://tailwindcss.com/docs/letter-spacing
           */
          tracking: [{
            tracking: [themeTracking, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Line Clamp
           * @see https://tailwindcss.com/docs/line-clamp
           */
          "line-clamp": [{
            "line-clamp": [isNumber, "none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Line Height
           * @see https://tailwindcss.com/docs/line-height
           */
          leading: [{
            leading: [
              "none",
              /** Deprecated since Tailwind CSS v4.0.0. @see https://github.com/tailwindlabs/tailwindcss.com/issues/2027#issuecomment-2620152757 */
              themeLeading,
              ...scaleUnambiguousSpacing()
            ]
          }],
          /**
           * List Style Image
           * @see https://tailwindcss.com/docs/list-style-image
           */
          "list-image": [{
            "list-image": ["none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * List Style Position
           * @see https://tailwindcss.com/docs/list-style-position
           */
          "list-style-position": [{
            list: ["inside", "outside"]
          }],
          /**
           * List Style Type
           * @see https://tailwindcss.com/docs/list-style-type
           */
          "list-style-type": [{
            list: ["disc", "decimal", "none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Text Alignment
           * @see https://tailwindcss.com/docs/text-align
           */
          "text-alignment": [{
            text: ["left", "center", "right", "justify", "start", "end"]
          }],
          /**
           * Placeholder Color
           * @deprecated since Tailwind CSS v3.0.0
           * @see https://v3.tailwindcss.com/docs/placeholder-color
           */
          "placeholder-color": [{
            placeholder: scaleColor()
          }],
          /**
           * Text Color
           * @see https://tailwindcss.com/docs/text-color
           */
          "text-color": [{
            text: scaleColor()
          }],
          /**
           * Text Decoration
           * @see https://tailwindcss.com/docs/text-decoration
           */
          "text-decoration": ["underline", "overline", "line-through", "no-underline"],
          /**
           * Text Decoration Style
           * @see https://tailwindcss.com/docs/text-decoration-style
           */
          "text-decoration-style": [{
            decoration: [...scaleLineStyle(), "wavy"]
          }],
          /**
           * Text Decoration Thickness
           * @see https://tailwindcss.com/docs/text-decoration-thickness
           */
          "text-decoration-thickness": [{
            decoration: [isNumber, "from-font", "auto", isArbitraryVariableLength, isArbitraryVariablePosition, isArbitraryLength]
          }],
          /**
           * Text Decoration Color
           * @see https://tailwindcss.com/docs/text-decoration-color
           */
          "text-decoration-color": [{
            decoration: scaleColor()
          }],
          /**
           * Text Underline Offset
           * @see https://tailwindcss.com/docs/text-underline-offset
           */
          "underline-offset": [{
            "underline-offset": [isNumber, "auto", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Text Transform
           * @see https://tailwindcss.com/docs/text-transform
           */
          "text-transform": ["uppercase", "lowercase", "capitalize", "normal-case"],
          /**
           * Text Overflow
           * @see https://tailwindcss.com/docs/text-overflow
           */
          "text-overflow": ["text-ellipsis", "text-clip"],
          /**
           * Truncate
           * @see https://tailwindcss.com/docs/text-overflow
           */
          truncate: ["truncate"],
          /**
           * Text Wrap
           * @see https://tailwindcss.com/docs/text-wrap
           */
          "text-wrap": [{
            text: ["wrap", "nowrap", "balance", "pretty"]
          }],
          /**
           * Text Indent
           * @see https://tailwindcss.com/docs/text-indent
           */
          indent: [{
            indent: scaleUnambiguousSpacing()
          }],
          /**
           * Tab Size
           * @see https://tailwindcss.com/docs/tab-size
           */
          "tab-size": [{
            tab: [isInteger, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Vertical Alignment
           * @see https://tailwindcss.com/docs/vertical-align
           */
          "vertical-align": [{
            align: ["baseline", "top", "middle", "bottom", "text-top", "text-bottom", "sub", "super", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Whitespace
           * @see https://tailwindcss.com/docs/whitespace
           */
          whitespace: [{
            whitespace: ["normal", "nowrap", "pre", "pre-line", "pre-wrap", "break-spaces"]
          }],
          /**
           * Word Break
           * @see https://tailwindcss.com/docs/word-break
           */
          break: [{
            break: ["normal", "words", "all", "keep"]
          }],
          /**
           * Overflow Wrap
           * @see https://tailwindcss.com/docs/overflow-wrap
           */
          wrap: [{
            wrap: ["break-word", "anywhere", "normal"]
          }],
          /**
           * Hyphens
           * @see https://tailwindcss.com/docs/hyphens
           */
          hyphens: [{
            hyphens: ["none", "manual", "auto"]
          }],
          /**
           * Content
           * @see https://tailwindcss.com/docs/content
           */
          content: [{
            content: ["none", isArbitraryVariable, isArbitraryValue]
          }],
          // -------------------
          // --- Backgrounds ---
          // -------------------
          /**
           * Background Attachment
           * @see https://tailwindcss.com/docs/background-attachment
           */
          "bg-attachment": [{
            bg: ["fixed", "local", "scroll"]
          }],
          /**
           * Background Clip
           * @see https://tailwindcss.com/docs/background-clip
           */
          "bg-clip": [{
            "bg-clip": ["border", "padding", "content", "text"]
          }],
          /**
           * Background Origin
           * @see https://tailwindcss.com/docs/background-origin
           */
          "bg-origin": [{
            "bg-origin": ["border", "padding", "content"]
          }],
          /**
           * Background Position
           * @see https://tailwindcss.com/docs/background-position
           */
          "bg-position": [{
            bg: scaleBgPosition()
          }],
          /**
           * Background Repeat
           * @see https://tailwindcss.com/docs/background-repeat
           */
          "bg-repeat": [{
            bg: scaleBgRepeat()
          }],
          /**
           * Background Size
           * @see https://tailwindcss.com/docs/background-size
           */
          "bg-size": [{
            bg: scaleBgSize()
          }],
          /**
           * Background Image
           * @see https://tailwindcss.com/docs/background-image
           */
          "bg-image": [{
            bg: ["none", {
              linear: [{
                to: ["t", "tr", "r", "br", "b", "bl", "l", "tl"]
              }, isInteger, isArbitraryVariable, isArbitraryValue],
              radial: ["", isArbitraryVariable, isArbitraryValue],
              conic: ["", isInteger, isArbitraryVariable, isArbitraryValue]
            }, isArbitraryVariableImage, isArbitraryImage]
          }],
          /**
           * Background Color
           * @see https://tailwindcss.com/docs/background-color
           */
          "bg-color": [{
            bg: scaleColor()
          }],
          /**
           * Gradient Color Stops From Position
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-from-pos": [{
            from: scaleGradientStopPosition()
          }],
          /**
           * Gradient Color Stops Via Position
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-via-pos": [{
            via: scaleGradientStopPosition()
          }],
          /**
           * Gradient Color Stops To Position
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-to-pos": [{
            to: scaleGradientStopPosition()
          }],
          /**
           * Gradient Color Stops From
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-from": [{
            from: scaleColor()
          }],
          /**
           * Gradient Color Stops Via
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-via": [{
            via: scaleColor()
          }],
          /**
           * Gradient Color Stops To
           * @see https://tailwindcss.com/docs/gradient-color-stops
           */
          "gradient-to": [{
            to: scaleColor()
          }],
          // ---------------
          // --- Borders ---
          // ---------------
          /**
           * Border Radius
           * @see https://tailwindcss.com/docs/border-radius
           */
          rounded: [{
            rounded: scaleRadius()
          }],
          /**
           * Border Radius Start
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-s": [{
            "rounded-s": scaleRadius()
          }],
          /**
           * Border Radius End
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-e": [{
            "rounded-e": scaleRadius()
          }],
          /**
           * Border Radius Top
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-t": [{
            "rounded-t": scaleRadius()
          }],
          /**
           * Border Radius Right
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-r": [{
            "rounded-r": scaleRadius()
          }],
          /**
           * Border Radius Bottom
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-b": [{
            "rounded-b": scaleRadius()
          }],
          /**
           * Border Radius Left
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-l": [{
            "rounded-l": scaleRadius()
          }],
          /**
           * Border Radius Start Start
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-ss": [{
            "rounded-ss": scaleRadius()
          }],
          /**
           * Border Radius Start End
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-se": [{
            "rounded-se": scaleRadius()
          }],
          /**
           * Border Radius End End
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-ee": [{
            "rounded-ee": scaleRadius()
          }],
          /**
           * Border Radius End Start
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-es": [{
            "rounded-es": scaleRadius()
          }],
          /**
           * Border Radius Top Left
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-tl": [{
            "rounded-tl": scaleRadius()
          }],
          /**
           * Border Radius Top Right
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-tr": [{
            "rounded-tr": scaleRadius()
          }],
          /**
           * Border Radius Bottom Right
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-br": [{
            "rounded-br": scaleRadius()
          }],
          /**
           * Border Radius Bottom Left
           * @see https://tailwindcss.com/docs/border-radius
           */
          "rounded-bl": [{
            "rounded-bl": scaleRadius()
          }],
          /**
           * Border Width
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w": [{
            border: scaleBorderWidth()
          }],
          /**
           * Border Width Inline
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-x": [{
            "border-x": scaleBorderWidth()
          }],
          /**
           * Border Width Block
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-y": [{
            "border-y": scaleBorderWidth()
          }],
          /**
           * Border Width Inline Start
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-s": [{
            "border-s": scaleBorderWidth()
          }],
          /**
           * Border Width Inline End
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-e": [{
            "border-e": scaleBorderWidth()
          }],
          /**
           * Border Width Block Start
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-bs": [{
            "border-bs": scaleBorderWidth()
          }],
          /**
           * Border Width Block End
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-be": [{
            "border-be": scaleBorderWidth()
          }],
          /**
           * Border Width Top
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-t": [{
            "border-t": scaleBorderWidth()
          }],
          /**
           * Border Width Right
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-r": [{
            "border-r": scaleBorderWidth()
          }],
          /**
           * Border Width Bottom
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-b": [{
            "border-b": scaleBorderWidth()
          }],
          /**
           * Border Width Left
           * @see https://tailwindcss.com/docs/border-width
           */
          "border-w-l": [{
            "border-l": scaleBorderWidth()
          }],
          /**
           * Divide Width X
           * @see https://tailwindcss.com/docs/border-width#between-children
           */
          "divide-x": [{
            "divide-x": scaleBorderWidth()
          }],
          /**
           * Divide Width X Reverse
           * @see https://tailwindcss.com/docs/border-width#between-children
           */
          "divide-x-reverse": ["divide-x-reverse"],
          /**
           * Divide Width Y
           * @see https://tailwindcss.com/docs/border-width#between-children
           */
          "divide-y": [{
            "divide-y": scaleBorderWidth()
          }],
          /**
           * Divide Width Y Reverse
           * @see https://tailwindcss.com/docs/border-width#between-children
           */
          "divide-y-reverse": ["divide-y-reverse"],
          /**
           * Border Style
           * @see https://tailwindcss.com/docs/border-style
           */
          "border-style": [{
            border: [...scaleLineStyle(), "hidden", "none"]
          }],
          /**
           * Divide Style
           * @see https://tailwindcss.com/docs/border-style#setting-the-divider-style
           */
          "divide-style": [{
            divide: [...scaleLineStyle(), "hidden", "none"]
          }],
          /**
           * Border Color
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color": [{
            border: scaleColor()
          }],
          /**
           * Border Color Inline
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-x": [{
            "border-x": scaleColor()
          }],
          /**
           * Border Color Block
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-y": [{
            "border-y": scaleColor()
          }],
          /**
           * Border Color Inline Start
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-s": [{
            "border-s": scaleColor()
          }],
          /**
           * Border Color Inline End
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-e": [{
            "border-e": scaleColor()
          }],
          /**
           * Border Color Block Start
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-bs": [{
            "border-bs": scaleColor()
          }],
          /**
           * Border Color Block End
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-be": [{
            "border-be": scaleColor()
          }],
          /**
           * Border Color Top
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-t": [{
            "border-t": scaleColor()
          }],
          /**
           * Border Color Right
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-r": [{
            "border-r": scaleColor()
          }],
          /**
           * Border Color Bottom
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-b": [{
            "border-b": scaleColor()
          }],
          /**
           * Border Color Left
           * @see https://tailwindcss.com/docs/border-color
           */
          "border-color-l": [{
            "border-l": scaleColor()
          }],
          /**
           * Divide Color
           * @see https://tailwindcss.com/docs/divide-color
           */
          "divide-color": [{
            divide: scaleColor()
          }],
          /**
           * Outline Style
           * @see https://tailwindcss.com/docs/outline-style
           */
          "outline-style": [{
            outline: [...scaleLineStyle(), "none", "hidden"]
          }],
          /**
           * Outline Offset
           * @see https://tailwindcss.com/docs/outline-offset
           */
          "outline-offset": [{
            "outline-offset": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Outline Width
           * @see https://tailwindcss.com/docs/outline-width
           */
          "outline-w": [{
            outline: ["", isNumber, isArbitraryVariableLength, isArbitraryLength]
          }],
          /**
           * Outline Color
           * @see https://tailwindcss.com/docs/outline-color
           */
          "outline-color": [{
            outline: scaleColor()
          }],
          // ---------------
          // --- Effects ---
          // ---------------
          /**
           * Box Shadow
           * @see https://tailwindcss.com/docs/box-shadow
           */
          shadow: [{
            shadow: [
              // Deprecated since Tailwind CSS v4.0.0
              "",
              // Deprecated since Tailwind CSS v4.0.0
              "inner",
              "none",
              themeShadow,
              isArbitraryVariableShadow,
              isArbitraryShadow
            ]
          }],
          /**
           * Box Shadow Color
           * @see https://tailwindcss.com/docs/box-shadow#setting-the-shadow-color
           */
          "shadow-color": [{
            shadow: scaleColor()
          }],
          /**
           * Inset Box Shadow
           * @see https://tailwindcss.com/docs/box-shadow#adding-an-inset-shadow
           */
          "inset-shadow": [{
            "inset-shadow": ["none", themeInsetShadow, isArbitraryVariableShadow, isArbitraryShadow]
          }],
          /**
           * Inset Box Shadow Color
           * @see https://tailwindcss.com/docs/box-shadow#setting-the-inset-shadow-color
           */
          "inset-shadow-color": [{
            "inset-shadow": scaleColor()
          }],
          /**
           * Ring Width
           * @see https://tailwindcss.com/docs/box-shadow#adding-a-ring
           */
          "ring-w": [{
            ring: scaleBorderWidth()
          }],
          /**
           * Ring Width Inset
           * @see https://v3.tailwindcss.com/docs/ring-width#inset-rings
           * @deprecated since Tailwind CSS v4.0.0
           * @see https://github.com/tailwindlabs/tailwindcss/blob/v4.0.0/packages/tailwindcss/src/utilities.ts#L4158
           */
          "ring-w-inset": ["ring-inset"],
          /**
           * Ring Color
           * @see https://tailwindcss.com/docs/box-shadow#setting-the-ring-color
           */
          "ring-color": [{
            ring: scaleColor()
          }],
          /**
           * Ring Offset Width
           * @see https://v3.tailwindcss.com/docs/ring-offset-width
           * @deprecated since Tailwind CSS v4.0.0
           * @see https://github.com/tailwindlabs/tailwindcss/blob/v4.0.0/packages/tailwindcss/src/utilities.ts#L4158
           */
          "ring-offset-w": [{
            "ring-offset": [isNumber, isArbitraryLength]
          }],
          /**
           * Ring Offset Color
           * @see https://v3.tailwindcss.com/docs/ring-offset-color
           * @deprecated since Tailwind CSS v4.0.0
           * @see https://github.com/tailwindlabs/tailwindcss/blob/v4.0.0/packages/tailwindcss/src/utilities.ts#L4158
           */
          "ring-offset-color": [{
            "ring-offset": scaleColor()
          }],
          /**
           * Inset Ring Width
           * @see https://tailwindcss.com/docs/box-shadow#adding-an-inset-ring
           */
          "inset-ring-w": [{
            "inset-ring": scaleBorderWidth()
          }],
          /**
           * Inset Ring Color
           * @see https://tailwindcss.com/docs/box-shadow#setting-the-inset-ring-color
           */
          "inset-ring-color": [{
            "inset-ring": scaleColor()
          }],
          /**
           * Text Shadow
           * @see https://tailwindcss.com/docs/text-shadow
           */
          "text-shadow": [{
            "text-shadow": ["none", themeTextShadow, isArbitraryVariableShadow, isArbitraryShadow]
          }],
          /**
           * Text Shadow Color
           * @see https://tailwindcss.com/docs/text-shadow#setting-the-shadow-color
           */
          "text-shadow-color": [{
            "text-shadow": scaleColor()
          }],
          /**
           * Opacity
           * @see https://tailwindcss.com/docs/opacity
           */
          opacity: [{
            opacity: [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Mix Blend Mode
           * @see https://tailwindcss.com/docs/mix-blend-mode
           */
          "mix-blend": [{
            "mix-blend": [...scaleBlendMode(), "plus-darker", "plus-lighter"]
          }],
          /**
           * Background Blend Mode
           * @see https://tailwindcss.com/docs/background-blend-mode
           */
          "bg-blend": [{
            "bg-blend": scaleBlendMode()
          }],
          /**
           * Mask Clip
           * @see https://tailwindcss.com/docs/mask-clip
           */
          "mask-clip": [{
            "mask-clip": ["border", "padding", "content", "fill", "stroke", "view"]
          }, "mask-no-clip"],
          /**
           * Mask Composite
           * @see https://tailwindcss.com/docs/mask-composite
           */
          "mask-composite": [{
            mask: ["add", "subtract", "intersect", "exclude"]
          }],
          /**
           * Mask Image
           * @see https://tailwindcss.com/docs/mask-image
           */
          "mask-image-linear-pos": [{
            "mask-linear": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          "mask-image-linear-from-pos": [{
            "mask-linear-from": scaleMaskImagePosition()
          }],
          "mask-image-linear-to-pos": [{
            "mask-linear-to": scaleMaskImagePosition()
          }],
          "mask-image-linear-from-color": [{
            "mask-linear-from": scaleColor()
          }],
          "mask-image-linear-to-color": [{
            "mask-linear-to": scaleColor()
          }],
          "mask-image-t-from-pos": [{
            "mask-t-from": scaleMaskImagePosition()
          }],
          "mask-image-t-to-pos": [{
            "mask-t-to": scaleMaskImagePosition()
          }],
          "mask-image-t-from-color": [{
            "mask-t-from": scaleColor()
          }],
          "mask-image-t-to-color": [{
            "mask-t-to": scaleColor()
          }],
          "mask-image-r-from-pos": [{
            "mask-r-from": scaleMaskImagePosition()
          }],
          "mask-image-r-to-pos": [{
            "mask-r-to": scaleMaskImagePosition()
          }],
          "mask-image-r-from-color": [{
            "mask-r-from": scaleColor()
          }],
          "mask-image-r-to-color": [{
            "mask-r-to": scaleColor()
          }],
          "mask-image-b-from-pos": [{
            "mask-b-from": scaleMaskImagePosition()
          }],
          "mask-image-b-to-pos": [{
            "mask-b-to": scaleMaskImagePosition()
          }],
          "mask-image-b-from-color": [{
            "mask-b-from": scaleColor()
          }],
          "mask-image-b-to-color": [{
            "mask-b-to": scaleColor()
          }],
          "mask-image-l-from-pos": [{
            "mask-l-from": scaleMaskImagePosition()
          }],
          "mask-image-l-to-pos": [{
            "mask-l-to": scaleMaskImagePosition()
          }],
          "mask-image-l-from-color": [{
            "mask-l-from": scaleColor()
          }],
          "mask-image-l-to-color": [{
            "mask-l-to": scaleColor()
          }],
          "mask-image-x-from-pos": [{
            "mask-x-from": scaleMaskImagePosition()
          }],
          "mask-image-x-to-pos": [{
            "mask-x-to": scaleMaskImagePosition()
          }],
          "mask-image-x-from-color": [{
            "mask-x-from": scaleColor()
          }],
          "mask-image-x-to-color": [{
            "mask-x-to": scaleColor()
          }],
          "mask-image-y-from-pos": [{
            "mask-y-from": scaleMaskImagePosition()
          }],
          "mask-image-y-to-pos": [{
            "mask-y-to": scaleMaskImagePosition()
          }],
          "mask-image-y-from-color": [{
            "mask-y-from": scaleColor()
          }],
          "mask-image-y-to-color": [{
            "mask-y-to": scaleColor()
          }],
          "mask-image-radial": [{
            "mask-radial": [isArbitraryVariable, isArbitraryValue]
          }],
          "mask-image-radial-from-pos": [{
            "mask-radial-from": scaleMaskImagePosition()
          }],
          "mask-image-radial-to-pos": [{
            "mask-radial-to": scaleMaskImagePosition()
          }],
          "mask-image-radial-from-color": [{
            "mask-radial-from": scaleColor()
          }],
          "mask-image-radial-to-color": [{
            "mask-radial-to": scaleColor()
          }],
          "mask-image-radial-shape": [{
            mask: ["circle", "ellipse"]
          }],
          "mask-image-radial-size": [{
            "mask-radial": [{
              closest: ["side", "corner"],
              farthest: ["side", "corner"]
            }]
          }],
          "mask-image-radial-pos": [{
            "mask-radial-at": scalePositionWithArbitrary()
          }],
          "mask-image-conic-pos": [{
            "mask-conic": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          "mask-image-conic-from-pos": [{
            "mask-conic-from": scaleMaskImagePosition()
          }],
          "mask-image-conic-to-pos": [{
            "mask-conic-to": scaleMaskImagePosition()
          }],
          "mask-image-conic-from-color": [{
            "mask-conic-from": scaleColor()
          }],
          "mask-image-conic-to-color": [{
            "mask-conic-to": scaleColor()
          }],
          /**
           * Mask Mode
           * @see https://tailwindcss.com/docs/mask-mode
           */
          "mask-mode": [{
            mask: ["alpha", "luminance", "match"]
          }],
          /**
           * Mask Origin
           * @see https://tailwindcss.com/docs/mask-origin
           */
          "mask-origin": [{
            "mask-origin": ["border", "padding", "content", "fill", "stroke", "view"]
          }],
          /**
           * Mask Position
           * @see https://tailwindcss.com/docs/mask-position
           */
          "mask-position": [{
            mask: scaleBgPosition()
          }],
          /**
           * Mask Repeat
           * @see https://tailwindcss.com/docs/mask-repeat
           */
          "mask-repeat": [{
            mask: scaleBgRepeat()
          }],
          /**
           * Mask Size
           * @see https://tailwindcss.com/docs/mask-size
           */
          "mask-size": [{
            mask: scaleBgSize()
          }],
          /**
           * Mask Type
           * @see https://tailwindcss.com/docs/mask-type
           */
          "mask-type": [{
            "mask-type": ["alpha", "luminance"]
          }],
          /**
           * Mask Image
           * @see https://tailwindcss.com/docs/mask-image
           */
          "mask-image": [{
            mask: ["none", isArbitraryVariable, isArbitraryValue]
          }],
          // ---------------
          // --- Filters ---
          // ---------------
          /**
           * Filter
           * @see https://tailwindcss.com/docs/filter
           */
          filter: [{
            filter: [
              // Deprecated since Tailwind CSS v3.0.0
              "",
              "none",
              isArbitraryVariable,
              isArbitraryValue
            ]
          }],
          /**
           * Blur
           * @see https://tailwindcss.com/docs/blur
           */
          blur: [{
            blur: scaleBlur()
          }],
          /**
           * Brightness
           * @see https://tailwindcss.com/docs/brightness
           */
          brightness: [{
            brightness: [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Contrast
           * @see https://tailwindcss.com/docs/contrast
           */
          contrast: [{
            contrast: [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Drop Shadow
           * @see https://tailwindcss.com/docs/drop-shadow
           */
          "drop-shadow": [{
            "drop-shadow": [
              // Deprecated since Tailwind CSS v4.0.0
              "",
              "none",
              themeDropShadow,
              isArbitraryVariableShadow,
              isArbitraryShadow
            ]
          }],
          /**
           * Drop Shadow Color
           * @see https://tailwindcss.com/docs/filter-drop-shadow#setting-the-shadow-color
           */
          "drop-shadow-color": [{
            "drop-shadow": scaleColor()
          }],
          /**
           * Grayscale
           * @see https://tailwindcss.com/docs/grayscale
           */
          grayscale: [{
            grayscale: ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Hue Rotate
           * @see https://tailwindcss.com/docs/hue-rotate
           */
          "hue-rotate": [{
            "hue-rotate": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Invert
           * @see https://tailwindcss.com/docs/invert
           */
          invert: [{
            invert: ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Saturate
           * @see https://tailwindcss.com/docs/saturate
           */
          saturate: [{
            saturate: [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Sepia
           * @see https://tailwindcss.com/docs/sepia
           */
          sepia: [{
            sepia: ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Filter
           * @see https://tailwindcss.com/docs/backdrop-filter
           */
          "backdrop-filter": [{
            "backdrop-filter": [
              // Deprecated since Tailwind CSS v3.0.0
              "",
              "none",
              isArbitraryVariable,
              isArbitraryValue
            ]
          }],
          /**
           * Backdrop Blur
           * @see https://tailwindcss.com/docs/backdrop-blur
           */
          "backdrop-blur": [{
            "backdrop-blur": scaleBlur()
          }],
          /**
           * Backdrop Brightness
           * @see https://tailwindcss.com/docs/backdrop-brightness
           */
          "backdrop-brightness": [{
            "backdrop-brightness": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Contrast
           * @see https://tailwindcss.com/docs/backdrop-contrast
           */
          "backdrop-contrast": [{
            "backdrop-contrast": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Grayscale
           * @see https://tailwindcss.com/docs/backdrop-grayscale
           */
          "backdrop-grayscale": [{
            "backdrop-grayscale": ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Hue Rotate
           * @see https://tailwindcss.com/docs/backdrop-hue-rotate
           */
          "backdrop-hue-rotate": [{
            "backdrop-hue-rotate": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Invert
           * @see https://tailwindcss.com/docs/backdrop-invert
           */
          "backdrop-invert": [{
            "backdrop-invert": ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Opacity
           * @see https://tailwindcss.com/docs/backdrop-opacity
           */
          "backdrop-opacity": [{
            "backdrop-opacity": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Saturate
           * @see https://tailwindcss.com/docs/backdrop-saturate
           */
          "backdrop-saturate": [{
            "backdrop-saturate": [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Backdrop Sepia
           * @see https://tailwindcss.com/docs/backdrop-sepia
           */
          "backdrop-sepia": [{
            "backdrop-sepia": ["", isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          // --------------
          // --- Tables ---
          // --------------
          /**
           * Border Collapse
           * @see https://tailwindcss.com/docs/border-collapse
           */
          "border-collapse": [{
            border: ["collapse", "separate"]
          }],
          /**
           * Border Spacing
           * @see https://tailwindcss.com/docs/border-spacing
           */
          "border-spacing": [{
            "border-spacing": scaleUnambiguousSpacing()
          }],
          /**
           * Border Spacing X
           * @see https://tailwindcss.com/docs/border-spacing
           */
          "border-spacing-x": [{
            "border-spacing-x": scaleUnambiguousSpacing()
          }],
          /**
           * Border Spacing Y
           * @see https://tailwindcss.com/docs/border-spacing
           */
          "border-spacing-y": [{
            "border-spacing-y": scaleUnambiguousSpacing()
          }],
          /**
           * Table Layout
           * @see https://tailwindcss.com/docs/table-layout
           */
          "table-layout": [{
            table: ["auto", "fixed"]
          }],
          /**
           * Caption Side
           * @see https://tailwindcss.com/docs/caption-side
           */
          caption: [{
            caption: ["top", "bottom"]
          }],
          // ---------------------------------
          // --- Transitions and Animation ---
          // ---------------------------------
          /**
           * Transition Property
           * @see https://tailwindcss.com/docs/transition-property
           */
          transition: [{
            transition: ["", "all", "colors", "opacity", "shadow", "transform", "none", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Transition Behavior
           * @see https://tailwindcss.com/docs/transition-behavior
           */
          "transition-behavior": [{
            transition: ["normal", "discrete"]
          }],
          /**
           * Transition Duration
           * @see https://tailwindcss.com/docs/transition-duration
           */
          duration: [{
            duration: [isNumber, "initial", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Transition Timing Function
           * @see https://tailwindcss.com/docs/transition-timing-function
           */
          ease: [{
            ease: ["linear", "initial", themeEase, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Transition Delay
           * @see https://tailwindcss.com/docs/transition-delay
           */
          delay: [{
            delay: [isNumber, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Animation
           * @see https://tailwindcss.com/docs/animation
           */
          animate: [{
            animate: ["none", themeAnimate, isArbitraryVariable, isArbitraryValue]
          }],
          // ------------------
          // --- Transforms ---
          // ------------------
          /**
           * Backface Visibility
           * @see https://tailwindcss.com/docs/backface-visibility
           */
          backface: [{
            backface: ["hidden", "visible"]
          }],
          /**
           * Perspective
           * @see https://tailwindcss.com/docs/perspective
           */
          perspective: [{
            perspective: [themePerspective, isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Perspective Origin
           * @see https://tailwindcss.com/docs/perspective-origin
           */
          "perspective-origin": [{
            "perspective-origin": scalePositionWithArbitrary()
          }],
          /**
           * Rotate
           * @see https://tailwindcss.com/docs/rotate
           */
          rotate: [{
            rotate: scaleRotate()
          }],
          /**
           * Rotate X
           * @see https://tailwindcss.com/docs/rotate
           */
          "rotate-x": [{
            "rotate-x": scaleRotate()
          }],
          /**
           * Rotate Y
           * @see https://tailwindcss.com/docs/rotate
           */
          "rotate-y": [{
            "rotate-y": scaleRotate()
          }],
          /**
           * Rotate Z
           * @see https://tailwindcss.com/docs/rotate
           */
          "rotate-z": [{
            "rotate-z": scaleRotate()
          }],
          /**
           * Scale
           * @see https://tailwindcss.com/docs/scale
           */
          scale: [{
            scale: scaleScale()
          }],
          /**
           * Scale X
           * @see https://tailwindcss.com/docs/scale
           */
          "scale-x": [{
            "scale-x": scaleScale()
          }],
          /**
           * Scale Y
           * @see https://tailwindcss.com/docs/scale
           */
          "scale-y": [{
            "scale-y": scaleScale()
          }],
          /**
           * Scale Z
           * @see https://tailwindcss.com/docs/scale
           */
          "scale-z": [{
            "scale-z": scaleScale()
          }],
          /**
           * Scale 3D
           * @see https://tailwindcss.com/docs/scale
           */
          "scale-3d": ["scale-3d"],
          /**
           * Skew
           * @see https://tailwindcss.com/docs/skew
           */
          skew: [{
            skew: scaleSkew()
          }],
          /**
           * Skew X
           * @see https://tailwindcss.com/docs/skew
           */
          "skew-x": [{
            "skew-x": scaleSkew()
          }],
          /**
           * Skew Y
           * @see https://tailwindcss.com/docs/skew
           */
          "skew-y": [{
            "skew-y": scaleSkew()
          }],
          /**
           * Transform
           * @see https://tailwindcss.com/docs/transform
           */
          transform: [{
            transform: [isArbitraryVariable, isArbitraryValue, "", "none", "gpu", "cpu"]
          }],
          /**
           * Transform Origin
           * @see https://tailwindcss.com/docs/transform-origin
           */
          "transform-origin": [{
            origin: scalePositionWithArbitrary()
          }],
          /**
           * Transform Style
           * @see https://tailwindcss.com/docs/transform-style
           */
          "transform-style": [{
            transform: ["3d", "flat"]
          }],
          /**
           * Transform Box
           * @see https://github.com/tailwindlabs/tailwindcss/pull/13248
           */
          "transform-box": [{
            transform: ["content", "border", "fill", "stroke", "view"]
          }],
          /**
           * Translate
           * @see https://tailwindcss.com/docs/translate
           */
          translate: [{
            translate: scaleTranslate()
          }],
          /**
           * Translate X
           * @see https://tailwindcss.com/docs/translate
           */
          "translate-x": [{
            "translate-x": scaleTranslate()
          }],
          /**
           * Translate Y
           * @see https://tailwindcss.com/docs/translate
           */
          "translate-y": [{
            "translate-y": scaleTranslate()
          }],
          /**
           * Translate Z
           * @see https://tailwindcss.com/docs/translate
           */
          "translate-z": [{
            "translate-z": scaleTranslate()
          }],
          /**
           * Translate None
           * @see https://tailwindcss.com/docs/translate
           */
          "translate-none": ["translate-none"],
          /**
           * Translate 3D
           * @see https://github.com/tailwindlabs/tailwindcss/pull/13248
           */
          "translate-3d": ["translate-3d"],
          /**
           * Zoom
           * @see https://tailwindcss.com/docs/zoom
           */
          zoom: [{
            zoom: [isInteger, isArbitraryVariable, isArbitraryValue]
          }],
          // ---------------------
          // --- Interactivity ---
          // ---------------------
          /**
           * Accent Color
           * @see https://tailwindcss.com/docs/accent-color
           */
          accent: [{
            accent: scaleColor()
          }],
          /**
           * Appearance
           * @see https://tailwindcss.com/docs/appearance
           */
          appearance: [{
            appearance: ["none", "auto"]
          }],
          /**
           * Caret Color
           * @see https://tailwindcss.com/docs/just-in-time-mode#caret-color-utilities
           */
          "caret-color": [{
            caret: scaleColor()
          }],
          /**
           * Color Scheme
           * @see https://tailwindcss.com/docs/color-scheme
           */
          "color-scheme": [{
            scheme: ["normal", "dark", "light", "light-dark", "only-dark", "only-light"]
          }],
          /**
           * Cursor
           * @see https://tailwindcss.com/docs/cursor
           */
          cursor: [{
            cursor: ["auto", "default", "pointer", "wait", "text", "move", "help", "not-allowed", "none", "context-menu", "progress", "cell", "crosshair", "vertical-text", "alias", "copy", "no-drop", "grab", "grabbing", "all-scroll", "col-resize", "row-resize", "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize", "zoom-in", "zoom-out", isArbitraryVariable, isArbitraryValue]
          }],
          /**
           * Field Sizing
           * @see https://tailwindcss.com/docs/field-sizing
           */
          "field-sizing": [{
            "field-sizing": ["fixed", "content"]
          }],
          /**
           * Pointer Events
           * @see https://tailwindcss.com/docs/pointer-events
           */
          "pointer-events": [{
            "pointer-events": ["auto", "none"]
          }],
          /**
           * Resize
           * @see https://tailwindcss.com/docs/resize
           */
          resize: [{
            resize: ["none", "", "y", "x"]
          }],
          /**
           * Scroll Behavior
           * @see https://tailwindcss.com/docs/scroll-behavior
           */
          "scroll-behavior": [{
            scroll: ["auto", "smooth"]
          }],
          /**
           * Scrollbar Thumb Color
           * @see https://tailwindcss.com/docs/scrollbar-color
           */
          "scrollbar-thumb-color": [{
            "scrollbar-thumb": scaleColor()
          }],
          /**
           * Scrollbar Track Color
           * @see https://tailwindcss.com/docs/scrollbar-color
           */
          "scrollbar-track-color": [{
            "scrollbar-track": scaleColor()
          }],
          /**
           * Scrollbar Gutter
           * @see https://tailwindcss.com/docs/scrollbar-gutter
           */
          "scrollbar-gutter": [{
            "scrollbar-gutter": ["auto", "stable", "both"]
          }],
          /**
           * Scrollbar Width
           * @see https://tailwindcss.com/docs/scrollbar-width
           */
          "scrollbar-w": [{
            scrollbar: ["auto", "thin", "none"]
          }],
          /**
           * Scroll Margin
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-m": [{
            "scroll-m": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Inline
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mx": [{
            "scroll-mx": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Block
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-my": [{
            "scroll-my": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Inline Start
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-ms": [{
            "scroll-ms": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Inline End
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-me": [{
            "scroll-me": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Block Start
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mbs": [{
            "scroll-mbs": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Block End
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mbe": [{
            "scroll-mbe": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Top
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mt": [{
            "scroll-mt": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Right
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mr": [{
            "scroll-mr": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Bottom
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-mb": [{
            "scroll-mb": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Margin Left
           * @see https://tailwindcss.com/docs/scroll-margin
           */
          "scroll-ml": [{
            "scroll-ml": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-p": [{
            "scroll-p": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Inline
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-px": [{
            "scroll-px": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Block
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-py": [{
            "scroll-py": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Inline Start
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-ps": [{
            "scroll-ps": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Inline End
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pe": [{
            "scroll-pe": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Block Start
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pbs": [{
            "scroll-pbs": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Block End
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pbe": [{
            "scroll-pbe": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Top
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pt": [{
            "scroll-pt": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Right
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pr": [{
            "scroll-pr": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Bottom
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pb": [{
            "scroll-pb": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Padding Left
           * @see https://tailwindcss.com/docs/scroll-padding
           */
          "scroll-pl": [{
            "scroll-pl": scaleUnambiguousSpacing()
          }],
          /**
           * Scroll Snap Align
           * @see https://tailwindcss.com/docs/scroll-snap-align
           */
          "snap-align": [{
            snap: ["start", "end", "center", "align-none"]
          }],
          /**
           * Scroll Snap Stop
           * @see https://tailwindcss.com/docs/scroll-snap-stop
           */
          "snap-stop": [{
            snap: ["normal", "always"]
          }],
          /**
           * Scroll Snap Type
           * @see https://tailwindcss.com/docs/scroll-snap-type
           */
          "snap-type": [{
            snap: ["none", "x", "y", "both"]
          }],
          /**
           * Scroll Snap Type Strictness
           * @see https://tailwindcss.com/docs/scroll-snap-type
           */
          "snap-strictness": [{
            snap: ["mandatory", "proximity"]
          }],
          /**
           * Touch Action
           * @see https://tailwindcss.com/docs/touch-action
           */
          touch: [{
            touch: ["auto", "none", "manipulation"]
          }],
          /**
           * Touch Action X
           * @see https://tailwindcss.com/docs/touch-action
           */
          "touch-x": [{
            "touch-pan": ["x", "left", "right"]
          }],
          /**
           * Touch Action Y
           * @see https://tailwindcss.com/docs/touch-action
           */
          "touch-y": [{
            "touch-pan": ["y", "up", "down"]
          }],
          /**
           * Touch Action Pinch Zoom
           * @see https://tailwindcss.com/docs/touch-action
           */
          "touch-pz": ["touch-pinch-zoom"],
          /**
           * User Select
           * @see https://tailwindcss.com/docs/user-select
           */
          select: [{
            select: ["none", "text", "all", "auto"]
          }],
          /**
           * Will Change
           * @see https://tailwindcss.com/docs/will-change
           */
          "will-change": [{
            "will-change": ["auto", "scroll", "contents", "transform", isArbitraryVariable, isArbitraryValue]
          }],
          // -----------
          // --- SVG ---
          // -----------
          /**
           * Fill
           * @see https://tailwindcss.com/docs/fill
           */
          fill: [{
            fill: ["none", ...scaleColor()]
          }],
          /**
           * Stroke Width
           * @see https://tailwindcss.com/docs/stroke-width
           */
          "stroke-w": [{
            stroke: [isNumber, isArbitraryVariableLength, isArbitraryLength, isArbitraryNumber]
          }],
          /**
           * Stroke
           * @see https://tailwindcss.com/docs/stroke
           */
          stroke: [{
            stroke: ["none", ...scaleColor()]
          }],
          // ---------------------
          // --- Accessibility ---
          // ---------------------
          /**
           * Forced Color Adjust
           * @see https://tailwindcss.com/docs/forced-color-adjust
           */
          "forced-color-adjust": [{
            "forced-color-adjust": ["auto", "none"]
          }]
        },
        conflictingClassGroups: {
          "container-named": ["container-type"],
          overflow: ["overflow-x", "overflow-y"],
          overscroll: ["overscroll-x", "overscroll-y"],
          inset: ["inset-x", "inset-y", "inset-bs", "inset-be", "start", "end", "top", "right", "bottom", "left"],
          "inset-x": ["start", "end", "right", "left"],
          "inset-y": ["inset-bs", "inset-be", "top", "bottom"],
          flex: ["basis", "grow", "shrink"],
          gap: ["gap-x", "gap-y"],
          "place-content": ["align-content", "justify-content"],
          "place-items": ["align-items", "justify-items"],
          "place-self": ["align-self", "justify-self"],
          p: ["px", "py", "ps", "pe", "pbs", "pbe", "pt", "pr", "pb", "pl"],
          px: ["ps", "pe", "pr", "pl"],
          py: ["pbs", "pbe", "pt", "pb"],
          m: ["mx", "my", "ms", "me", "mbs", "mbe", "mt", "mr", "mb", "ml"],
          mx: ["ms", "me", "mr", "ml"],
          my: ["mbs", "mbe", "mt", "mb"],
          size: ["w", "h"],
          // Kept for compatibility although Tailwind CSS v4 doesn't need it: font sizes without a line-height modifier don't override an earlier `leading-*` class (see `conflictingClassGroupModifiers` below). Removing it in v3.7.1 changed merge results that projects relied on, so it was restored and stays until the next major version. Overriding it with an empty array opts into the Tailwind CSS v4 behavior, see the configuration docs.
          "font-size": ["leading"],
          "fvn-normal": ["fvn-ordinal", "fvn-slashed-zero", "fvn-figure", "fvn-spacing", "fvn-fraction"],
          "fvn-ordinal": ["fvn-normal"],
          "fvn-slashed-zero": ["fvn-normal"],
          "fvn-figure": ["fvn-normal"],
          "fvn-spacing": ["fvn-normal"],
          "fvn-fraction": ["fvn-normal"],
          "line-clamp": ["display", "overflow"],
          // Tailwind emits `truncate` before the `overflow`, `text-overflow` and `whitespace` utilities, so keeping an earlier `overflow-x-auto` or `whitespace-normal` undoes part of it. A later one is meant to override just its own property.
          truncate: ["text-overflow", "overflow", "overflow-x", "overflow-y", "whitespace"],
          // Tailwind emits these utilities after `sr-only`, so keeping an earlier `relative` or `p-4` undoes the hide. Removing them is safe because `not-sr-only` resets the same properties when the element is revealed.
          // Border width and min/max sizes stay independent because `not-sr-only` doesn't reset them, so they still apply once the element is revealed. While hidden they don't undo the hide: the element is absolutely positioned and clipped away.
          // `not-sr-only` only conflicts with `sr-only`: Tailwind emits these utilities after it too, so an earlier `relative` or `p-4` is meant to apply once the element is visible.
          sr: ["not-sr", "position", "size", "w", "h", "p", "px", "py", "ps", "pe", "pbs", "pbe", "pt", "pr", "pb", "pl", "m", "mx", "my", "ms", "me", "mbs", "mbe", "mt", "mr", "mb", "ml", "overflow", "overflow-x", "overflow-y", "whitespace"],
          "not-sr": ["sr"],
          rounded: ["rounded-s", "rounded-e", "rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-ss", "rounded-se", "rounded-ee", "rounded-es", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl"],
          "rounded-s": ["rounded-ss", "rounded-es"],
          "rounded-e": ["rounded-se", "rounded-ee"],
          "rounded-t": ["rounded-tl", "rounded-tr"],
          "rounded-r": ["rounded-tr", "rounded-br"],
          "rounded-b": ["rounded-br", "rounded-bl"],
          "rounded-l": ["rounded-tl", "rounded-bl"],
          "border-spacing": ["border-spacing-x", "border-spacing-y"],
          "border-w": ["border-w-x", "border-w-y", "border-w-s", "border-w-e", "border-w-bs", "border-w-be", "border-w-t", "border-w-r", "border-w-b", "border-w-l"],
          "border-w-x": ["border-w-s", "border-w-e", "border-w-r", "border-w-l"],
          "border-w-y": ["border-w-bs", "border-w-be", "border-w-t", "border-w-b"],
          "border-color": ["border-color-x", "border-color-y", "border-color-s", "border-color-e", "border-color-bs", "border-color-be", "border-color-t", "border-color-r", "border-color-b", "border-color-l"],
          "border-color-x": ["border-color-s", "border-color-e", "border-color-r", "border-color-l"],
          "border-color-y": ["border-color-bs", "border-color-be", "border-color-t", "border-color-b"],
          "mask-image-x-from-pos": ["mask-image-r-from-pos", "mask-image-l-from-pos"],
          "mask-image-x-to-pos": ["mask-image-r-to-pos", "mask-image-l-to-pos"],
          "mask-image-x-from-color": ["mask-image-r-from-color", "mask-image-l-from-color"],
          "mask-image-x-to-color": ["mask-image-r-to-color", "mask-image-l-to-color"],
          "mask-image-y-from-pos": ["mask-image-t-from-pos", "mask-image-b-from-pos"],
          "mask-image-y-to-pos": ["mask-image-t-to-pos", "mask-image-b-to-pos"],
          "mask-image-y-from-color": ["mask-image-t-from-color", "mask-image-b-from-color"],
          "mask-image-y-to-color": ["mask-image-t-to-color", "mask-image-b-to-color"],
          translate: ["translate-x", "translate-y", "translate-none"],
          "translate-none": ["translate", "translate-x", "translate-y", "translate-z", "translate-3d"],
          "translate-x": ["translate-none"],
          "translate-y": ["translate-none"],
          "translate-z": ["translate-none"],
          // `translate-3d` only switches the `translate` property to all three axis variables, so it composes with the axis utilities like `scale-3d` does with the scale ones. Only `translate-none` sets the property to something else.
          "translate-3d": ["translate-none"],
          "scroll-m": ["scroll-mx", "scroll-my", "scroll-ms", "scroll-me", "scroll-mbs", "scroll-mbe", "scroll-mt", "scroll-mr", "scroll-mb", "scroll-ml"],
          "scroll-mx": ["scroll-ms", "scroll-me", "scroll-mr", "scroll-ml"],
          "scroll-my": ["scroll-mbs", "scroll-mbe", "scroll-mt", "scroll-mb"],
          "scroll-p": ["scroll-px", "scroll-py", "scroll-ps", "scroll-pe", "scroll-pbs", "scroll-pbe", "scroll-pt", "scroll-pr", "scroll-pb", "scroll-pl"],
          "scroll-px": ["scroll-ps", "scroll-pe", "scroll-pr", "scroll-pl"],
          "scroll-py": ["scroll-pbs", "scroll-pbe", "scroll-pt", "scroll-pb"],
          contain: ["contain-size", "contain-layout", "contain-paint", "contain-style"],
          "contain-size": ["contain"],
          "contain-layout": ["contain"],
          "contain-paint": ["contain"],
          "contain-style": ["contain"],
          touch: ["touch-x", "touch-y", "touch-pz"],
          "touch-x": ["touch"],
          "touch-y": ["touch"],
          "touch-pz": ["touch"]
        },
        conflictingClassGroupModifiers: {
          // Only a font size with a line-height modifier like `text-lg/7` sets `line-height` directly. Without a modifier, font sizes don't conflict with `leading-*` in Tailwind CSS v4: arbitrary ones only set `font-size`, and the theme ones set `line-height: var(--tw-leading, …)`, so an earlier `leading-*` keeps applying. This entry is what's left when the `font-size` conflict in `conflictingClassGroups` is removed.
          "font-size": ["leading"]
        },
        postfixLookupClassGroups: ["container-type"],
        orderSensitiveModifiers: ["*", "**", "after", "backdrop", "before", "details-content", "file", "first-letter", "first-line", "marker", "placeholder", "selection"]
      };
    };
    mergeConfigs = (baseConfig, {
      cacheSize,
      prefix,
      experimentalParseClassName,
      extend = {},
      override = {}
    }) => {
      overrideProperty(baseConfig, "cacheSize", cacheSize);
      overrideProperty(baseConfig, "prefix", prefix);
      overrideProperty(baseConfig, "experimentalParseClassName", experimentalParseClassName);
      overrideConfigProperties(baseConfig.theme, override.theme);
      overrideConfigProperties(baseConfig.classGroups, override.classGroups);
      overrideConfigProperties(baseConfig.conflictingClassGroups, override.conflictingClassGroups);
      overrideConfigProperties(baseConfig.conflictingClassGroupModifiers, override.conflictingClassGroupModifiers);
      overrideProperty(baseConfig, "postfixLookupClassGroups", override.postfixLookupClassGroups);
      overrideProperty(baseConfig, "orderSensitiveModifiers", override.orderSensitiveModifiers);
      mergeConfigProperties(baseConfig.theme, extend.theme);
      mergeConfigProperties(baseConfig.classGroups, extend.classGroups);
      mergeConfigProperties(baseConfig.conflictingClassGroups, extend.conflictingClassGroups);
      mergeConfigProperties(baseConfig.conflictingClassGroupModifiers, extend.conflictingClassGroupModifiers);
      mergeArrayProperties(baseConfig, extend, "postfixLookupClassGroups");
      mergeArrayProperties(baseConfig, extend, "orderSensitiveModifiers");
      return baseConfig;
    };
    overrideProperty = (baseObject, overrideKey, overrideValue) => {
      if (overrideValue !== void 0) {
        baseObject[overrideKey] = overrideValue;
      }
    };
    overrideConfigProperties = (baseObject, overrideObject) => {
      if (overrideObject) {
        for (const key in overrideObject) {
          overrideProperty(baseObject, key, overrideObject[key]);
        }
      }
    };
    mergeConfigProperties = (baseObject, mergeObject) => {
      if (mergeObject) {
        for (const key in mergeObject) {
          mergeArrayProperties(baseObject, mergeObject, key);
        }
      }
    };
    mergeArrayProperties = (baseObject, mergeObject, key) => {
      const mergeValue = mergeObject[key];
      if (mergeValue !== void 0) {
        baseObject[key] = baseObject[key] ? baseObject[key].concat(mergeValue) : mergeValue;
      }
    };
    extendTailwindMerge = (configExtension, ...createConfig) => typeof configExtension === "function" ? createTailwindMerge(getDefaultConfig, configExtension, ...createConfig) : createTailwindMerge(() => mergeConfigs(getDefaultConfig(), configExtension), ...createConfig);
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/lib/utils.ts
function cn(...inputs) {
  return mergeUiClasses(clsx(inputs));
}
var mergeUiClasses;
var init_utils = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/lib/utils.ts"() {
    init_clsx();
    init_bundle_mjs();
    mergeUiClasses = extendTailwindMerge({
      extend: {
        classGroups: {
          // text-ui-* 是字号而不是 text color；显式注册，避免和 text-foreground 等颜色类互相覆盖。
          "font-size": [
            "text-ui-xl",
            "text-ui-lg",
            "text-ui-base",
            "text-ui-caption",
            "text-ui-sm",
            "text-ui-xs",
            "text-mobile-input-safe"
          ]
        }
      }
    });
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/types.ts
function laneClassOf(laneId) {
  if (laneId === WORKSPACE_LANE_ID) return "workspace";
  if (laneId === UNKNOWN_LANE_ID) return "unresolved";
  return "agent";
}
var WORKSPACE_LANE_ID, UNKNOWN_LANE_ID, MAIN_LANE_ID, UNPHASED_PHASE_ID, IMPLICIT_PHASE_ID;
var init_types = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/types.ts"() {
    WORKSPACE_LANE_ID = "workspace";
    UNKNOWN_LANE_ID = "unknown";
    MAIN_LANE_ID = "main";
    UNPHASED_PHASE_ID = "unphased";
    IMPLICIT_PHASE_ID = "workflow";
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/name-pattern.ts
function formatNamePattern(pattern) {
  if (pattern === void 0) return void 0;
  const head = pattern.head ?? "";
  const tail = pattern.tail ?? "";
  if (head === "" && tail === "") return void 0;
  return `${head}${ELLIPSIS}${tail}`;
}
var ELLIPSIS;
var init_name_pattern = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/name-pattern.ts"() {
    ELLIPSIS = "…";
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/lane-name.ts
function laneDisplayName(lane, formatMessage) {
  const classNameId = NAME_ID_BY_CLASS[lane.laneClass];
  if (classNameId !== void 0) return formatMessage({ id: classNameId });
  if (lane.name !== void 0) return lane.name;
  const patterned = formatNamePattern(lane.namePattern);
  if (patterned !== void 0) return patterned;
  return lane.anonymousIndex === void 0 ? formatMessage({ id: "chat.toolCall.workflow.graph.lane.anonymous" }) : formatMessage(
    { id: "chat.toolCall.workflow.graph.lane.anonymousIndexed" },
    { index: lane.anonymousIndex }
  );
}
function anonymousLaneIndexes(lanes) {
  const anonymous = lanes.filter(
    (lane) => lane.name === void 0 && formatNamePattern(lane.namePattern) === void 0 && laneClassOf(lane.id) === "agent" && // 主代理的车道从不画出来：算进来，唯一一条真匿名车道就会平白带上「1」。
    lane.id !== MAIN_LANE_ID
  );
  if (anonymous.length < 2) return /* @__PURE__ */ new Map();
  return new Map(anonymous.map((lane, index) => [lane.id, index + 1]));
}
function laneRefsById(lanes) {
  const anonymousIndexes = anonymousLaneIndexes(lanes);
  return new Map(
    lanes.map((lane) => {
      const anonymousIndex = anonymousIndexes.get(lane.id);
      return [
        lane.id,
        {
          id: lane.id,
          laneClass: laneClassOf(lane.id),
          ...lane.name === void 0 ? {} : { name: lane.name },
          ...lane.namePattern === void 0 ? {} : { namePattern: lane.namePattern },
          ...anonymousIndex === void 0 ? {} : { anonymousIndex }
        }
      ];
    })
  );
}
var NAME_ID_BY_CLASS;
var init_lane_name = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/lane-name.ts"() {
    init_types();
    init_name_pattern();
    NAME_ID_BY_CLASS = {
      unresolved: "chat.toolCall.workflow.graph.lane.unresolved",
      workspace: "chat.toolCall.workflow.graph.lane.script"
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/phase-name.ts
function phaseDisplayName(phase, formatMessage) {
  if (phase.name !== void 0) return phase.name;
  if (phase.id === UNPHASED_PHASE_ID) {
    return formatMessage({ id: "chat.toolCall.workflow.graph.phase.unphased" });
  }
  if (phase.id === IMPLICIT_PHASE_ID) {
    return formatMessage({ id: "chat.toolCall.workflow.graph.phase.workflow" });
  }
  return phase.id;
}
function phaseNameMatches(displayName, runtimeName) {
  if (displayName === void 0 || runtimeName === void 0) return false;
  if (displayName === runtimeName) return true;
  return displayName.length >= DISPLAY_PHASE_NAME_BOUND && runtimeName.startsWith(displayName);
}
var DISPLAY_PHASE_NAME_BOUND;
var init_phase_name = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/phase-name.ts"() {
    init_types();
    DISPLAY_PHASE_NAME_BOUND = 128;
  }
});

// ../../components/local-console/ui/workflow-zcode/intl.tsx
function render(template, values) {
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    const v = values[key];
    return v === void 0 ? "{" + key + "}" : String(v);
  });
}
function createZcodeIntl() {
  return { formatMessage: (d, v) => {
    const t = MESSAGES[d.id];
    return render(t ?? d.id, v);
  } };
}
function ZcodeIntlProvider({ children }) {
  const v = (0, import_react.useMemo)(() => createZcodeIntl(), []);
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)(Ctx.Provider, { value: v, children });
}
function useZCodeIntl() {
  return { intl: (0, import_react.useContext)(Ctx) };
}
var import_react, import_jsx_runtime, MESSAGES, Ctx;
var init_intl = __esm({
  "../../components/local-console/ui/workflow-zcode/intl.tsx"() {
    import_react = require("react");
    import_jsx_runtime = require("react/jsx-runtime");
    MESSAGES = {
      "sidePane.time.justNow": "刚刚",
      "sidePane.time.minutesAgo": "{count} 分钟前",
      "sidePane.time.hoursAgo": "{count} 小时前",
      "sidePane.time.daysAgo": "{count} 天前",
      "chat.toolCall.workflow.writing": "正在编写工作流",
      "chat.toolCall.workflow.revising": "正在修改工作流",
      "chat.toolCall.workflow.draft": "工作流草稿",
      "chat.toolCall.workflow.draftOrdinal": "第 {ordinal} 稿",
      "chat.toolCall.workflow.amend.writing": "正在调整工作流",
      "chat.toolCall.workflow.amend.revising": "正在修改工作流调整",
      "chat.toolCall.workflow.amend.draft": "工作流调整草稿",
      "chat.toolCall.workflow.amend.awaitingConfirmation": "等待调整确认",
      "chat.toolCall.workflow.amend.ran": "工作流调整",
      "chat.toolCall.workflow.amend.amended": "工作流已调整",
      "chat.toolCall.workflow.amend.amends": "调整 run",
      "chat.toolCall.workflow.amend.scriptUnchanged": "脚本不变",
      "chat.toolCall.workflow.awaitingConfirmation": "工作流待确认",
      "chat.toolCall.workflow.running": "正在校验工作流",
      "chat.toolCall.workflow.ran": "工作流",
      "chat.toolCall.workflow.fallbackName": "工作流脚本",
      "chat.toolCall.workflow.feedback": "编译反馈",
      "chat.toolCall.workflow.feedback.lede": "类型检查未通过，脚本未运行；反馈已交回模型，由它修改后重新提交。",
      "chat.toolCall.workflow.feedback.lede.saved": "保存的工作流文件未通过类型检查，脚本未运行；反馈已交回模型，由它修改该文件或保存修正后的版本。",
      "chat.toolCall.workflow.feedback.count": "{count} 条",
      "chat.toolCall.workflow.feedback.countOne": "{count} 条",
      "chat.toolCall.workflow.feedback.rule": "规则 {code}",
      "chat.toolCall.workflow.compiled": "已通过校验",
      "chat.toolCall.workflow.toFix": "{count} 处待修正",
      "chat.toolCall.workflow.notRun": "未运行",
      "chat.toolCall.workflow.truncated": "部分诊断已省略。",
      "chat.toolCall.workflow.noScript": "未提供工作流脚本。",
      "chat.toolCall.workflow.graph.truncated": "图过大，部分参与者已省略。",
      "chat.toolCall.workflow.graph.lane.script": "脚本",
      "chat.toolCall.workflow.graph.lane.unresolved": "未解析",
      "chat.toolCall.workflow.graph.lane.anonymous": "未命名子代理",
      "chat.toolCall.workflow.graph.lane.anonymousIndexed": "未命名子代理 {index}",
      "chat.toolCall.workflow.graph.card.tasks": "{count} 个任务",
      "chat.toolCall.workflow.graph.card.reads": "{count} 次读取",
      "chat.toolCall.workflow.graph.status.running": "运行中",
      "chat.toolCall.workflow.graph.status.done": "已完成",
      "chat.toolCall.workflow.graph.status.failed": "已失败",
      "chat.toolCall.workflow.graph.status.pending": "待开始",
      "chat.toolCall.workflow.graph.phase.unphased": "未分组",
      "chat.toolCall.workflow.graph.phase.workflow": "工作流",
      "chat.toolCall.workflow.timeline.rounds": "已到访 {count} 次",
      "chat.toolCall.workflow.timeline.openAgent": "打开 {name} 的会话记录",
      "chat.toolCall.workflow.timeline.openScript": "打开 {phase} 处的脚本步骤",
      "chat.toolCall.workflow.timeline.roster.done": "{count} 个已完成",
      "chat.toolCall.workflow.timeline.roster.running": "{count} 个运行中",
      "chat.toolCall.workflow.timeline.roster.failed": "{count} 个已失败",
      "chat.toolCall.workflow.timeline.roster.pending": "{count} 个待开始",
      "chat.toolCall.workflow.timeline.roster.more": "还有 {count} 个",
      "chat.toolCall.workflow.timeline.roster.moreTitle": "还有 {count} 个子代理 · 在运行侧栏里列出全部",
      "chat.toolCall.workflow.timeline.roster.door.list": "还有 {count} 个子代理 · 在这里列出",
      "chat.toolCall.workflow.timeline.roster.door.fold": "还有 {count} 个子代理 · 收起",
      "chat.toolCall.workflow.timeline.roster.unlisted.one": "另有 1 个子代理未列出",
      "chat.toolCall.workflow.timeline.roster.unlisted.many": "另有 {count} 个子代理未列出",
      "chat.toolCall.workflow.timeline.ledge.earlier": "{count} 个更早的阶段已滚出视野",
      "chat.toolCall.workflow.timeline.ledge.later": "{count} 个更晚的阶段已滚出视野",
      "chat.toolCall.workflow.timeline.scrollbar": "时间线滚动位置",
      "chat.toolCall.workflow.card.started": "工作流已启动",
      "chat.toolCall.workflow.card.running": "工作流运行中",
      "chat.toolCall.workflow.card.completed": "工作流已完成",
      "chat.toolCall.workflow.card.errored": "工作流出错",
      "chat.toolCall.workflow.card.stopped": "工作流已停止",
      "chat.toolCall.workflow.card.superseded": "工作流已被替代",
      "chat.toolCall.workflow.card.ended": "工作流已结束",
      "chat.toolCall.workflow.card.steps": "{done}/{total} 步",
      "chat.toolCall.workflow.card.phase": "{count} 个阶段",
      "chat.toolCall.workflow.card.phases": "{count} 个阶段",
      "chat.toolCall.workflow.card.agent": "{count} 个子代理",
      "chat.toolCall.workflow.card.agents": "{count} 个子代理",
      "chat.toolCall.workflow.card.agentWorking": "{count} 个子代理工作中",
      "chat.toolCall.workflow.card.agentsWorking": "{count} 个子代理工作中",
      "chat.toolCall.workflow.card.tokens": "{count} tokens",
      "chat.toolCall.workflow.card.round": "第 {count} 轮",
      "chat.toolCall.workflow.card.rounds": "{count} 轮",
      "chat.toolCall.workflow.card.artifact": "{count} 个产物",
      "chat.toolCall.workflow.card.artifacts": "{count} 个产物",
      "chat.toolCall.workflow.digest.question": "{count} 个待答问题",
      "chat.toolCall.workflow.digest.questions": "{count} 个待答问题",
      "chat.toolCall.workflow.digest.hole": "{count} 处留白待补全",
      "chat.toolCall.workflow.digest.holes": "{count} 处留白待补全",
      "chat.toolCall.workflow.card.hole": "{count} 处留白",
      "chat.toolCall.workflow.card.holes": "{count} 处留白",
      "chat.toolCall.workflow.hole.waiting": "等待补全",
      "chat.toolCall.workflow.hole.head.title": "留白「{name}」· 由主代理补全 · {time}",
      "chat.toolCall.workflow.hole.head.title.untimed": "留白「{name}」· 由主代理补全",
      "chat.toolCall.workflow.hole.open": "打开补全「{name}」",
      "chat.toolCall.workflow.hole.writing": "正在补全留白",
      "chat.toolCall.workflow.hole.revising": "正在修改留白补全",
      "chat.toolCall.workflow.hole.draft": "留白补全草稿",
      "chat.toolCall.workflow.hole.awaitingConfirmation": "留白补全待确认",
      "chat.toolCall.workflow.hole.ran": "留白补全",
      "chat.toolCall.workflow.hole.filled": "留白已补全",
      "chat.toolCall.workflow.hole.phasesAdded": "{count} 个阶段",
      "chat.toolCall.workflow.hole.stands.between": "留白位于「{before}」之后、「{after}」之前；",
      "chat.toolCall.workflow.hole.stands.after": "留白位于「{before}」之后；",
      "chat.toolCall.workflow.hole.stands.before": "留白位于「{after}」之前；",
      "chat.toolCall.workflow.hole.draftPath": "草稿",
      "chat.toolCall.workflow.hole.waited": "等待中 · {time}",
      "chat.toolCall.workflow.run.hole.waitingFor": "等待主代理补全",
      "chat.toolCall.workflow.run.hole.filledAt": "已补全 · {time}",
      "chat.toolCall.workflow.digest.showAgents": "显示子代理",
      "chat.toolCall.workflow.digest.hideAgents": "隐藏子代理",
      "chat.toolCall.workflow.completion.time": "时间",
      "chat.toolCall.workflow.completion.tokens": "tokens",
      "chat.toolCall.workflow.completion.subagents": "子代理",
      "chat.toolCall.workflow.completion.phases": "阶段",
      "chat.toolCall.workflow.completion.unavailable": "暂无数据",
      "chat.toolCall.workflow.completion.moreArtifacts": "还有 {count} 个",
      "chat.toolCall.workflow.run.phase.expand": "展开阶段 {name}",
      "chat.toolCall.workflow.run.phase.collapse": "收起阶段 {name}",
      "chat.toolCall.workflow.save.saving": "正在保存工作流",
      "chat.toolCall.workflow.save.saved": "已保存工作流",
      "chat.toolCall.workflow.save.overwrite": "覆盖",
      "chat.toolCall.workflow.save.scope.label": "作用域",
      "chat.toolCall.workflow.save.scope.project": "项目",
      "chat.toolCall.workflow.save.scope.global": "全局 · 对所有项目可见",
      "chat.toolCall.workflow.save.scope.hidesGlobal": "同名的全局工作流将被这一份遮蔽",
      "chat.toolCall.workflow.save.scope.hiddenByProject": "本项目里已有同名工作流，在这里会遮蔽它",
      "chat.toolCall.workflow.scope.global": "全局",
      "chat.toolCall.workflow.list.listing": "正在列出已保存的工作流",
      "chat.toolCall.workflow.list.listed": "已保存的工作流",
      "chat.toolCall.workflow.list.count": "{count} 个工作流",
      "chat.toolCall.workflow.list.countOne": "{count} 个工作流",
      "chat.toolCall.workflow.list.empty": "这个项目里还没有保存过工作流",
      "chat.toolCall.workflow.list.invalid": "{count} 个文件无法解析",
      "chat.toolCall.workflow.list.invalidOne": "{count} 个文件无法解析",
      "chat.toolCall.workflow.models.listing": "正在列出模型",
      "chat.toolCall.workflow.models.listed": "可用模型",
      "chat.toolCall.workflow.models.count": "{count} 个模型",
      "chat.toolCall.workflow.models.countOne": "{count} 个模型",
      "chat.toolCall.workflow.models.empty": "这台机器上没有配置模型",
      "chat.toolCall.workflow.models.provider": "模型供应商",
      "chat.toolCall.workflow.models.current": "当前",
      "chat.toolCall.workflow.models.levels": "思考强度：{levels}（默认 {default}）",
      "chat.toolCall.workflow.models.levelsNoDefault": "思考强度：{levels}",
      "chat.toolCall.workflow.models.noLevels": "没有思考强度档位",
      "chat.toolCall.workflow.models.truncated": "未显示全部模型",
      "chat.toolCall.workflow.getRun.fetching": "正在获取工作流状态",
      "chat.toolCall.workflow.getRun.runningNodes": "{count} 个节点运行中",
      "chat.toolCall.workflow.getRun.fetched": "工作流状态",
      "chat.toolCall.workflow.getRun.nodesLine": "{observed} 个节点 · {done} 已完成 · {running} 运行中 · {failed} 已失败",
      "chat.toolCall.workflow.getRun.section.actors": "子代理",
      "chat.toolCall.workflow.getRun.section.logTail": "日志",
      "chat.toolCall.workflow.getRun.section.result": "结果",
      "chat.toolCall.workflow.getRun.section.error": "错误",
      "chat.toolCall.workflow.getRun.logEmpty": "还没有日志",
      "chat.toolCall.workflow.getRun.interruptedHint": "本会话无法证实这个实例仍在运行：它可能已被中断。",
      "chat.toolCall.workflow.getRun.age": "{age} 前",
      "chat.toolCall.workflow.getRun.truncated": "卡上省略了部分行。",
      "chat.toolCall.workflow.getRun.questionsUnknown": "本会话看不到这个实例的待答问题；恢复实例会重新提出子代理仍然需要的问题。",
      "chat.toolCall.workflow.getRun.phase.state.done": "已完成",
      "chat.toolCall.workflow.getRun.phase.state.current": "进行中",
      "chat.toolCall.workflow.getRun.phase.state.ahead": "待开始",
      "chat.toolCall.workflow.getRun.phase.state.unfinished": "未完结",
      "chat.toolCall.workflow.getRun.phase.rounds": "{count} 轮",
      "chat.toolCall.workflow.getRun.phase.roundsOne": "{count} 轮",
      "chat.toolCall.workflow.getRun.phase.settled": "{count} 步已结算",
      "chat.toolCall.workflow.getRun.phase.running": "{count} 步运行中",
      "chat.toolCall.workflow.getRun.phase.unfinished": "{count} 步未完结",
      "chat.toolCall.workflow.getRun.phase.soFar": "已进行 {duration}",
      "chat.toolCall.workflow.getRun.subagent.state.idle": "空闲",
      "chat.toolCall.workflow.getRun.subagent.state.executing": "执行中",
      "chat.toolCall.workflow.getRun.subagent.state.waiting": "等待中",
      "chat.toolCall.workflow.getRun.subagent.state.parked": "停驻",
      "chat.toolCall.workflow.getRun.subagent.state.done": "已完成",
      "chat.toolCall.workflow.getRun.subagent.state.failed": "已失败",
      "chat.toolCall.workflow.getRun.subagent.state.unfinished": "未完结",
      "chat.toolCall.workflow.getRun.subagent.phase": "阶段 {name}",
      "chat.toolCall.workflow.getRun.subagent.parkedOn": "等待问题 {qid} 的答复",
      "chat.toolCall.workflow.getRun.subagent.waitingSlot": "等待槽位",
      "chat.toolCall.workflow.getRun.subagent.waitingBackoff": "退避中",
      "chat.toolCall.workflow.getRun.subagent.waitedFor": "已等 {age}",
      "chat.toolCall.workflow.getRun.subagent.retryIn": "{duration} 后重试",
      "chat.toolCall.workflow.getRun.subagent.inFlightAtStop": "停止时仍在执行",
      "chat.toolCall.workflow.getRun.subagent.onStep": "这一步已进行 {age}",
      "chat.toolCall.workflow.getRun.subagent.turn": "第 {count} 轮",
      "chat.toolCall.workflow.getRun.subagent.toolCalls": "{count} 次工具调用",
      "chat.toolCall.workflow.getRun.subagent.toolCallsOne": "{count} 次工具调用",
      "chat.toolCall.workflow.getRun.subagent.lastTool": "最后 {name}",
      "chat.toolCall.workflow.getRun.subagent.steps": "{count} 步",
      "chat.toolCall.workflow.getRun.subagent.stepsOne": "{count} 步",
      "chat.toolCall.workflow.getRun.subagent.stepsFailed": "{count} 步失败",
      "chat.toolCall.workflow.getRun.subagent.task": "任务：{task}",
      "chat.toolCall.workflow.getRun.health.lastProgress": "最近进展 {age} 前",
      "chat.toolCall.workflow.getRun.health.concurrency": "并发 {effective}/{cap}",
      "chat.toolCall.workflow.getRun.health.concurrencySince": "{age} 前起",
      "chat.toolCall.workflow.getRun.health.stalled": "已停滞，{age} 前起",
      "chat.toolCall.workflow.getRun.health.stalledNoClock": "已停滞",
      "chat.toolCall.workflow.getRun.health.notStalled": "未停滞",
      "chat.toolCall.workflow.getRun.health.failures": "连续失败 {count} 次",
      "chat.toolCall.workflow.getRun.health.failuresOne": "连续失败 {count} 次",
      "chat.toolCall.workflow.getRun.health.cachedSteps": "{count} 步命中缓存",
      "chat.toolCall.workflow.getRun.health.cachedStepsOne": "{count} 步命中缓存",
      "chat.toolCall.workflow.getRun.health.leftover": "下面标着运行中的 {count} 步是已退出进程的残留，不是还在进行的工作。",
      "chat.toolCall.workflow.getRun.health.leftoverOne": "下面标着运行中的那一步是已退出进程的残留，不是还在进行的工作。",
      "chat.toolCall.workflow.resumeRun.resuming": "正在恢复工作流实例",
      "chat.toolCall.workflow.resumeRun.label": "工作流实例已恢复",
      "chat.toolCall.workflow.resumeRun.inBackground": "后台运行中",
      "chat.toolCall.workflow.resumeRun.hint": "实例以同一 ID 继续：已完结步骤从 journal 重放、未完结步骤重新派发，完成时会收到携带最终结果的通知。",
      "chat.toolCall.workflow.listRuns.listing": "正在列出工作流实例",
      "chat.toolCall.workflow.listRuns.listed": "工作流实例",
      "chat.toolCall.workflow.listRuns.count": "{count} 个实例",
      "chat.toolCall.workflow.listRuns.countOne": "{count} 个实例",
      "chat.toolCall.workflow.listRuns.empty": "还没有工作流实例",
      "chat.toolCall.workflow.listRuns.truncated": "只显示最近的实例",
      "chat.toolCall.workflow.listRuns.ownSession": "本会话",
      "chat.toolCall.workflow.listRuns.interrupted": "可能已中断",
      "chat.toolCall.workflow.snippet.validating": "正在运行工作流片段",
      "chat.toolCall.workflow.snippet.ran": "工作流片段",
      "chat.toolCall.workflow.snippet.passed": "通过",
      "chat.toolCall.workflow.snippet.section.code": "代码",
      "chat.toolCall.workflow.snippet.section.logs": "日志",
      "chat.toolCall.workflow.snippet.section.response": "返回值",
      "chat.toolCall.workflow.snippet.logsEmpty": "没有日志",
      "chat.toolCall.workflow.escalate.asking": "正在询问主代理",
      "chat.toolCall.workflow.escalate.asked": "已询问主代理",
      "chat.toolCall.workflow.escalate.question": "问题",
      "chat.toolCall.workflow.escalate.context": "背景",
      "chat.toolCall.workflow.escalate.answer": "答复",
      "chat.toolCall.workflow.escalate.fallbackName": "问题",
      "chat.toolCall.workflow.resolveQuestion.answering": "正在回答问题",
      "chat.toolCall.workflow.resolveQuestion.answered": "已回答问题",
      "chat.toolCall.workflow.resolveQuestion.questionId": "问题 ID",
      "chat.toolCall.workflow.resolveQuestion.answer": "答复",
      "chat.toolCall.workflow.resolveQuestion.outcome": "结果",
      "chat.toolCall.workflow.resolveQuestion.fallbackName": "回答",
      "chat.toolCall.workflow.openRunDetails": "查看实例详情",
      "chat.toolCall.workflow.run.status.pending": "待启动",
      "chat.toolCall.workflow.run.status.running": "运行中",
      "chat.toolCall.workflow.run.status.completed": "已完成",
      "chat.toolCall.workflow.run.status.errored": "出错",
      "chat.toolCall.workflow.run.status.stopped": "已停止",
      "chat.toolCall.workflow.run.stopReason.user": "你停止的",
      "chat.toolCall.workflow.run.stopReason.model": "代理停止的",
      "chat.toolCall.workflow.run.stopReason.provider": "模型侧错误",
      "chat.toolCall.workflow.run.stopReason.interrupted": "进程已退出",
      "chat.toolCall.workflow.run.stopReason.superseded": "已被替代",
      "chat.toolCall.workflow.run.resumable": "可恢复",
      "chat.toolCall.workflow.run.amends": "调整自 run",
      "chat.toolCall.workflow.run.supersededBy": "已被替代，后继 run",
      "chat.toolCall.workflow.run.outcome.ok": "成功",
      "chat.toolCall.workflow.run.outcome.failed": "失败",
      "chat.toolCall.workflow.run.outcome.cancelled": "取消",
      "chat.toolCall.workflow.run.usage.label": "用量",
      "chat.toolCall.workflow.run.usage.tokens": "{tokens} tokens",
      "chat.toolCall.workflow.run.usage.value": "{tokens} tokens · {steps} 步",
      "chat.toolCall.workflow.run.truncated": "仅展示 {shown}/{total} 步的详情",
      "chat.toolCall.workflow.run.cancel": "停止运行",
      "chat.toolCall.workflow.run.cancelling": "正在停止…",
      "chat.toolCall.workflow.run.cancelDisabled": "只有正在运行的工作流可以停止。",
      "chat.toolCall.workflow.run.stopHint": "停止后可以随时恢复，已完成的步骤会保留。",
      "chat.toolCall.workflow.run.rejection.cancel.not_found": "这个运行并不在当前 agent 里执行，没有任何东西被停止。",
      "chat.toolCall.workflow.run.rejection.cancel.not_running": "这个运行已经结束，没有任何东西被停止。",
      "chat.toolCall.workflow.run.rejection.cancel.cancel_not_supported": "这个运行无法从这里停止。",
      "chat.toolCall.workflow.run.rejection.cancel.unsupported": "当前 agent 不支持停止工作流运行。",
      "chat.toolCall.workflow.run.rejection.cancel.generic": "未能停止运行（{code}）。",
      "chat.toolCall.workflow.run.rejection.resume.compile_failed": "保存的脚本在当前版本的工作流 facade 下已无法编译。请让 agent 调整这个工作流，而不是恢复运行。",
      "chat.toolCall.workflow.run.rejection.resume.not_found": "本会话的日志里没有这个运行。",
      "chat.toolCall.workflow.run.rejection.resume.not_resumable": "只有已停止的运行可以恢复。",
      "chat.toolCall.workflow.run.rejection.resume.superseded": "这个运行已被调整后的运行替代，请打开后继。",
      "chat.toolCall.workflow.run.rejection.resume.already_running": "这个运行已经在执行中。",
      "chat.toolCall.workflow.run.rejection.resume.script_missing": "这个运行没有保存可重跑的脚本。",
      "chat.toolCall.workflow.run.rejection.resume.script_mismatch": "保存的脚本与记录的哈希不再一致。",
      "chat.toolCall.workflow.run.rejection.resume.unsupported": "当前 agent 不支持恢复工作流运行。",
      "chat.toolCall.workflow.run.rejection.resume.generic": "未能恢复运行（{code}）。",
      "chat.toolCall.workflow.run.resume": "恢复运行",
      "chat.toolCall.workflow.run.resumeHint": "从停下的地方继续：已完成的步骤直接复用，被打断的步骤重新执行。",
      "chat.toolCall.workflow.saveRun.action": "保存",
      "chat.toolCall.workflow.saveRun.runAgain": "再次运行",
      "chat.toolCall.workflow.saveRun.starting": "启动中…",
      "chat.toolCall.workflow.saveRun.chip": "已保存",
      "chat.toolCall.workflow.saveRun.chip.hint": "在工作流中枢查看",
      "chat.toolCall.workflow.saveRun.announce.project": "已保存到项目",
      "chat.toolCall.workflow.saveRun.announce.global": "已保存为全局工作流",
      "chat.toolCall.workflow.saveRun.title": "保存工作流",
      "chat.toolCall.workflow.saveRun.lead": "让 ZCode 帮我提炼保存",
      "chat.toolCall.workflow.saveRun.lead.hint": "ZCode 会帮你提炼出可复用的工作流，再交你确认。",
      "chat.toolCall.workflow.saveRun.lead.sending": "已交给 ZCode…",
      "chat.toolCall.workflow.saveRun.lead.unsupported": "当前 agent 不支持直接保存。",
      "chat.toolCall.workflow.saveRun.or": "或按原样直接保存",
      "chat.toolCall.workflow.saveRun.name": "名称",
      "chat.toolCall.workflow.saveRun.name.placeholder": "pr-layered-review",
      "chat.toolCall.workflow.saveRun.name.helper": "字母、数字、- _ .，最多 64 个字符",
      "chat.toolCall.workflow.saveRun.name.invalid": "名字只能用字母、数字和 - _ .",
      "chat.toolCall.workflow.saveRun.scope.remoteOnly": "远程项目只能保存到项目里。",
      "chat.toolCall.workflow.saveRun.description": "说明",
      "chat.toolCall.workflow.saveRun.description.helper": "「何时使用」和参数可以之后在工作流中枢里补。",
      "chat.toolCall.workflow.saveRun.consequence": "将写入 {path}；之后可在「自动化 › 工作流」按名字再次运行。",
      "chat.toolCall.workflow.saveRun.overwrite": "本项目已有同名工作流，保存会覆盖它；已有的运行记录保留。",
      "chat.toolCall.workflow.saveRun.shadowing": "{text}。",
      "chat.toolCall.workflow.saveRun.submit": "直接保存",
      "chat.toolCall.workflow.saveRun.submit.overwrite": "覆盖并直接保存",
      "chat.toolCall.workflow.saveRun.submit.saving": "保存中…",
      "chat.toolCall.workflow.saveRun.error.invalid_name": "名字只能用字母、数字和 - _ .。",
      "chat.toolCall.workflow.saveRun.error.run_not_found": "找不到这次运行的记录，无法直接保存。",
      "chat.toolCall.workflow.saveRun.error.script_missing": "这次运行没有留下脚本原文，请改用上面那条路。",
      "chat.toolCall.workflow.saveRun.error.target_exists": "已有同名工作流，确认覆盖后再保存。",
      "chat.toolCall.workflow.saveRun.error.compile_failed": "脚本没有通过类型检查，没有写入任何文件。",
      "chat.toolCall.workflow.saveRun.error.write_error": "写入失败，没有保存。",
      "chat.toolCall.workflow.saveRun.error.generic": "保存失败。",
      "chat.toolCall.workflow.run.configure": "配置",
      "chat.toolCall.workflow.run.settings.title": "配置工作流",
      "chat.toolCall.workflow.run.settings.model": "子代理模型",
      "chat.toolCall.workflow.run.settings.model.session": "会话模型",
      "chat.toolCall.workflow.run.settings.model.sessionFallback": "会话模型",
      "chat.toolCall.workflow.run.settings.model.unavailable": "不可用",
      "chat.toolCall.workflow.run.settings.model.noCatalog": "当前 agent 没有可选的模型目录，子代理沿用会话模型。",
      "chat.toolCall.workflow.run.settings.limit": "最大并发数",
      "chat.toolCall.workflow.run.settings.limit.default": "默认 {n}",
      "chat.toolCall.workflow.run.settings.limit.atDefault": "= 默认",
      "chat.toolCall.workflow.run.settings.limit.decrease": "降低最大并发数",
      "chat.toolCall.workflow.run.settings.limit.increase": "提高最大并发数",
      "chat.toolCall.workflow.run.settings.consequence.running": "将停止当前运行，以新设置另起一次运行，已完成的步骤会保留。",
      "chat.toolCall.workflow.run.settings.consequence.pending": "将以新设置另起一次运行，当前运行尚未开始任何步骤。",
      "chat.toolCall.workflow.run.settings.consequence.stopped": "将以新设置另起一次运行接着跑，已完成的步骤会保留。",
      "chat.toolCall.workflow.run.settings.consequence.errored": "将以新设置另起一次运行重试，已完成的步骤会保留。",
      "chat.toolCall.workflow.run.settings.consequence.concurrencyLive": "立即应用到当前运行，不会新起一次运行。",
      "chat.toolCall.workflow.run.settings.apply": "应用",
      "chat.toolCall.workflow.run.settings.applying": "应用中…",
      "chat.toolCall.workflow.run.settings.rejection.not_found": "这个运行不在本对话的记录里。",
      "chat.toolCall.workflow.run.settings.rejection.not_configurable": "这个运行已不能再调整设置。",
      "chat.toolCall.workflow.run.settings.rejection.unchanged": "这就是这个运行当前的设置。",
      "chat.toolCall.workflow.run.settings.rejection.script_missing": "这个运行没有保存可重跑的脚本，无法在这里调整设置。",
      "chat.toolCall.workflow.run.settings.rejection.model_unavailable": "这个模型现在在当前 agent 上不可用。",
      "chat.toolCall.workflow.run.settings.rejection.compile_failed": "保存的脚本已无法在当前版本的工作流接口上编译。请让代理调整这个工作流。",
      "chat.toolCall.workflow.run.settings.rejection.missing_boundaries": "这个运行的记录太旧，无法把已完成的工作带过去。",
      "chat.toolCall.workflow.run.settings.rejection.start_failed": "新运行没能启动（{message}）。",
      "chat.toolCall.workflow.run.settings.rejection.unsupported": "当前 agent 不支持从这里调整工作流设置。",
      "chat.toolCall.workflow.run.settings.rejection.generic": "设置没能调整（{code}）。",
      "chat.toolCall.workflow.settingsChange.kind": "已调整设置",
      "chat.toolCall.workflow.settingsChange.model": "子代理改用 {model}",
      "chat.toolCall.workflow.settingsChange.modelSession": "子代理改回会话模型",
      "chat.toolCall.workflow.settingsChange.limit": "最多 {n} 个同时运行",
      "chat.toolCall.workflow.settingsChange.limitDefault": "上限恢复为默认",
      "chat.toolCall.workflow.run.result.title": "结果",
      "chat.toolCall.workflow.run.result.completedHint": "本实例已完成，结果以后台结果消息的形式投递到会话里。",
      "chat.toolCall.workflow.run.result.erroredTitle": "实例出错",
      "chat.toolCall.workflow.run.result.stoppedTitle": "实例已停止",
      "chat.toolCall.workflow.run.result.noError": "没有记录到错误详情。",
      "chat.toolCall.workflow.run.artifacts.title": "产物",
      "chat.toolCall.workflow.run.artifacts.expand": "展开产物",
      "chat.toolCall.workflow.run.artifacts.collapse": "收起产物",
      "chat.toolCall.workflow.run.artifacts.kind.file": "文件",
      "chat.toolCall.workflow.run.artifacts.kind.markdown": "文档",
      "chat.toolCall.workflow.run.artifacts.kind.chart": "图表",
      "chat.toolCall.workflow.run.artifacts.kind.table": "表格",
      "chat.toolCall.workflow.run.artifacts.kind.metrics": "指标",
      "chat.toolCall.workflow.run.artifacts.kind.board": "看板",
      "chat.toolCall.workflow.run.artifacts.version": "第 {version} 版",
      "chat.toolCall.workflow.run.artifacts.versionTail": "v{version}",
      "chat.toolCall.workflow.run.artifacts.versionOf": "第 {version} 版 / 共 {total} 版",
      "chat.toolCall.workflow.run.artifacts.previousVersion": "上一版",
      "chat.toolCall.workflow.run.artifacts.nextVersion": "下一版",
      "chat.toolCall.workflow.run.artifacts.open": "打开产物",
      "chat.toolCall.workflow.run.artifacts.reveal": "在工作区显示",
      "chat.toolCall.workflow.run.artifacts.copy": "复制",
      "chat.toolCall.workflow.run.artifacts.copied": "已复制",
      "chat.toolCall.workflow.run.artifacts.openAsFile": "作为文件打开",
      "chat.toolCall.workflow.run.artifacts.openAsFileFailed": "无法作为文件打开此产物",
      "chat.toolCall.workflow.run.artifacts.openInBrowser": "在浏览器中打开",
      "chat.toolCall.workflow.run.artifacts.openInBrowserNote": "打开的是工作区里的那一份，不是这一版钉住的字节。",
      "chat.toolCall.workflow.run.artifacts.localOnly": "仅本地工作区可预览。",
      "chat.toolCall.workflow.run.artifacts.loading": "正在读取产物…",
      "chat.toolCall.workflow.run.artifacts.missing": "这个产物已经不在了。",
      "chat.toolCall.workflow.run.artifacts.loadError": "这个产物读取失败。",
      "chat.toolCall.workflow.run.artifacts.unsupported": "这个文件类型没有内置预览，它仍然留在工作区里。",
      "chat.toolCall.workflow.run.artifacts.presetInvalid": "这个看板的定义无法渲染。",
      "chat.toolCall.workflow.run.artifacts.unavailable": "当前会话读不到产物详情。",
      "chat.toolCall.workflow.run.artifacts.preset.otherColumn": "其他",
      "chat.toolCall.workflow.run.artifacts.preset.empty": "暂无数据",
      "chat.toolCall.workflow.run.artifacts.preset.items": "{count} 条",
      "chat.toolCall.workflow.run.questions.title": "待答问题",
      "chat.toolCall.workflow.run.graph.unavailable": "当前会话的可见历史里没有这张工作流图。",
      "chat.toolCall.workflow.run.untracked.title": "已不在实时跟踪范围内",
      "chat.toolCall.workflow.run.untracked.body": "这个实例不在保留实时状态的最近若干实例之内，但它的运行记录仍然完整。",
      "chat.toolCall.workflow.script.title": "脚本",
      "chat.toolCall.workflow.script.notStarted.title": "脚本还没执行任何步骤",
      "chat.toolCall.workflow.script.notStarted.body": "脚本一碰到项目，读取、搜索与命令就会出现在这里。",
      "chat.toolCall.workflow.script.summary.phases": "{count} 个阶段",
      "chat.toolCall.workflow.script.summary.phases.one": "1 个阶段",
      "chat.toolCall.workflow.script.summary.steps": "{count} 步",
      "chat.toolCall.workflow.script.summary.steps.one": "1 步",
      "chat.toolCall.workflow.script.verb.read": "读取",
      "chat.toolCall.workflow.script.verb.searched": "搜索",
      "chat.toolCall.workflow.script.search.in": "于",
      "chat.toolCall.workflow.script.startedAgo": "{ago} 前开始",
      "chat.toolCall.workflow.script.now": "现在",
      "chat.toolCall.workflow.script.result.more": "… 还有 {count} 条",
      "chat.toolCall.workflow.script.unavailable": "这个会话读不到脚本步骤，请更新 CLI。",
      "chat.toolCall.workflow.script.loadFailed": "脚本步骤读取失败：{error}",
      "chat.toolCall.workflow.script.listTruncated": "只显示前 {count} 步。",
      "chat.toolCall.workflow.script.kind.step": "步骤",
      "chat.toolCall.workflow.script.status.exit": "退出码 {code}",
      "chat.toolCall.workflow.script.status.timedOut": "超时",
      "chat.toolCall.workflow.script.status.replayed": "重放",
      "chat.toolCall.workflow.script.status.replayedHint": "从上一次 run 的 journal 重放，命令没有再跑一遍。",
      "chat.toolCall.workflow.script.result.files": "{count} 个文件",
      "chat.toolCall.workflow.script.result.matches": "{count} 处命中",
      "chat.toolCall.workflow.script.result.lines": "{count} 行",
      "chat.toolCall.workflow.script.result.empty": "没有匹配。",
      "chat.toolCall.workflow.script.result.loading": "读取中…",
      "chat.toolCall.workflow.script.result.loadFailed": "结果读取失败：{error}",
      "chat.toolCall.workflow.script.result.truncated": "只显示前 {shown}（共 {total}）；完整结果仍在 journal 里。",
      "chat.toolCall.workflow.script.result.stderr": "stderr",
      "chat.toolCall.workflow.script.args.truncated": "实参在落库前被缩短过。",
      "chat.toolCall.workflow.run.actor.notStarted.title": "尚未启动",
      "chat.toolCall.workflow.run.actor.notStarted.body": "这个子代理还没有被问过任何问题。它的首个步骤一派发，会话记录就会出现在这里。",
      "chat.toolCall.workflow.run.event.runStarted": "实例启动",
      "chat.toolCall.workflow.run.event.actorCreated": "创建子代理",
      "chat.toolCall.workflow.run.event.nodeQueued": "入队",
      "chat.toolCall.workflow.run.event.nodeDispatched": "已派发",
      "chat.toolCall.workflow.run.event.nodeRepairing": "修复中（第 {attempt} 次）",
      "chat.toolCall.workflow.run.event.nodeNudged": "已催促",
      "chat.toolCall.workflow.run.event.nodeSettled": "结算 · {outcome}",
      "chat.toolCall.workflow.run.event.nodeSettledCached": "结算 · {outcome}（命中缓存）",
      "chat.toolCall.workflow.run.event.usageUpdated": "用量更新",
      "chat.toolCall.workflow.run.event.log": "日志",
      "chat.toolCall.workflow.run.event.importCacheClosed": "工作区写入，前驱缓存已关闭",
      "chat.toolCall.workflow.run.event.report": "报告",
      "chat.toolCall.workflow.run.event.phaseEntered": "进入阶段",
      "chat.toolCall.workflow.run.event.escalationRaised": "询问主代理",
      "chat.toolCall.workflow.run.event.escalationResolved": "已回答",
      "chat.toolCall.workflow.run.event.runSettled": "实例结算 · {status}",
      "chat.toolCall.workflow.run.event.unknown": "{type}",
      "chat.toolCall.workflow.run.event.nodeWaitingSlot": "等待槽位",
      "chat.toolCall.workflow.run.event.nodeWaitingBackoff": "等待 provider（{reason}）· {seconds}s 后重试",
      "chat.toolCall.workflow.run.event.nodeExecuting": "请求已发出",
      "chat.toolCall.workflow.run.event.concurrencyChanged": "并发 {previous} → {next}",
      "chat.toolCall.workflow.run.event.runCapsChanged": "并发上限 {previous} → {next}",
      "chat.toolCall.workflow.run.throttle.reason.rateLimited": "限流",
      "chat.toolCall.workflow.run.throttle.reason.overloaded": "过载",
      "chat.toolCall.workflow.run.throttle.reason.offpeak": "闲时排队",
      "chat.toolCall.workflow.run.throttle.reason.transient": "瞬态错误",
      "chat.toolCall.workflow.run.concurrency.label": "最大并发数 {cap}",
      "chat.toolCall.workflow.run.concurrency.cooldown": "冷却至 {time}",
      "chat.toolCall.workflow.run.subagentModel.label": "子代理 {model}",
      "chat.toolCall.workflow.subagentModel.withLevel": "{model} · 思考 {level}",
      "chat.toolCall.workflow.subagentModel.tooltip": "子代理运行在 {model}。主代理仍使用会话模型。"
    };
    Ctx = (0, import_react.createContext)(createZcodeIntl());
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/roster-model.ts
function pillStatusOf(pill) {
  return pill.status ?? "pending";
}
function pillInstanceKey(pill) {
  return pill.instance === void 0 ? void 0 : `${pill.instance.siteId}@${pill.instance.ordinal}`;
}
function rosterCounts(pills) {
  const counts = { done: 0, failed: 0, pending: 0, running: 0 };
  for (const pill of pills) counts[pillStatusOf(pill)] += 1;
  return counts;
}
function addUnlisted(counts, unlisted) {
  counts.done += unlisted.settled - unlisted.failed;
  counts.failed += unlisted.failed;
  counts.pending += Math.max(0, unlisted.actors - unlisted.settled);
  return counts;
}
function byAttention(pills) {
  return pills.map((pill, index) => ({ index, pill })).sort(
    (left, right) => ATTENTION_RANK[pillStatusOf(left.pill)] - ATTENTION_RANK[pillStatusOf(right.pill)] || left.index - right.index
  ).map((entry) => entry.pill);
}
function stationRoster(pills, options) {
  const unlisted = options.unlisted ?? NO_UNLISTED;
  const total = pills.length + unlisted.actors;
  if (total <= ROSTER_THRESHOLD) return void 0;
  const counts = addUnlisted(rosterCounts(pills), unlisted);
  const pinned = [];
  const pin = (pill) => {
    if (pinned.length < options.pins && !pinned.includes(pill)) pinned.push(pill);
  };
  for (const pill of pills) if (pill.asking === true) pin(pill);
  for (const pill of pills) if (pillStatusOf(pill) === "running") pin(pill);
  for (const pill of pills) if (pillStatusOf(pill) === "failed") pin(pill);
  for (const pill of pills) pin(pill);
  const rest = pills.filter((pill) => !pinned.includes(pill));
  return { counts, pinned, rest, total, unlisted };
}
function stationRosterOf(station, pins) {
  return stationRoster(station.pills, {
    pins,
    // 站那一格里的 `nodesSettled` 说的是节点，名册数的是人：它只进 fraction，不进这里。
    ...station.unlisted === void 0 ? {} : {
      unlisted: {
        actors: station.unlisted.actors,
        failed: station.unlisted.failed,
        settled: station.unlisted.settled
      }
    }
  });
}
function rosterRestCounts(roster) {
  return addUnlisted(rosterCounts(roster.rest), roster.unlisted);
}
function rosterMore(roster, deck = ROSTER_DECK) {
  const pinnedFailed = roster.pinned.filter((pill) => pillStatusOf(pill) === "failed").length;
  return {
    count: roster.rest.length + roster.unlisted.actors,
    deck: byAttention(roster.rest).slice(0, deck),
    // `counts.failed` 已经含表外失败的，减掉钉住的即「这一行后面还藏着几个」。
    failed: roster.counts.failed - pinnedFailed
  };
}
function rosterRoll(roster) {
  return ATTENTION_ORDER.map((status) => ({
    pills: roster.rest.filter((pill) => pillStatusOf(pill) === status),
    status
  })).filter((group) => group.pills.length > 0);
}
var ROSTER_THRESHOLD, ROSTER_PINS_CARD, ROSTER_PINS_PANE, ROSTER_DECK, NO_UNLISTED, ATTENTION_ORDER, ATTENTION_RANK;
var init_roster_model = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/roster-model.ts"() {
    ROSTER_THRESHOLD = 6;
    ROSTER_PINS_CARD = 5;
    ROSTER_PINS_PANE = 5;
    ROSTER_DECK = 3;
    NO_UNLISTED = { actors: 0, failed: 0, settled: 0 };
    ATTENTION_ORDER = ["failed", "running", "pending", "done"];
    ATTENTION_RANK = {
      failed: 0,
      running: 1,
      pending: 2,
      done: 3
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-typewriter.ts
function prefersReducedMotion() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function commonPrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}
function reconcile(state, names, previous) {
  const visible = Math.min(state.visible, names.length);
  let changed = visible !== state.visible;
  const shown = state.shown.slice(0, visible).map((count, i) => {
    const next = Math.min(count, commonPrefix(previous[i] ?? "", names[i]));
    if (next !== count) changed = true;
    return next;
  });
  return changed ? { shown, visible } : state;
}
function shownOf(state, names, reduced) {
  return reduced ? state.shown.map((_, i) => names[i]?.length ?? 0) : state.shown;
}
function useTypewriter(names) {
  const [state, setState] = (0, import_react2.useState)({ shown: [], visible: 0 });
  const key = names?.join("\0");
  const namesRef = (0, import_react2.useRef)([]);
  const lastRef = (0, import_react2.useRef)([]);
  if (names !== void 0) namesRef.current = names;
  (0, import_react2.useEffect)(() => {
    if (key === void 0) return void 0;
    const current = namesRef.current;
    const previous = lastRef.current;
    lastRef.current = current;
    const pen = reconcile(state, current, previous);
    if (pen !== state) {
      setState(pen);
      return void 0;
    }
    const reduced = prefersReducedMotion();
    const at2 = pen.visible - 1;
    const target = at2 >= 0 ? current[at2] : void 0;
    const written = target === void 0 ? 0 : shownOf(pen, current, reduced)[at2] ?? 0;
    if (target !== void 0 && written < target.length) {
      const timer2 = setTimeout(() => {
        const shown2 = pen.shown.slice();
        shown2[at2] = written + 1;
        setState({ shown: shown2, visible: pen.visible });
      }, PEN_MS);
      return () => clearTimeout(timer2);
    }
    if (current.length <= pen.visible) return void 0;
    const reveal = () => setState({ shown: [...pen.shown, 0], visible: pen.visible + 1 });
    if (target === void 0) {
      reveal();
      return void 0;
    }
    const timer = setTimeout(reveal, PEN_GAP_MS);
    return () => clearTimeout(timer);
  }, [key, state]);
  if (names === void 0) return SILENT;
  const shown = shownOf(state, names, prefersReducedMotion());
  const at = state.visible - 1;
  const idle = at >= 0 && state.visible === names.length && (shown[at] ?? 0) >= names[at].length;
  return { idle, shown, visible: state.visible };
}
var import_react2, PEN_MS, PEN_GAP_MS, SILENT;
var init_use_typewriter = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-typewriter.ts"() {
    import_react2 = require("react");
    PEN_MS = 24;
    PEN_GAP_MS = 120;
    SILENT = { idle: false, shown: [], visible: 0 };
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/shared/src/utils.js
var toKebabCase, toCamelCase, toPascalCase, mergeClasses, hasA11yProp;
var init_utils2 = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/shared/src/utils.js"() {
    toKebabCase = (string) => string.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    toCamelCase = (string) => string.replace(
      /^([A-Z])|[\s-_]+(\w)/g,
      (match, p1, p2) => p2 ? p2.toUpperCase() : p1.toLowerCase()
    );
    toPascalCase = (string) => {
      const camelCase = toCamelCase(string);
      return camelCase.charAt(0).toUpperCase() + camelCase.slice(1);
    };
    mergeClasses = (...classes) => classes.filter((className, index, array) => {
      return Boolean(className) && className.trim() !== "" && array.indexOf(className) === index;
    }).join(" ").trim();
    hasA11yProp = (props) => {
      for (const prop in props) {
        if (prop.startsWith("aria-") || prop === "role" || prop === "title") {
          return true;
        }
      }
    };
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/defaultAttributes.js
var defaultAttributes;
var init_defaultAttributes = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/defaultAttributes.js"() {
    defaultAttributes = {
      xmlns: "http://www.w3.org/2000/svg",
      width: 24,
      height: 24,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round"
    };
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/Icon.js
var import_react3, Icon;
var init_Icon = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/Icon.js"() {
    import_react3 = require("react");
    init_defaultAttributes();
    init_utils2();
    Icon = (0, import_react3.forwardRef)(
      ({
        color = "currentColor",
        size = 24,
        strokeWidth = 2,
        absoluteStrokeWidth,
        className = "",
        children,
        iconNode,
        ...rest
      }, ref) => (0, import_react3.createElement)(
        "svg",
        {
          ref,
          ...defaultAttributes,
          width: size,
          height: size,
          stroke: color,
          strokeWidth: absoluteStrokeWidth ? Number(strokeWidth) * 24 / Number(size) : strokeWidth,
          className: mergeClasses("lucide", className),
          ...!children && !hasA11yProp(rest) && { "aria-hidden": "true" },
          ...rest
        },
        [
          ...iconNode.map(([tag, attrs]) => (0, import_react3.createElement)(tag, attrs)),
          ...Array.isArray(children) ? children : [children]
        ]
      )
    );
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/createLucideIcon.js
var import_react4, createLucideIcon;
var init_createLucideIcon = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/createLucideIcon.js"() {
    import_react4 = require("react");
    init_utils2();
    init_Icon();
    createLucideIcon = (iconName, iconNode) => {
      const Component = (0, import_react4.forwardRef)(
        ({ className, ...props }, ref) => (0, import_react4.createElement)(Icon, {
          ref,
          iconNode,
          className: mergeClasses(
            `lucide-${toKebabCase(toPascalCase(iconName))}`,
            `lucide-${iconName}`,
            className
          ),
          ...props
        })
      );
      Component.displayName = toPascalCase(iconName);
      return Component;
    };
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/arrow-up-right.js
var __iconNode, ArrowUpRight;
var init_arrow_up_right = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/arrow-up-right.js"() {
    init_createLucideIcon();
    __iconNode = [
      ["path", { d: "M7 7h10v10", key: "1tivn9" }],
      ["path", { d: "M7 17 17 7", key: "1vkiza" }]
    ];
    ArrowUpRight = createLucideIcon("arrow-up-right", __iconNode);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/chevron-down.js
var __iconNode2, ChevronDown;
var init_chevron_down = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/chevron-down.js"() {
    init_createLucideIcon();
    __iconNode2 = [["path", { d: "m6 9 6 6 6-6", key: "qrunsl" }]];
    ChevronDown = createLucideIcon("chevron-down", __iconNode2);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/chevron-right.js
var __iconNode3, ChevronRight;
var init_chevron_right = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/chevron-right.js"() {
    init_createLucideIcon();
    __iconNode3 = [["path", { d: "m9 18 6-6-6-6", key: "mthhwq" }]];
    ChevronRight = createLucideIcon("chevron-right", __iconNode3);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-check.js
var __iconNode4, CircleCheck;
var init_circle_check = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-check.js"() {
    init_createLucideIcon();
    __iconNode4 = [
      ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
      ["path", { d: "m9 12 2 2 4-4", key: "dzmm74" }]
    ];
    CircleCheck = createLucideIcon("circle-check", __iconNode4);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-question-mark.js
var __iconNode5, CircleQuestionMark;
var init_circle_question_mark = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-question-mark.js"() {
    init_createLucideIcon();
    __iconNode5 = [
      ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
      ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", key: "1u773s" }],
      ["path", { d: "M12 17h.01", key: "p32p05" }]
    ];
    CircleQuestionMark = createLucideIcon("circle-question-mark", __iconNode5);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-x.js
var __iconNode6, CircleX;
var init_circle_x = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/circle-x.js"() {
    init_createLucideIcon();
    __iconNode6 = [
      ["circle", { cx: "12", cy: "12", r: "10", key: "1mglay" }],
      ["path", { d: "m15 9-6 6", key: "1uzhvr" }],
      ["path", { d: "m9 9 6 6", key: "z0biqf" }]
    ];
    CircleX = createLucideIcon("circle-x", __iconNode6);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/loader-circle.js
var __iconNode7, LoaderCircle;
var init_loader_circle = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/loader-circle.js"() {
    init_createLucideIcon();
    __iconNode7 = [["path", { d: "M21 12a9 9 0 1 1-6.219-8.56", key: "13zald" }]];
    LoaderCircle = createLucideIcon("loader-circle", __iconNode7);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/message-circle-question-mark.js
var __iconNode8, MessageCircleQuestionMark;
var init_message_circle_question_mark = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/message-circle-question-mark.js"() {
    init_createLucideIcon();
    __iconNode8 = [
      [
        "path",
        {
          d: "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
          key: "1sd12s"
        }
      ],
      ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", key: "1u773s" }],
      ["path", { d: "M12 17h.01", key: "p32p05" }]
    ];
    MessageCircleQuestionMark = createLucideIcon("message-circle-question-mark", __iconNode8);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/pen.js
var __iconNode9, Pen;
var init_pen = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/pen.js"() {
    init_createLucideIcon();
    __iconNode9 = [
      [
        "path",
        {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
          key: "1a8usu"
        }
      ]
    ];
    Pen = createLucideIcon("pen", __iconNode9);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/repeat-2.js
var __iconNode10, Repeat2;
var init_repeat_2 = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/repeat-2.js"() {
    init_createLucideIcon();
    __iconNode10 = [
      ["path", { d: "m2 9 3-3 3 3", key: "1ltn5i" }],
      ["path", { d: "M13 18H7a2 2 0 0 1-2-2V6", key: "1r6tfw" }],
      ["path", { d: "m22 15-3 3-3-3", key: "4rnwn2" }],
      ["path", { d: "M11 6h6a2 2 0 0 1 2 2v10", key: "2f72bc" }]
    ];
    Repeat2 = createLucideIcon("repeat-2", __iconNode10);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/icons/terminal.js
var __iconNode11, Terminal;
var init_terminal = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/icons/terminal.js"() {
    init_createLucideIcon();
    __iconNode11 = [
      ["path", { d: "M12 19h8", key: "baeox8" }],
      ["path", { d: "m4 17 6-6-6-6", key: "1yngyt" }]
    ];
    Terminal = createLucideIcon("terminal", __iconNode11);
  }
});

// ../../components/local-console/node_modules/lucide-react/dist/esm/lucide-react.js
var init_lucide_react = __esm({
  "../../components/local-console/node_modules/lucide-react/dist/esm/lucide-react.js"() {
    init_circle_check();
    init_circle_question_mark();
    init_circle_x();
    init_loader_circle();
    init_message_circle_question_mark();
    init_pen();
    init_arrow_up_right();
    init_chevron_down();
    init_chevron_right();
    init_repeat_2();
    init_terminal();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/workflow-face-motion.ts
function faceState(status) {
  return status === "running" ? "scanning" : status === "done" ? "content" : status === "failed" ? "sad" : "waiting";
}
function startFaceMotion(face, state) {
  const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let timer;
  let visible = true;
  let rounds = 0;
  let lookingLeft = false;
  let previous;
  const random = (min, max) => min + Math.random() * (max - min);
  const later = (delay, action) => {
    timer = setTimeout(action, delay);
  };
  const motion = (value) => {
    face.dataset.motion = value;
  };
  const base = () => {
    face.dataset.expression = BASE_EXPRESSION[state];
    motion("idle");
    face.style.setProperty("--wf-face-x", "0px");
    face.style.setProperty("--wf-face-y", state === "sad" ? "0.3px" : "0px");
  };
  const pause = () => {
    motion("idle");
    later(
      state === "waiting" ? random(1500, 3e3) : state === "scanning" ? random(1e3, 2e3) : state === "sad" ? random(1800, 4e3) : random(6e3, 1e4),
      cycle
    );
  };
  const morph = (expression, next) => {
    motion("morph");
    later(80, () => {
      face.dataset.expression = expression;
      later(100, () => {
        motion("idle");
        next();
      });
    });
  };
  const maybeExpression = () => {
    if (state === "idle") {
      pause();
      return;
    }
    rounds++;
    const probability = state === "scanning" ? 0.45 : 0.25;
    if (rounds < 2 || Math.random() >= probability) {
      pause();
      return;
    }
    const choices = SPECIAL[state].filter((e) => e !== previous);
    const pool = choices.length ? choices : SPECIAL[state];
    const expression = pool[Math.floor(Math.random() * pool.length)];
    previous = expression;
    rounds = 0;
    const hold = expression === "confused" ? random(2200, 3800) : random(800, 1800);
    morph(expression, () => later(hold, () => morph(BASE_EXPRESSION[state], pause)));
  };
  const glance = () => {
    motion("glance");
    lookingLeft = !lookingLeft;
    face.style.setProperty("--wf-face-x", lookingLeft ? "-4px" : "0px");
    later(360, maybeExpression);
  };
  function cycle() {
    if (state === "waiting") {
      motion("dots-wave");
      later(900, pause);
      return;
    }
    if (state === "sad") {
      const floats = Math.random() < 0.5 ? 1 : 2;
      face.style.setProperty("--wf-face-floats", String(floats));
      motion("float");
      later(floats * 600, () => {
        if (Math.random() >= 0.4) {
          pause();
          return;
        }
        morph("focused", () => {
          const shakes = 3 + Math.floor(Math.random() * 3);
          face.style.setProperty("--wf-face-shakes", String(shakes));
          motion("shake");
          later(shakes * 90, () => {
            motion("idle");
            later(random(500, 1e3), () => morph("sad", pause));
          });
        });
      });
      return;
    }
    if (state === "content") {
      const hops = Math.random() < 0.5 ? 2 : 3;
      face.style.setProperty("--wf-face-hops", String(hops));
      motion("hop");
      later(hops * 240, () => {
        face.dataset.expression = "pill";
        motion("idle");
        later(250, () => {
          const duration = random(260, 320);
          face.style.setProperty("--wf-face-blinks", "1");
          face.style.setProperty("--wf-face-blink-time", `${duration}ms`);
          motion("blink");
          later(duration, () => {
            face.dataset.expression = "happy";
            pause();
          });
        });
      });
    } else {
      const blinks = Math.random() < 0.5 ? 2 : 3;
      const duration = state === "scanning" ? random(200, 260) : random(260, 320);
      face.style.setProperty("--wf-face-blinks", String(blinks));
      face.style.setProperty("--wf-face-blink-time", `${duration}ms`);
      motion("blink");
      later(duration * blinks, glance);
    }
  }
  const restart = () => {
    clearTimeout(timer);
    timer = void 0;
    rounds = 0;
    lookingLeft = false;
    base();
    if (!document.hidden && !media?.matches && visible) later(random(1200, 2800), cycle);
  };
  const observer = typeof IntersectionObserver === "undefined" ? void 0 : new IntersectionObserver((entries) => {
    const next = entries[0]?.isIntersecting ?? true;
    if (next !== visible) {
      visible = next;
      restart();
    }
  });
  observer?.observe(face);
  document.addEventListener("visibilitychange", restart);
  media?.addEventListener?.("change", restart);
  restart();
  return () => {
    clearTimeout(timer);
    observer?.disconnect();
    document.removeEventListener("visibilitychange", restart);
    media?.removeEventListener?.("change", restart);
    base();
  };
}
var BASE_EXPRESSION, SPECIAL;
var init_workflow_face_motion = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/workflow-face-motion.ts"() {
    BASE_EXPRESSION = {
      idle: "pill",
      waiting: "dots",
      scanning: "pill",
      content: "happy",
      sad: "sad"
    };
    SPECIAL = {
      idle: [],
      scanning: ["focused", "confused"],
      waiting: [],
      content: [],
      sad: []
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowAgentFace.tsx
function avatarColor(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360;
  return FACE_COLORS[hash % FACE_COLORS.length];
}
function agentColor(avatarIndex, name) {
  if (avatarIndex === void 0) return avatarColor(name);
  return FACE_COLORS[(avatarIndex % FACE_COLORS.length + FACE_COLORS.length) % FACE_COLORS.length];
}
function Eyes() {
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("g", { className: "wf-face-eyes", children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("g", { className: "wf-face-bounce", children: [
    /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("g", { className: "wf-face-lids", children: [
      /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("g", { "data-eye-expression": "dots", fill: "var(--wf-face-eye)", children: [5, 10, 15].map((cx) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("circle", { cx, cy: 10, r: 1.5 }, cx)) }),
      EXPRESSIONS.map((expression) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("g", { "data-eye-expression": expression, fill: "var(--wf-face-eye)", children: [7, 13].map((x, i) => {
        if (expression === "pill" || expression === "confused") {
          const short = expression === "confused" && i === 1;
          return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("rect", { x, y: short ? 8 : 6, width: 4, height: short ? 4 : 6, rx: 2 }, x);
        }
        const paths = {
          happy: "M0 11 V8 A2 2 0 0 1 4 8 V11 Z",
          sleepy: i === 0 ? "M0 8 L4 7 V9 A2 2 0 0 1 0 9 Z" : "M0 7 L4 8 V9 A2 2 0 0 1 0 9 Z",
          focused: i === 0 ? "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z" : "M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z",
          sad: i === 0 ? "M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z" : "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z"
        };
        return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("path", { transform: `translate(${x} 0)`, d: paths[expression] }, x);
      }) }, expression))
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("g", { className: "wf-face-closed", fill: "var(--wf-face-eye)", children: [7, 13].map((x) => /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("rect", { x, y: 8, width: 4, height: 2, rx: 1 }, x)) })
  ] }) });
}
function AgentResultBadge({ result }) {
  const fill = result === "completed" ? "var(--color-success)" : result === "failed" ? "var(--color-destructive)" : "var(--color-foreground-subtle)";
  const foreground = result === "completed" ? "var(--color-success-foreground)" : result === "failed" ? "var(--color-destructive-foreground)" : "var(--color-background)";
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
    "g",
    {
      "data-agent-result-badge": result,
      "data-subagent-completion-badge": result === "completed" ? "" : void 0,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("circle", { cx: 3, cy: 17, r: 5.5, fill: "var(--color-background)" }),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "circle",
          {
            cx: 3,
            cy: 17,
            r: 5.5,
            fill,
            stroke: "var(--color-background)",
            strokeWidth: 1.5
          }
        ),
        result === "completed" ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "path",
          {
            d: "m0.5 17 1.7 1.7 3.3-3.4",
            fill: "none",
            stroke: foreground,
            strokeWidth: 1.5,
            strokeLinecap: "round",
            strokeLinejoin: "round"
          }
        ) : result === "stopped" ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("rect", { x: 1, y: 15, width: 4, height: 4, rx: 0.5, fill: foreground }) : /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("g", { fill: foreground, children: [
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("rect", { x: 2.25, y: 13.7, width: 1.5, height: 4, rx: 0.75 }),
          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("circle", { cx: 3, cy: 19.4, r: 0.8 })
        ] })
      ]
    }
  );
}
function WorkflowAgentFace({
  avatarIndex,
  className,
  name,
  status,
  idle = false,
  motionPaused = false,
  showCompletionMark = false,
  result,
  color,
  outlineColor
}) {
  const ref = (0, import_react5.useRef)(null);
  const badgeResult = result ?? (showCompletionMark ? "completed" : void 0);
  const state = idle ? "idle" : faceState(status);
  (0, import_react5.useEffect)(() => {
    const face = ref.current;
    if (!face) return;
    if (!badgeResult && !motionPaused) return startFaceMotion(face, state);
    face.dataset.expression = BASE_EXPRESSION[state];
    face.dataset.motion = "idle";
    face.style.removeProperty("--wf-face-x");
    face.style.removeProperty("--wf-face-y");
  }, [state, badgeResult, motionPaused]);
  const style = { "--wf-face-body": color ?? agentColor(avatarIndex, name) };
  return /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
    "svg",
    {
      "aria-hidden": true,
      className: cn("wf-face overflow-visible", className),
      "data-face-state": state,
      "data-expression": BASE_EXPRESSION[state],
      "data-motion": "idle",
      "data-subagent-avatar": true,
      ref,
      style,
      viewBox: "0 0 20 20",
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
          "rect",
          {
            className: "wf-face-body",
            fill: "var(--wf-face-body)",
            height: 20,
            rx: 7,
            width: 20,
            stroke: outlineColor,
            strokeWidth: outlineColor ? 2 : void 0,
            paintOrder: "stroke fill",
            vectorEffect: "non-scaling-stroke"
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(Eyes, {}),
        badgeResult ? /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(AgentResultBadge, { result: badgeResult }) : null
      ]
    }
  );
}
var import_react5, import_jsx_runtime2, FACE_COLORS, EXPRESSIONS;
var init_WorkflowAgentFace = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowAgentFace.tsx"() {
    import_react5 = require("react");
    init_workflow_face_motion();
    init_workflow_face_motion();
    init_utils();
    import_jsx_runtime2 = require("react/jsx-runtime");
    FACE_COLORS = [
      "#54B9A6",
      "#F19D38",
      "#6464EF",
      "#885CF5",
      "#3C82F6",
      "#ED712E",
      "#EB4699",
      "#5BC67A",
      "#EA4045"
    ];
    EXPRESSIONS = ["pill", "happy", "sleepy", "focused", "sad", "confused"];
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowAgentPill.tsx
function LaneGlyph({
  laneClass,
  className,
  avatarIndex,
  name,
  status
}) {
  if (laneClass === "agent") {
    return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      WorkflowAgentFace,
      {
        avatarIndex,
        className,
        name,
        status,
        showCompletionMark: status === "done"
      }
    );
  }
  const Glyph = laneClass === "workspace" ? Terminal : CircleQuestionMark;
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(Glyph, { "aria-hidden": true, className });
}
function PillStatusMark({ status }) {
  const { intl } = useZCodeIntl();
  if (status === void 0 || status === "pending") return null;
  const label = intl.formatMessage({ id: `chat.toolCall.workflow.graph.status.${status}` });
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
    "span",
    {
      "aria-label": label,
      className: cn(
        "wf-mark flex size-3.5 shrink-0 items-center justify-center",
        // 运行圆环使用中性色，避免正常加载被读成警告。
        status === "running" && "text-foreground-subtle",
        status === "done" && "text-foreground-subtle",
        status === "failed" && "text-destructive"
      ),
      "data-testid": "workflow-pill-status",
      role: "img",
      title: label,
      children: status === "running" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(LoaderCircle, { "aria-hidden": true, className: "size-3.5 animate-spin motion-reduce:animate-none" }) : status === "done" ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(CircleCheck, { "aria-hidden": true, className: "size-3.5" }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(CircleX, { "aria-hidden": true, className: "size-3.5" })
    },
    status
  );
}
function WorkflowAgentPill({
  children,
  avatarIndex,
  className,
  enterDelayMs,
  inertTitle,
  laneClass,
  name,
  open,
  size = "md",
  status,
  title,
  trailing
}) {
  const { intl } = useZCodeIntl();
  const tinted = laneClass === "agent";
  const completedAgent = tinted && status === "done";
  const style = {
    ...tinted ? { "--wf-avatar": agentColor(avatarIndex, name) } : {},
    ...enterDelayMs === void 0 || enterDelayMs <= 0 ? {} : { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" }
  };
  const settled = status !== void 0 && status !== "pending";
  const hasMark = settled && !completedAgent;
  const hasTail = hasMark || open !== void 0;
  const Root = open === void 0 ? "span" : "button";
  const body = /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(import_jsx_runtime3.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      LaneGlyph,
      {
        laneClass,
        name,
        avatarIndex,
        status,
        className: cn(
          "shrink-0",
          size === "row" ? "size-3.5" : "size-4",
          tinted ? "text-[var(--wf-avatar)]" : "text-foreground-subtle"
        )
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
      "span",
      {
        className: cn(
          "wf-pill-name min-w-0 flex-1 truncate",
          settled ? "text-foreground" : "text-foreground-subtle"
        ),
        children: name
      }
    ),
    children,
    completedAgent ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "sr-only", children: intl.formatMessage({ id: "chat.toolCall.workflow.graph.status.done" }) }) : null,
    hasTail ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
      "span",
      {
        className: "wf-pill-tail grid size-3.5 shrink-0 place-items-center [&>*]:col-start-1 [&>*]:row-start-1",
        "data-testid": "workflow-pill-tail",
        children: [
          hasMark ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(PillStatusMark, { status }) : null,
          open === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
            "span",
            {
              "aria-hidden": true,
              className: "wf-pill-go flex size-3.5 items-center justify-center text-foreground-subtlest",
              "data-testid": open.testId ?? "workflow-pill-open",
              ...open.data,
              children: /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(ArrowUpRight, { className: "size-3.5" })
            }
          )
        ]
      }
    ) : null,
    trailing
  ] });
  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
    Root,
    {
      "aria-label": open?.label,
      className: cn(
        "wf-pill wf-agent-pill wf-arrive flex rounded-full min-w-0 items-center",
        size === "row" ? "h-6 gap-1.5 pl-1 pr-1.5 text-ui-sm" : "h-8 gap-2 bg-surface pl-2 pr-2.5 text-ui-sm",
        open !== void 0 && "wf-pill-open cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        className
      ),
      "data-agent-open": open === void 0 ? void 0 : "true",
      "data-agent-status": status ?? "pending",
      "data-pill-size": size,
      "data-testid": "workflow-agent-pill",
      onClick: open?.onOpen,
      style,
      title: open === void 0 ? inertTitle ?? title ?? name : title ?? name,
      ...open === void 0 ? {} : { type: "button" },
      children: body
    }
  );
}
var import_jsx_runtime3;
var init_WorkflowAgentPill = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowAgentPill.tsx"() {
    init_lucide_react();
    init_utils();
    init_intl();
    init_WorkflowAgentFace();
    init_WorkflowAgentFace();
    import_jsx_runtime3 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowRosterParts.tsx
function useCountLabels(counts) {
  const { intl } = useZCodeIntl();
  const label = (status) => intl.formatMessage(
    { id: `chat.toolCall.workflow.timeline.roster.${status}` },
    { count: counts[status] }
  );
  return {
    done: label("done"),
    failed: label("failed"),
    pending: label("pending"),
    running: label("running")
  };
}
function RosterTally({ className, counts }) {
  const labels = useCountLabels(counts);
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
    "div",
    {
      className: cn(
        "flex h-3.5 items-center gap-2.5 font-mono text-ui-xs leading-none tabular-nums",
        className
      ),
      "data-testid": "workflow-roster-tally",
      children: COUNT_ORDER.filter((status) => counts[status] > 0).map((status) => /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)(
        "span",
        {
          className: cn(
            "flex items-center gap-[3px]",
            status === "done" && "text-success",
            status === "running" && "text-warning",
            status === "failed" && "text-destructive",
            status === "pending" && "text-foreground-subtlest"
          ),
          "data-roster-count": status,
          title: labels[status],
          children: [
            status === "done" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(CircleCheck, { "aria-hidden": true, className: "size-2.5" }) : status === "running" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
              LoaderCircle,
              {
                "aria-hidden": true,
                className: "size-2.5 animate-spin motion-reduce:animate-none"
              }
            ) : status === "failed" ? /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(CircleX, { "aria-hidden": true, className: "size-2.5" }) : /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { "aria-hidden": true, className: "size-2 rounded-full border-[1.5px] border-current" }),
            /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { className: "font-medium", children: counts[status] })
          ]
        },
        status
      ))
    }
  );
}
function RosterMeter({
  className,
  counts,
  mini = false
}) {
  const labels = useCountLabels(counts);
  const order2 = ["done", "failed", "running", "pending"];
  return /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
    "div",
    {
      "aria-label": COUNT_ORDER.map((status) => labels[status]).join(", "),
      className: cn(
        "flex h-[3px] gap-px overflow-hidden rounded-xs",
        mini && "w-11 shrink-0",
        className
      ),
      "data-testid": mini ? "workflow-roster-meter-mini" : "workflow-roster-meter",
      role: "img",
      children: order2.filter((status) => counts[status] > 0).map((status) => /* @__PURE__ */ (0, import_jsx_runtime4.jsx)(
        "span",
        {
          className: cn(
            "wf-meter-seg min-w-0.5 basis-0",
            status === "done" && "bg-success",
            status === "failed" && "bg-destructive",
            status === "running" && "bg-warning",
            status === "pending" && "bg-border"
          ),
          "data-meter-segment": status,
          style: { flexGrow: counts[status] },
          title: labels[status]
        },
        status
      ))
    }
  );
}
var import_jsx_runtime4, COUNT_ORDER;
var init_WorkflowRosterParts = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowRosterParts.tsx"() {
    init_lucide_react();
    init_utils();
    init_intl();
    import_jsx_runtime4 = require("react/jsx-runtime");
    COUNT_ORDER = ["done", "running", "failed", "pending"];
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowMoreRow.tsx
function WorkflowMoreRow({
  door,
  enterDelayMs,
  more,
  onOpen
}) {
  const { intl } = useZCodeIntl();
  const format = intl.formatMessage.bind(intl);
  const nameOf = (pill) => pill.runtimeName ?? laneDisplayName(pill.lane, format);
  const label = format(
    { id: "chat.toolCall.workflow.timeline.roster.more" },
    { count: more.count }
  );
  const title = format(
    {
      id: door === void 0 ? "chat.toolCall.workflow.timeline.roster.moreTitle" : door.open ? "chat.toolCall.workflow.timeline.roster.door.fold" : "chat.toolCall.workflow.timeline.roster.door.list"
    },
    { count: more.count }
  );
  const style = enterDelayMs === void 0 || enterDelayMs <= 0 ? void 0 : { animationDelay: `${enterDelayMs}ms`, animationFillMode: "backwards" };
  const Root = onOpen === void 0 ? "span" : "button";
  return /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
    Root,
    {
      "aria-label": title,
      "aria-expanded": door?.open,
      className: cn(
        "wf-pill wf-agent-pill wf-more-row wf-arrive flex h-8 min-w-0 items-center gap-2 rounded-full pl-2 pr-2.5 text-ui-sm",
        door?.open === true ? "bg-surface-hover" : "bg-surface",
        onOpen !== void 0 && "wf-pill-open cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      ),
      "data-door": door === void 0 ? void 0 : door.open ? "open" : "closed",
      "data-more-count": more.count,
      "data-testid": "workflow-roster-more-row",
      onClick: onOpen,
      style,
      title,
      ...onOpen === void 0 ? {} : { type: "button" },
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "wf-more-deck flex shrink-0 items-center", "data-testid": "workflow-more-deck", children: more.deck.map((pill) => /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
          LaneGlyph,
          {
            className: "wf-more-face size-4 shrink-0 text-foreground-subtle",
            avatarIndex: pill.avatarIndex,
            laneClass: pill.laneClass,
            name: nameOf(pill),
            status: pill.status
          },
          pill.key
        )) }),
        /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
          "span",
          {
            className: cn(
              "wf-pill-name min-w-0 flex-1 truncate",
              door?.open === true ? "text-foreground" : "text-foreground-subtle"
            ),
            children: label
          }
        ),
        door === void 0 ? null : door.open ? null : /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(RosterTally, { className: "mr-0.5 shrink-0", counts: door.tally }),
        door !== void 0 || more.failed === 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
          "span",
          {
            className: "flex shrink-0 items-center gap-[3px] font-mono text-ui-xs tabular-nums text-destructive",
            "data-testid": "workflow-more-failed",
            title: format(
              { id: "chat.toolCall.workflow.timeline.roster.failed" },
              { count: more.failed }
            ),
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(CircleX, { "aria-hidden": true, className: "size-2.5" }),
              /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "font-medium", children: more.failed })
            ]
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
          "span",
          {
            className: "wf-pill-tail grid size-3.5 shrink-0 place-items-center",
            "data-testid": "workflow-pill-tail",
            children: door === void 0 ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
              "span",
              {
                "aria-hidden": true,
                className: "wf-pill-go wf-pill-go-rest flex size-3.5 items-center justify-center text-foreground-subtlest",
                "data-testid": "workflow-more-open",
                children: /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(ArrowUpRight, { className: "size-3.5" })
              }
            ) : /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
              "span",
              {
                "aria-hidden": true,
                className: cn(
                  "wf-pill-go wf-pill-go-rest flex size-3.5 items-center justify-center text-foreground-subtlest transition-transform",
                  door.open && "rotate-180"
                ),
                "data-testid": "workflow-more-chevron",
                children: /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(ChevronDown, { className: "size-3.5" })
              }
            )
          }
        )
      ]
    }
  );
}
var import_jsx_runtime5;
var init_WorkflowMoreRow = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowMoreRow.tsx"() {
    init_lucide_react();
    init_utils();
    init_lane_name();
    init_intl();
    init_WorkflowAgentPill();
    init_WorkflowRosterParts();
    import_jsx_runtime5 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-bands.ts
function foldPhaseBands(count, alongside, streams = []) {
  const near = Array.from({ length: Math.max(0, count) }, () => /* @__PURE__ */ new Set());
  for (let i = 0; i < near.length; i += 1) {
    for (const j of alongside[i] ?? []) {
      if (!Number.isInteger(j) || j < 0 || j >= near.length || j === i) continue;
      near[i].add(j);
      near[j].add(i);
    }
  }
  const seen = Array.from({ length: near.length }, () => false);
  const spans = [];
  for (let root = 0; root < near.length; root += 1) {
    if (seen[root] === true || near[root].size === 0) continue;
    let from = root;
    let to = root;
    const stack = [root];
    seen[root] = true;
    while (stack.length > 0) {
      const i = stack.pop();
      if (i < from) from = i;
      if (i > to) to = i;
      for (const j of near[i]) {
        if (seen[j] === true) continue;
        seen[j] = true;
        stack.push(j);
      }
    }
    spans.push({ from, to });
  }
  spans.sort((left, right) => left.from - right.from);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== void 0 && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push({ ...span });
  }
  const reach = streamReach(near.length, streams);
  const apart = (i, j) => near[i].has(j) && !reach[i].has(j) && !reach[j].has(i);
  return merged.flatMap((span) => {
    const tracks = [];
    for (let i = span.from; i <= span.to; i += 1) {
      const free = tracks.find((members) => !members.some((member) => apart(i, member)));
      if (free === void 0) tracks.push([i]);
      else free.push(i);
    }
    return tracks.length > 1 ? [{ from: span.from, to: span.to, tracks }] : [];
  });
}
function streamReach(count, streams) {
  const next = Array.from({ length: count }, () => []);
  for (const stream of streams) {
    if (!inRange(stream.from, count) || !inRange(stream.to, count)) continue;
    if (stream.from !== stream.to) next[stream.from].push(stream.to);
  }
  return next.map((_, start) => {
    const reached = /* @__PURE__ */ new Set();
    const stack = [...next[start]];
    while (stack.length > 0) {
      const i = stack.pop();
      if (reached.has(i)) continue;
      reached.add(i);
      stack.push(...next[i]);
    }
    return reached;
  });
}
function bandOf(bands, i) {
  return bands.find((band) => band.from <= i && i <= band.to);
}
function trackOf(bands, i) {
  const track = bandOf(bands, i)?.tracks.findIndex((members) => members.includes(i));
  return track === void 0 || track < 0 ? 0 : track;
}
function bindBands(count, bands, edges) {
  const outside = (i) => i >= 0 && i < count && bandOf(bands, i) === void 0;
  return bands.map((band) => {
    const before = band.from - 1;
    const after = band.to + 1;
    const pred = outside(before) && edges.some((edge) => edge.from === before && bandOf(bands, edge.to) === band);
    const join = outside(after) && edges.some((edge) => edge.to === after && bandOf(bands, edge.from) === band);
    return {
      ...band,
      ...join ? { join: after } : {},
      ...pred ? { pred: before } : {}
    };
  });
}
function bandRails(bands, streamed) {
  const rails = [];
  for (const band of bands) {
    band.tracks.forEach((members, track) => {
      for (let k = 1; k < members.length; k += 1) {
        const from = members[k - 1];
        const to = members[k];
        rails.push({
          from,
          ...streamed.has(`${from}>${to}`) ? { kind: "stream" } : {},
          to
        });
      }
      if (band.pred !== void 0) {
        rails.push({
          from: band.pred,
          ...track === 0 ? {} : { kind: "fork" },
          to: members[0]
        });
      }
      if (band.join !== void 0) {
        rails.push({
          from: members[members.length - 1],
          ...track === 0 ? {} : { kind: "merge" },
          to: band.join
        });
      }
    });
    for (let i = band.from; i < band.to; i += 1) {
      if (trackOf(bands, i) !== trackOf(bands, i + 1))
        rails.push({ from: i, kind: "twin", to: i + 1 });
    }
  }
  return rails;
}
function foldPhaseEdges(count, folded, edges, streams = []) {
  const bands = bindBands(count, folded, edges);
  const top = Math.max(1, ...bands.map((band) => band.tracks.length)) - 1;
  const streamed = new Set(
    streams.filter((stream) => inRange(stream.from, count) && inRange(stream.to, count)).map((stream) => `${stream.from}>${stream.to}`)
  );
  const rails = bandRails(bands, streamed);
  const arcs = [];
  for (const key of streamed) {
    const [from, to] = key.split(">").map(Number);
    if (from === to) continue;
    const source = bandOf(bands, from);
    const target = bandOf(bands, to);
    if (source === void 0 && target === void 0) {
      if (to === from + 1) rails.push({ from, kind: "stream", to });
      else arcs.push({ air: top, from, stream: true, to });
      continue;
    }
    if (source === void 0 || source !== target) continue;
    const track = trackOf(bands, from);
    if (track !== trackOf(bands, to)) continue;
    const members = source.tracks[track];
    if (members[members.indexOf(from) + 1] !== to)
      arcs.push({ air: track, from, stream: true, to });
  }
  for (const edge of edges) {
    const source = bandOf(bands, edge.from);
    const target = bandOf(bands, edge.to);
    if (source === void 0 && target === void 0) {
      if (edge.to === edge.from + 1) rails.push({ from: edge.from, to: edge.to });
      else arcs.push({ air: top, from: edge.from, to: edge.to });
      continue;
    }
    if (source !== void 0 && source === target) {
      const track = trackOf(bands, edge.from);
      if (track !== trackOf(bands, edge.to)) {
        if (edge.to < edge.from) arcs.push({ air: top, from: source.to, to: source.from });
        continue;
      }
      const members = source.tracks[track];
      if (members[members.indexOf(edge.from) + 1] !== edge.to) {
        arcs.push({ air: track, from: edge.from, to: edge.to });
      }
      continue;
    }
    if (source !== void 0 && target === void 0 && edge.to === source.to + 1) continue;
    if (source === void 0 && target !== void 0 && edge.from === target.from - 1) continue;
    const from = source === void 0 ? edge.from : source.to;
    const to = target === void 0 ? edge.to : target.from;
    if (source !== void 0 && target !== void 0 && source.to + 1 === target.from) {
      rails.push({ from, to });
      continue;
    }
    arcs.push({ air: top, from, to });
  }
  const streamRails = new Set(
    rails.filter((rail) => rail.kind === "stream").map((rail) => `${rail.from}>${rail.to}`)
  );
  return {
    arcs: dedupe(arcs, (arc) => `${arc.air}:${arc.from}>${arc.to}:${arc.stream ? "s" : ""}`),
    bands,
    rails: order(
      rails.filter(
        (rail) => rail.kind !== void 0 || !streamRails.has(`${rail.from}>${rail.to}`)
      )
    )
  };
}
function dedupe(items, key) {
  const seen = /* @__PURE__ */ new Set();
  return items.filter((item) => {
    if (item.from === item.to || seen.has(key(item))) return false;
    seen.add(key(item));
    return true;
  });
}
function order(rails) {
  return dedupe(rails, (rail) => `${rail.from}>${rail.to}:${rail.kind ?? ""}`).sort(
    (left, right) => left.from - right.from || left.to - right.to
  );
}
function arcLaneCount(arcs) {
  return arcs.reduce((max, arc) => Math.max(max, arc.lane + 1), 0);
}
function assignArcLanes(pairs) {
  const placed = [];
  return pairs.map((pair) => {
    const lo = Math.min(pair.from, pair.to);
    const hi = Math.max(pair.from, pair.to);
    const taken = new Set(
      placed.filter((other) => Math.max(lo, other.lo) <= Math.min(hi, other.hi)).map((other) => other.lane)
    );
    let lane = 0;
    while (taken.has(lane)) lane += 1;
    placed.push({ hi, lane, lo });
    return { from: pair.from, lane, to: pair.to };
  });
}
function assignAirLanes(arcs) {
  const lanes = Array.from({ length: arcs.length }, () => 0);
  for (const air of new Set(arcs.map((arc) => arc.air))) {
    const group = arcs.flatMap((arc, at) => arc.air === air ? [{ ...arc, at }] : []);
    assignArcLanes(group).forEach((placed, k) => {
      lanes[group[k].at] = placed.lane;
    });
  }
  return lanes;
}
var inRange;
var init_timeline_bands = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-bands.ts"() {
    inRange = (i, count) => Number.isInteger(i) && i >= 0 && i < count;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-geometry.ts
function timelineWidth(count, inset = 0, tail = false) {
  return count === 0 ? 0 : (count - 1) * STATION_PITCH + STATION_WIDTH + inset + (tail ? TAIL_STUB : 0);
}
function stationX(index, inset = 0) {
  return index * STATION_PITCH + inset;
}
function lampX(index, inset = 0) {
  return stationX(index, inset) + MARK_X;
}
function bandForkX(band, inset = 0) {
  return band.from === 0 ? TAIL : stationX(band.from, inset) - FORK_BACK;
}
function bandMergeX(band, inset = 0) {
  return band.join === void 0 ? stationX(band.to, inset) + STATION_WIDTH + STUB : stationX(band.join, inset) - MERGE_BACK;
}
function bandAt(bands, index) {
  return bands.find((band) => band.from <= index && index <= band.to);
}
function arcEnds(arc, bands, stations) {
  const source = bandAt(bands, arc.from);
  const target = bandAt(bands, arc.to);
  const trackOf2 = (index) => stations[index]?.track ?? 0;
  const inTrack = source !== void 0 && source === target && trackOf2(arc.from) === arc.air && trackOf2(arc.to) === arc.air;
  return {
    fromBand: !inTrack && source !== void 0,
    inTrack,
    toBand: !inTrack && target !== void 0
  };
}
function arcTerminalOffsets(arcs, bands, stations) {
  const takeoff = arcs.map(() => 0);
  const landing = arcs.map(() => 0);
  const byStation = /* @__PURE__ */ new Map();
  const add = (station, terminal) => {
    const list = byStation.get(station) ?? [];
    list.push(terminal);
    byStation.set(station, list);
  };
  arcs.forEach((arc, j) => {
    const ends = arcEnds(arc, bands, stations);
    if (!ends.fromBand) {
      add(arc.from, { arc: j, end: "takeoff", lane: arc.lane, side: arc.to > arc.from ? 1 : -1 });
    }
    if (!ends.toBand) {
      add(arc.to, { arc: j, end: "landing", lane: arc.lane, side: arc.from > arc.to ? 1 : -1 });
    }
  });
  for (const list of byStation.values()) {
    list.sort(
      (left, right) => left.side - right.side || (left.side < 0 ? left.lane - right.lane : right.lane - left.lane)
    );
    list.forEach((terminal, k) => {
      const offset = (k - (list.length - 1) / 2) * TERMINAL_PITCH;
      if (terminal.end === "takeoff") takeoff[terminal.arc] = offset;
      else landing[terminal.arc] = offset;
    });
  }
  return { landing, takeoff };
}
function timelineLayout(arcs, bands, heads = false) {
  const banded = bands.length > 0;
  const tracks = banded ? Math.max(2, ...bands.map((band) => band.tracks.length)) : 1;
  const rowY = [];
  let y = heads ? HEAD_ROW : 0;
  for (let t = tracks - 1; t >= 0; t -= 1) {
    const lanes = arcLaneCount(arcs.filter((arc) => arc.air === t));
    const air = lanes === 0 ? t === tracks - 1 ? 6 : 0 : 8 + ARC_BASE - RAIL_ROW / 2 + ARC_LANE * (lanes - 1);
    y += air;
    rowY[t] = y + RAIL_ROW / 2;
    y += RAIL_ROW;
  }
  const capY = banded ? y + PLATFORM_ROW / 2 : rowY[0];
  if (banded) y += PLATFORM_ROW;
  return {
    banded,
    capY,
    inset: banded && bands.some((band) => band.from === 0) ? CAPTION_X : 0,
    pillsTop: y + 8,
    rowY
  };
}
var STATION_WIDTH, STATION_GAP, STATION_PITCH, MARK_X, RAIL_ROW, ARC_LANE, ARC_BASE, TERMINAL_PITCH, PILL_HEIGHT, PILL_GAP, PLATFORM_ROW, CAPTION_X, FORK_BACK, MERGE_BACK, TAIL, STUB, HEAD_ROW, TAIL_STUB;
var init_timeline_geometry = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-geometry.ts"() {
    init_timeline_bands();
    STATION_WIDTH = 168;
    STATION_GAP = 24;
    STATION_PITCH = STATION_WIDTH + STATION_GAP;
    MARK_X = 17;
    RAIL_ROW = 24;
    ARC_LANE = 14;
    ARC_BASE = 26;
    TERMINAL_PITCH = 10;
    PILL_HEIGHT = 32;
    PILL_GAP = 6;
    PLATFORM_ROW = 24;
    CAPTION_X = 12;
    FORK_BACK = 16;
    MERGE_BACK = 10;
    TAIL = 4;
    STUB = 6;
    HEAD_ROW = 24;
    TAIL_STUB = 40;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowMarchLight.tsx
function MarchLight({ d, from, id, to }) {
  const alongY = from.x === to.x;
  return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("defs", { children: /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
      "linearGradient",
      {
        gradientUnits: "userSpaceOnUse",
        id,
        x1: alongY ? 0 : from.x,
        x2: alongY ? 0 : to.x,
        y1: alongY ? from.y : 0,
        y2: alongY ? to.y : 0,
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("stop", { offset: 0, stopColor: "var(--color-warning)", stopOpacity: 0 }),
          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("stop", { offset: 0.8, stopColor: "var(--color-warning)" })
        ]
      }
    ) }),
    /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
      "path",
      {
        className: "wf-lit",
        d,
        "data-testid": "workflow-march-light",
        fill: "none",
        stroke: `url(#${id})`
      }
    )
  ] });
}
var import_jsx_runtime6;
var init_WorkflowMarchLight = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowMarchLight.tsx"() {
    import_jsx_runtime6 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowStreamChevrons.tsx
function streamChevronPaths(x, y, direction, count = 3) {
  const sign = direction === "left" ? -1 : 1;
  return Array.from({ length: count }, (_, k) => {
    const offset = (k - (count - 1) / 2) * PITCH * sign;
    if (direction === "down") {
      const cy = y + offset;
      return `M${x - HALF_HEIGHT},${cy - HALF_WIDTH} L${x},${cy + HALF_WIDTH} L${x + HALF_HEIGHT},${cy - HALF_WIDTH}`;
    }
    const cx = x + offset;
    return `M${cx - HALF_WIDTH * sign},${y - HALF_HEIGHT} L${cx + HALF_WIDTH * sign},${y} L${cx - HALF_WIDTH * sign},${y + HALF_HEIGHT}`;
  });
}
function StreamChevrons({
  count = 3,
  direction = "right",
  ink,
  x,
  y
}) {
  const flowing = ink === "march";
  return /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("g", { "aria-hidden": true, "data-stream-ink": ink, "data-testid": "workflow-stream-chevrons", children: streamChevronPaths(x, y, direction, count).map((d, k) => /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
    "path",
    {
      className: cn("wf-ink", flowing && "wf-stream-flow"),
      d,
      fill: "none",
      stroke: STROKE[ink],
      strokeLinecap: "round",
      strokeLinejoin: "round",
      strokeWidth: 1.35,
      style: flowing ? { animationDelay: `${k * STAGGER_S}s` } : void 0
    },
    d
  )) });
}
function StreamChevronsBox({
  count = 3,
  direction = "right",
  ink,
  style
}) {
  const vertical = direction === "down";
  const long = (count - 1) * PITCH + 2 * HALF_HEIGHT + 2;
  const width = vertical ? 2 * HALF_HEIGHT + 2 : long;
  const height = vertical ? long : 2 * HALF_HEIGHT + 2;
  return /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
    "svg",
    {
      "aria-hidden": true,
      className: "pointer-events-none absolute overflow-visible",
      height,
      style: { transform: "translate(-50%, -50%)", ...style },
      viewBox: `${-width / 2} ${-height / 2} ${width} ${height}`,
      width,
      children: /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(StreamChevrons, { count, direction, ink, x: 0, y: 0 })
    }
  );
}
var import_jsx_runtime7, STREAM_GAP, PITCH, HALF_WIDTH, HALF_HEIGHT, STAGGER_S, STROKE;
var init_WorkflowStreamChevrons = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowStreamChevrons.tsx"() {
    init_utils();
    import_jsx_runtime7 = require("react/jsx-runtime");
    STREAM_GAP = 22;
    PITCH = 5;
    HALF_WIDTH = 1.3;
    HALF_HEIGHT = 3.2;
    STAGGER_S = 0.15;
    STROKE = {
      faint: "var(--color-workflow-trace)",
      march: "var(--color-warning)",
      strong: "var(--color-workflow-trace-strong)"
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineArcs.tsx
function WorkflowTimelineArcs({
  arcs,
  bands,
  children,
  height,
  layout,
  markerId,
  stations,
  width
}) {
  const terminals = arcTerminalOffsets(arcs, bands, stations);
  const { inset, rowY } = layout;
  const rowOf = (track) => rowY[track] ?? rowY[0];
  const trackOf2 = (index) => stations[index]?.track ?? 0;
  return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
    "svg",
    {
      "aria-hidden": true,
      className: "pointer-events-none absolute left-0 top-0 overflow-visible",
      height,
      viewBox: `0 0 ${width} ${height}`,
      width,
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("defs", { children: ["faint", "strong"].map((ink) => /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
          "marker",
          {
            id: `${markerId}-${ink}`,
            markerHeight: "6",
            markerWidth: "6",
            orient: "auto-start-reverse",
            refX: "7",
            refY: "4",
            viewBox: "0 0 8 8",
            children: /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("path", { d: "M0,0.5 L7,4 L0,7.5 Z", fill: INK_STROKE[ink] })
          },
          ink
        )) }),
        children,
        arcs.map((arc, j) => {
          const { fromBand, toBand } = arcEnds(arc, bands, stations);
          const source = bandAt(bands, arc.from);
          const target = bandAt(bands, arc.to);
          const ly = rowOf(arc.air) - ARC_BASE - ARC_LANE * arc.lane;
          const xa = fromBand && source !== void 0 ? bandMergeX(source, inset) : lampX(arc.from, inset) + terminals.takeoff[j];
          const xb = toBand && target !== void 0 ? bandForkX(target, inset) : lampX(arc.to, inset) + terminals.landing[j];
          const sign = xb < xa ? -1 : 1;
          const ya = fromBand ? rowY[0] - 3 : rowOf(trackOf2(arc.from)) - 7;
          const yb = toBand ? rowY[0] - 4 : rowOf(trackOf2(arc.to)) - 9;
          const tail = `V${yb}`;
          const mid = (xa + xb) / 2;
          const across = arc.stream ? `H${mid - STREAM_GAP / 2 * sign} M${mid + STREAM_GAP / 2 * sign},${ly} H${xb - 8 * sign}` : `H${xb - 8 * sign}`;
          const path = `M${xa},${ya} V${ly + 8} Q${xa},${ly} ${xa + 8 * sign},${ly} ${across} Q${xb},${ly} ${xb},${ly + 8} ${tail}`;
          const ink = arc.ink === "march" ? "strong" : arc.ink;
          return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)(
            "g",
            {
              "data-arc-from": arc.from,
              "data-arc-ink": arc.ink,
              "data-arc-stream": arc.stream ? "true" : void 0,
              "data-arc-to": arc.to,
              "data-testid": "workflow-timeline-arc",
              children: [
                /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
                  "path",
                  {
                    className: "wf-ink wf-draw",
                    d: path,
                    fill: "none",
                    markerEnd: `url(#${markerId}-${ink})`,
                    pathLength: 1,
                    stroke: INK_STROKE[ink],
                    strokeWidth: 1
                  }
                ),
                arc.stream ? /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
                  StreamChevrons,
                  {
                    direction: sign < 0 ? "left" : "right",
                    ink: arc.ink,
                    x: mid,
                    y: ly
                  }
                ) : null,
                arc.ink === "march" && !arc.stream ? (
                  // 行进边的光短 6px 收住，停在箭头根部。
                  /* @__PURE__ */ (0, import_jsx_runtime8.jsx)(
                    MarchLight,
                    {
                      d: `${path.slice(0, -tail.length)}V${yb - 6}`,
                      from: { x: xa, y: ya },
                      id: `${markerId}-lit-${j}`,
                      to: { x: xb, y: yb - 6 }
                    }
                  )
                ) : null
              ]
            },
            `${arc.from}-${arc.to}-${arc.air}`
          );
        })
      ]
    }
  );
}
var import_jsx_runtime8, INK_STROKE;
var init_WorkflowTimelineArcs = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineArcs.tsx"() {
    init_timeline_geometry();
    init_WorkflowMarchLight();
    init_WorkflowStreamChevrons();
    import_jsx_runtime8 = require("react/jsx-runtime");
    INK_STROKE = {
      faint: "var(--color-workflow-trace)",
      march: "var(--color-workflow-trace-strong)",
      strong: "var(--color-workflow-trace-strong)"
    };
  }
});

// ../../components/local-console/ui/workflow-zcode/shared-protocol.ts
var WORKFLOW_HOLE_SITE_ID_PATTERN;
var init_shared_protocol = __esm({
  "../../components/local-console/ui/workflow-zcode/shared-protocol.ts"() {
    WORKFLOW_HOLE_SITE_ID_PATTERN = /^hole#[0-9a-f]{8}$/u;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-holes.ts
function isHoleSiteId(id) {
  return WORKFLOW_HOLE_SITE_ID_PATTERN.test(id);
}
function holeAncestors(id, parents) {
  const out = [];
  for (let cur = id; cur !== void 0 && !out.includes(cur); cur = parents[cur]) {
    if (isHoleSiteId(cur)) out.push(cur);
  }
  return out;
}
function fillContains(holeId, id, parents) {
  return holeAncestors(id, parents).includes(holeId);
}
function holeParentsOf(graph, phases) {
  const parents = {};
  for (const step of graph.steps) {
    if (step.kind === "hole" && step.fill !== void 0 && step.fill !== step.id)
      parents[step.id] = step.fill;
  }
  for (const phase of phases) {
    if (isHoleSiteId(phase.id) && phase.fill !== void 0 && phase.fill !== phase.id)
      parents[phase.id] = phase.fill;
  }
  return parents;
}
function withoutHeadedHolePhases(graph) {
  const phases = graph.phases ?? [];
  const open = new Set((graph.holes ?? []).map((hole) => hole.siteId));
  const withMembers = new Set(
    graph.steps.flatMap((step) => step.phase === void 0 ? [] : [step.phase])
  );
  const parents = holeParentsOf(graph, phases);
  const hidden = new Set(
    phases.filter(
      (phase) => isHoleSiteId(phase.id) && !open.has(phase.id) && !withMembers.has(phase.id)
    ).filter(
      (hole) => phases.some(
        (phase) => phase.id !== hole.id && phase.fill !== void 0 && fillContains(hole.id, phase.fill, parents)
      )
    ).map((phase) => phase.id)
  );
  if (hidden.size === 0) return graph;
  let edges = [...graph.phaseEdges ?? []];
  for (const id of hidden) {
    const into = edges.filter((edge) => edge.to === id && edge.from !== id);
    const out = edges.filter((edge) => edge.from === id && edge.to !== id);
    edges = edges.filter((edge) => edge.from !== id && edge.to !== id);
    for (const a of into)
      for (const b of out)
        edges.push({ from: a.from, to: b.to, ...b.back === true ? { back: true } : {} });
  }
  const seen = /* @__PURE__ */ new Set();
  const phaseEdges = edges.filter((edge) => {
    const key = `${edge.from}>${edge.to}>${edge.back === true ? 1 : 0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ...graph,
    phaseEdges,
    phases: phases.filter((phase) => !hidden.has(phase.id)).map(
      (phase) => phase.alongside === void 0 ? phase : { ...phase, alongside: phase.alongside.filter((id) => !hidden.has(id)) }
    )
  };
}
function timelineHoleGraph(full) {
  const graph = withoutHeadedHolePhases(full);
  return { graph, parents: holeParentsOf(full, full.phases ?? []), phases: graph.phases ?? [] };
}
function stationFillOf(phase, hole) {
  const fill = hole?.state === "filled" ? phase.id : phase.fill;
  return fill === void 0 ? {} : { fill };
}
function holeTable(graph, phases, run, labels, parents = holeParentsOf(graph, phases)) {
  const runHoles = new Map((run?.holes ?? []).map((hole) => [hole.siteId, hole]));
  const index = new Map(phases.map((phase, i) => [phase.id, i]));
  const byPhase = /* @__PURE__ */ new Map();
  const open = /* @__PURE__ */ new Set();
  for (const hole of graph.holes ?? []) {
    open.add(hole.siteId);
    const live = runHoles.get(hole.siteId);
    const waiting = live?.state === "waiting";
    byPhase.set(hole.siteId, {
      siteId: hole.siteId,
      state: waiting ? "waiting" : "open",
      ...hole.tail === true ? { tail: true } : {},
      ...waiting && live.since !== void 0 ? { since: live.since } : {},
      ...waiting && live.prompt !== void 0 ? { prompt: live.prompt } : {}
    });
  }
  const filled = /* @__PURE__ */ new Set();
  for (const hole of runHoles.values()) if (hole.state === "filled") filled.add(hole.siteId);
  for (const phase of phases) {
    if (phase.fill !== void 0)
      for (const id of holeAncestors(phase.fill, parents)) filled.add(id);
    if (isHoleSiteId(phase.id)) filled.add(phase.id);
  }
  for (const step of graph.steps) {
    if (step.fill !== void 0) for (const id of holeAncestors(step.fill, parents)) filled.add(id);
  }
  for (const id of open) filled.delete(id);
  const fills = [];
  const last = phases.length - 1;
  for (const holeId of filled) {
    const live = runHoles.get(holeId);
    const label = labels?.get(holeId);
    const own = index.get(holeId);
    const body = phases.flatMap(
      (phase, i) => phase.fill !== void 0 && fillContains(holeId, phase.fill, parents) ? [i] : []
    );
    if (own !== void 0) {
      byPhase.set(holeId, {
        siteId: holeId,
        state: "filled",
        // 站在表末的留白就是脚本的尾巴：补全后仍留 40px，头才放得下。
        ...own === last && body.length === 0 ? { tail: true } : {},
        ...live?.filledAt === void 0 ? {} : { filledAt: live.filledAt },
        ...live?.filledBy === void 0 ? {} : { filledBy: live.filledBy }
      });
    }
    if (body.length === 0) continue;
    const from = own !== void 0 && own === Math.min(...body) - 1 ? own : Math.min(...body);
    fills.push({
      holeId,
      name: live?.name ?? label?.name ?? holeId,
      from,
      to: Math.max(...body),
      ...live?.filledAt === void 0 ? {} : { filledAt: live.filledAt }
    });
  }
  const depth = (id) => holeAncestors(id, parents).length;
  fills.sort(
    (left, right) => left.from - right.from || right.to - left.to || depth(left.holeId) - depth(right.holeId)
  );
  return { byPhase, fills, parents };
}
function tailStubOf(stations) {
  const hole = stations[stations.length - 1]?.hole;
  if (hole === void 0 || hole.tail !== true) return void 0;
  return hole.state === "filled" ? "filled" : "open";
}
function railTouchesHole(stations, rail) {
  const at = (i) => {
    const state = stations[i]?.hole?.state;
    return state === "open" || state === "waiting";
  };
  return at(rail.from) || at(rail.to);
}
var init_timeline_holes = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-holes.ts"() {
    init_shared_protocol();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-frames.ts
function framePath(box, radius = FRAME_RADIUS) {
  const x0 = box.x0 + 0.5;
  const y0 = box.y0 + 0.5;
  const x1 = box.x1 - 0.5;
  const y1 = box.y1 - 0.5;
  const r2 = Math.max(0, Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2));
  const start = Math.min(Math.max(box.start ?? x0 + r2, x0 + r2), x1 - r2);
  return [
    `M${start},${y0}`,
    `H${x1 - r2}`,
    `Q${x1},${y0} ${x1},${y0 + r2}`,
    `V${y1 - r2}`,
    `Q${x1},${y1} ${x1 - r2},${y1}`,
    `H${x0 + r2}`,
    `Q${x0},${y1} ${x0},${y1 - r2}`,
    `V${y0 + r2}`,
    `Q${x0},${y0} ${x0 + r2},${y0}`,
    `H${start}`
  ].join(" ");
}
function fillMarksOf(stations, fills) {
  const headed = new Set(fills.map((fill) => fill.holeId));
  return stations.flatMap((station, index) => {
    const hole = station.hole;
    if (hole?.state !== "filled" || headed.has(hole.siteId)) return [];
    return [
      {
        holeId: hole.siteId,
        index,
        ...hole.filledAt === void 0 ? {} : { filledAt: hole.filledAt }
      }
    ];
  });
}
function sameStartDepth(fill, fills, parents) {
  return fills.filter(
    (other) => other.holeId !== fill.holeId && other.from === fill.from && fillContains(other.holeId, fill.holeId, parents)
  ).length;
}
function fillDepthOf(holeId, fills, parents) {
  return fills.filter(
    (other) => other.holeId !== holeId && fillContains(other.holeId, holeId, parents)
  ).length;
}
function timelineFrames({
  columnHeight,
  fills,
  height,
  inset,
  layout,
  parents,
  stations,
  width
}) {
  const bottomOf = (from, to) => {
    let tallest = 0;
    for (let i = from; i <= to; i += 1) tallest = Math.max(tallest, columnHeight(i));
    return tallest > 0 ? layout.pillsTop + tallest + FRAME_OUTSET : layout.pillsTop - 4;
  };
  const clamp = (box) => ({
    ...box,
    x0: Math.max(0, box.x0),
    x1: Math.min(width, box.x1),
    y0: Math.max(0, box.y0),
    y1: Math.min(height, box.y1)
  });
  const frames = fills.map((fill) => {
    const k = sameStartDepth(fill, fills, parents) * FRAME_NEST_INSET;
    return {
      holeId: fill.holeId,
      box: clamp({
        x0: stationX(fill.from, inset) - FRAME_OUTSET + k,
        x1: stationX(fill.to, inset) + STATION_WIDTH + FRAME_OUTSET - k,
        y0: HEAD_ROW / 2,
        y1: bottomOf(fill.from, fill.to) - k,
        start: stationX(fill.from, inset) + MARK_X
      }),
      ...fill.filledAt === void 0 ? {} : { filledAt: fill.filledAt }
    };
  });
  for (const mark of fillMarksOf(stations, fills)) {
    const rowY = layout.rowY[stations[mark.index]?.track ?? 0] ?? layout.rowY[0];
    frames.push({
      holeId: mark.holeId,
      box: clamp({
        x0: stationX(mark.index, inset) - FRAME_OUTSET,
        x1: stationX(mark.index, inset) + STATION_WIDTH + FRAME_OUTSET,
        y0: rowY - RAIL_ROW / 2 - 4,
        y1: bottomOf(mark.index, mark.index)
      }),
      ...mark.filledAt === void 0 ? {} : { filledAt: mark.filledAt }
    });
  }
  return frames;
}
function legendGaps(rows) {
  return rows.filter((row) => row.width > 0).map((row) => ({ x: row.left - FRAME_LEGEND_GAP, width: row.width + 2 * FRAME_LEGEND_GAP }));
}
function spineFrameBox({
  bottom,
  depth,
  headed,
  top,
  width
}) {
  const k = depth * FRAME_NEST_INSET;
  return headed ? {
    x0: SPINE_FRAME_LEFT + k,
    x1: width - SPINE_FRAME_RIGHT - k,
    y0: Math.round(top + HEAD_ROW / 2),
    y1: Math.round(bottom + 4),
    start: SPINE_RAIL_X
  } : {
    x0: SPINE_FRAME_LEFT + k,
    x1: width - SPINE_FRAME_RIGHT - k,
    y0: Math.round(top + 2),
    y1: Math.round(bottom - 2)
  };
}
var FRAME_OUTSET, FRAME_NEST_INSET, FRAME_RADIUS, FRAME_LEGEND_GAP, SPINE_FRAME_LEFT, SPINE_FRAME_RIGHT, SPINE_RAIL_X;
var init_timeline_frames = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-frames.ts"() {
    init_timeline_holes();
    init_timeline_geometry();
    FRAME_OUTSET = 8;
    FRAME_NEST_INSET = 4;
    FRAME_RADIUS = 8;
    FRAME_LEGEND_GAP = 4;
    SPINE_FRAME_LEFT = 8;
    SPINE_FRAME_RIGHT = 12;
    SPINE_RAIL_X = 21;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineFills.tsx
function useFreshFills(fills) {
  const compute = () => {
    const now = Date.now();
    return new Set(
      fills.filter((fill) => fill.filledAt !== void 0 && now - fill.filledAt < FILL_FRESH_MS).map((fill) => fill.holeId)
    );
  };
  const [fresh, setFresh] = (0, import_react6.useState)(compute);
  const key = fills.map((fill) => `${fill.holeId}@${fill.filledAt ?? ""}`).join("\0");
  (0, import_react6.useEffect)(() => {
    const next = compute();
    setFresh(next);
    if (next.size === 0) return void 0;
    const now = Date.now();
    const latest = Math.max(
      ...fills.filter((fill) => next.has(fill.holeId)).map((fill) => fill.filledAt ?? now)
    );
    const timer = setTimeout(() => setFresh(/* @__PURE__ */ new Set()), Math.max(0, latest + FILL_FRESH_MS - now));
    return () => clearTimeout(timer);
  }, [key]);
  return fresh;
}
function fillHeadOf(target, inside) {
  if (!(target instanceof Element)) return void 0;
  const owner = target.closest("[data-fill-head]") ?? (inside ? target.querySelector("[data-fill-head]") : null);
  return owner?.dataset.fillHead;
}
function focusVisible(target) {
  if (!(target instanceof Element)) return false;
  try {
    return target.matches(":focus-visible");
  } catch {
    return false;
  }
}
function useFillHeadTarget(enabled) {
  const [hovered, setHovered] = (0, import_react6.useState)(void 0);
  const [focused, setFocused] = (0, import_react6.useState)(void 0);
  const onPointerOver = (0, import_react6.useCallback)((event) => {
    setHovered(fillHeadOf(event.target, false));
  }, []);
  const onPointerLeave = (0, import_react6.useCallback)(() => setHovered(void 0), []);
  const onFocus = (0, import_react6.useCallback)((event) => {
    setFocused(focusVisible(event.target) ? fillHeadOf(event.target, true) : void 0);
  }, []);
  const onBlur = (0, import_react6.useCallback)(() => setFocused(void 0), []);
  return enabled ? { active: hovered ?? focused, handlers: { onBlur, onFocus, onPointerLeave, onPointerOver } } : { active: void 0, handlers: {} };
}
function useRowWidths(key) {
  const rows = (0, import_react6.useRef)(/* @__PURE__ */ new Map());
  const [widths, setWidths] = (0, import_react6.useState)({});
  const measure2 = (0, import_react6.useCallback)(() => {
    const next = {};
    for (const [from, element] of rows.current) next[from] = element.offsetWidth;
    setWidths((previous) => {
      const same = Object.keys(previous).length === Object.keys(next).length && Object.entries(next).every(([from, width]) => previous[Number(from)] === width);
      return same ? previous : next;
    });
  }, []);
  (0, import_react6.useLayoutEffect)(measure2);
  (0, import_react6.useEffect)(() => {
    if (typeof ResizeObserver === "undefined") return void 0;
    const observer = new ResizeObserver(measure2);
    for (const element of rows.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [key, measure2]);
  const refFor = (0, import_react6.useCallback)(
    (from) => (element) => {
      if (element === null) rows.current.delete(from);
      else rows.current.set(from, element);
    },
    []
  );
  return { refFor, widths };
}
function WorkflowTimelineFills({
  active,
  fills,
  frames,
  fresh,
  height,
  inset,
  onOpenFill,
  width
}) {
  const { intl, locale } = useZCodeIntl();
  const maskId = `wf-fill-legend-${(0, import_react6.useId)().replace(/:/gu, "")}`;
  const headRows = /* @__PURE__ */ new Map();
  for (const fill of fills) {
    const row = headRows.get(fill.from);
    if (row === void 0) headRows.set(fill.from, [fill]);
    else row.push(fill);
  }
  const rowLeft = (from) => stationX(from, inset) + MARK_X - 6;
  const { refFor, widths } = useRowWidths([...headRows.keys()].join(","));
  if (frames.length === 0 && fills.length === 0) return null;
  const gaps = legendGaps(
    [...headRows.keys()].map((from) => ({ left: rowLeft(from), width: widths[from] ?? 0 }))
  );
  const renderHead = (fill) => {
    const isFresh = fresh.has(fill.holeId);
    const on = active === fill.holeId;
    const time = fill.filledAt === void 0 ? void 0 : new Date(fill.filledAt).toLocaleTimeString(locale);
    const title = intl.formatMessage(
      {
        id: time === void 0 ? "chat.toolCall.workflow.hole.head.title.untimed" : "chat.toolCall.workflow.hole.head.title"
      },
      { name: fill.name, time: time ?? "" }
    );
    const body = /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(Pen, { "aria-hidden": true, className: "size-3 shrink-0" }),
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { className: "min-w-0 max-w-[300px] truncate text-ui-caption font-medium", children: fill.name })
    ] });
    const className = cn(
      "wf-fill-head flex h-full items-center gap-1.5 whitespace-nowrap rounded-md",
      isFresh ? "wf-land text-warning" : on ? "text-foreground" : "text-foreground-subtle",
      onOpenFill !== void 0 && "cursor-pointer outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
    );
    const shared = {
      className,
      "data-fill-head": fill.holeId,
      "data-fill-on": on ? "true" : void 0,
      "data-testid": "workflow-timeline-fill-head",
      title
    };
    return onOpenFill === void 0 ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("span", { ...shared, children: body }, fill.holeId) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("button", { onClick: () => onOpenFill(fill), type: "button", ...shared, children: body }, fill.holeId);
  };
  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(import_jsx_runtime9.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(
      "svg",
      {
        "aria-hidden": true,
        className: "pointer-events-none absolute left-0 top-0 overflow-visible",
        "data-testid": "workflow-timeline-fill-frames",
        height,
        width,
        children: [
          gaps.length === 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("defs", { children: /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)(
            "mask",
            {
              height: height + 40,
              id: maskId,
              maskUnits: "userSpaceOnUse",
              width: width + 40,
              x: -20,
              y: -20,
              children: [
                /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("rect", { fill: "white", height: height + 40, width: width + 40, x: -20, y: -20 }),
                gaps.map((gap) => /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(
                  "rect",
                  {
                    fill: "black",
                    height: HEAD_ROW,
                    width: gap.width,
                    x: gap.x,
                    y: 0
                  },
                  gap.x
                ))
              ]
            }
          ) }),
          frames.map((frame) => {
            const isFresh = fresh.has(frame.holeId);
            return /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(
              "path",
              {
                className: cn("wf-fill-frame", isFresh && "wf-fill-frame-fresh"),
                d: framePath(frame.box),
                "data-fill-frame": frame.holeId,
                "data-fill-fresh": isFresh ? "true" : void 0,
                "data-fill-on": isFresh || active === frame.holeId ? "true" : void 0,
                "data-testid": "workflow-timeline-fill-frame",
                ...gaps.length === 0 ? {} : { mask: `url(#${maskId})` },
                pathLength: 1
              },
              frame.holeId
            );
          })
        ]
      }
    ),
    [...headRows].map(([from, row]) => (
      // 笔心对准灯心：灯心在站左缘 + MARK_X，笔 12px 宽、左缘再退 6。同起点的第二个头接在前一个之后 12px。
      /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(
        "span",
        {
          className: "absolute flex items-center gap-3",
          "data-testid": "workflow-timeline-fill-heads",
          ref: refFor(from),
          style: { height: HEAD_ROW, left: rowLeft(from), top: 0 },
          children: row.map(renderHead)
        },
        from
      )
    ))
  ] });
}
var import_react6, import_jsx_runtime9, FILL_FRESH_MS;
var init_WorkflowTimelineFills = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineFills.tsx"() {
    init_lucide_react();
    import_react6 = require("react");
    init_utils();
    init_intl();
    init_timeline_frames();
    init_timeline_geometry();
    import_jsx_runtime9 = require("react/jsx-runtime");
    FILL_FRESH_MS = 2e3;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-ledge.ts
function ledgeWidth(count) {
  if (count <= 0) return 0;
  const lamps = Math.min(count, LEDGE_MAX_LAMPS) * LEDGE_PITCH - (LEDGE_PITCH - LEDGE_LAMP);
  return LEDGE_PAD + lamps + (count > LEDGE_MAX_LAMPS ? LEDGE_MORE : 0) + LEDGE_PAD;
}
function foldStations(count, scrollLeft, clientWidth, keep, inset = 0) {
  if (count === 0 || clientWidth <= 0) return NO_FOLD;
  const xs = Array.from({ length: count }, (_, i) => lampX(i, inset) - scrollLeft);
  let left = [];
  let right = [];
  for (let pass = 0; pass < 8; pass += 1) {
    const lw = left.length === 0 ? 0 : ledgeWidth(left.length) + LEDGE_FADE;
    const rw = right.length === 0 ? 0 : ledgeWidth(right.length) + LEDGE_FADE;
    const nextLeft = xs.flatMap((x, i) => x < lw && i !== keep ? [i] : []);
    const nextRight = xs.flatMap(
      (x, i) => x > clientWidth - rw && i !== keep && !nextLeft.includes(i) ? [i] : []
    );
    if (nextLeft.length === left.length && nextRight.length === right.length) break;
    left = nextLeft;
    right = nextRight;
  }
  return left.length === 0 && right.length === 0 ? NO_FOLD : { left, right };
}
function ledgeLamps(indexes, side) {
  const more = Math.max(0, indexes.length - LEDGE_MAX_LAMPS);
  const shown = more === 0 ? [...indexes] : side === "left" ? indexes.slice(more) : indexes.slice(0, LEDGE_MAX_LAMPS);
  return { shown, more };
}
function ledgeStubWidth(fold, side, scrollLeft, clientWidth, inset = 0) {
  const indexes = side === "left" ? fold.left : fold.right;
  if (indexes.length === 0) return 0;
  const inner = ledgeWidth(indexes.length) - LEDGE_PAD;
  let width;
  if (side === "left") {
    const open = indexes[indexes.length - 1] + 1;
    width = lampX(open, inset) - scrollLeft - STUB_MIN - inner;
  } else {
    const open = indexes[0] - 1;
    width = clientWidth - inner - (stationX(open, inset) + STATION_WIDTH - scrollLeft);
  }
  return width < STUB_MIN ? 0 : Math.round(width);
}
function timelineMaskStyle(fold, railBand, edges) {
  if (!edges.left && !edges.right) return void 0;
  const edgeLeft = edges.left ? `transparent 0px, #000 ${LEDGE_FADE}px` : "#000 0px";
  const edgeRight = edges.right ? `#000 calc(100% - ${LEDGE_FADE}px), transparent 100%` : "#000 100%";
  const railLeft = fold.left.length > 0 ? `transparent ${ledgeWidth(fold.left.length) + LEDGE_PAD}px, #000 ${ledgeWidth(fold.left.length) + LEDGE_PAD + LEDGE_FADE}px` : edgeLeft;
  const railRight = fold.right.length > 0 ? `#000 calc(100% - ${ledgeWidth(fold.right.length) + LEDGE_PAD + LEDGE_FADE}px), transparent calc(100% - ${ledgeWidth(fold.right.length) + LEDGE_PAD}px)` : edgeRight;
  const image = `linear-gradient(90deg, ${railLeft}, ${railRight}), linear-gradient(90deg, ${edgeLeft}, ${edgeRight})`;
  const size = `100% ${railBand}px, 100% calc(100% - ${railBand}px)`;
  const position = `0 0, 0 ${railBand}px`;
  return {
    WebkitMaskImage: image,
    WebkitMaskPosition: position,
    WebkitMaskRepeat: "no-repeat, no-repeat",
    WebkitMaskSize: size,
    maskImage: image,
    maskPosition: position,
    maskRepeat: "no-repeat, no-repeat",
    maskSize: size
  };
}
function scrollbarThumb(scrollLeft, clientWidth, scrollWidth) {
  if (clientWidth <= 0 || scrollWidth <= clientWidth) return void 0;
  const width = Math.max(THUMB_MIN, clientWidth * clientWidth / scrollWidth);
  const range = scrollWidth - clientWidth;
  const left = (clientWidth - width) * Math.min(Math.max(scrollLeft, 0), range) / range;
  return { left: Math.round(left), width: Math.round(width) };
}
function flightAfterScroll(flight, scrollLeft) {
  if (flight === void 0) return void 0;
  const distance = Math.abs(scrollLeft - flight.target);
  if (distance <= 1) return void 0;
  if (distance > Math.abs(flight.from - flight.target) + 1) return void 0;
  return scrollLeft === flight.from ? flight : { ...flight, from: scrollLeft };
}
function stationCameraLeft(index, clientWidth, inset = 0) {
  return Math.max(0, stationX(index, inset) - (clientWidth - STATION_WIDTH) / 2);
}
function railKey(from, to) {
  return `${from}>${to}`;
}
var LEDGE_LAMP, LEDGE_PITCH, LEDGE_PAD, LEDGE_FADE, LEDGE_MAX_LAMPS, LEDGE_MORE, STUB_MIN, THUMB_MIN, NO_FOLD;
var init_timeline_ledge = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-ledge.ts"() {
    init_timeline_geometry();
    LEDGE_LAMP = 10;
    LEDGE_PITCH = 16;
    LEDGE_PAD = 8;
    LEDGE_FADE = 40;
    LEDGE_MAX_LAMPS = 3;
    LEDGE_MORE = 26;
    STUB_MIN = 6;
    THUMB_MIN = 24;
    NO_FOLD = { left: [], right: [] };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowHoleParts.tsx
function HoleFillMark({ className, holeId }) {
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
    "span",
    {
      className: cn(
        "inline-flex h-4 shrink-0 items-center rounded-sm bg-tag px-1 text-foreground-subtle transition-colors hover:bg-surface-hover hover:text-foreground",
        className
      ),
      "data-fill-head": holeId,
      "data-testid": "workflow-hole-fill-mark",
      children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(Pen, { "aria-hidden": true, className: "size-2.5" })
    }
  );
}
function HoleWaitingMeta({ hole }) {
  const { intl } = useZCodeIntl();
  if (hole?.state !== "waiting") return null;
  return /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
    "span",
    {
      className: "shrink-0 whitespace-nowrap text-ui-xs text-warning",
      "data-testid": "workflow-hole-waiting",
      children: intl.formatMessage({ id: "chat.toolCall.workflow.hole.waiting" })
    }
  );
}
var import_jsx_runtime10;
var init_WorkflowHoleParts = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowHoleParts.tsx"() {
    init_lucide_react();
    init_utils();
    init_intl();
    import_jsx_runtime10 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowStationMeta.tsx
function StationMeta({ station }) {
  const { intl } = useZCodeIntl();
  const showRounds = station.onLoop && station.rounds > 0;
  if (!showRounds && station.fraction === void 0) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("span", { className: "flex shrink-0 items-center gap-1.5 font-mono text-ui-xs tabular-nums text-foreground-subtlest", children: [
    showRounds ? /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)(
      "span",
      {
        className: "flex items-center gap-1",
        "data-testid": "workflow-timeline-rounds",
        title: intl.formatMessage(
          { id: "chat.toolCall.workflow.timeline.rounds" },
          { count: station.rounds }
        ),
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(Repeat2, { "aria-hidden": true, className: "size-2.5" }),
          station.rounds
        ]
      }
    ) : null,
    showRounds && station.fraction !== void 0 ? /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { "aria-hidden": true, children: "·" }) : null,
    station.fraction === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("span", { className: "text-ui-sm", "data-testid": "workflow-timeline-fraction", children: [
      station.fraction.settled,
      "/",
      station.fraction.observed
    ] })
  ] });
}
var import_jsx_runtime11;
var init_WorkflowStationMeta = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowStationMeta.tsx"() {
    init_lucide_react();
    init_intl();
    import_jsx_runtime11 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/run-status-presentation.ts
var STATUS_DOT, DRAFT_FEEDBACK_DOT, RUN_STATUS_DOT;
var init_run_status_presentation = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/run-status-presentation.ts"() {
    STATUS_DOT = {
      done: "bg-success",
      failed: "bg-destructive ring-2 ring-destructive/30",
      pending: "border-[1.5px] border-foreground-subtlest bg-transparent",
      running: "animate-pulse bg-warning motion-reduce:animate-none"
    };
    DRAFT_FEEDBACK_DOT = {
      open: "border-[1.5px] border-warning bg-transparent",
      settled: STATUS_DOT.pending
    };
    RUN_STATUS_DOT = {
      pending: STATUS_DOT.pending,
      running: STATUS_DOT.running,
      completed: STATUS_DOT.done,
      errored: STATUS_DOT.failed,
      stopped: STATUS_DOT.pending
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineLedge.tsx
function stationLampClass(status, hole) {
  if (hole !== void 0 && hole.state !== "filled") {
    return cn(
      "wf-lamp wf-lamp-hole size-2.5 shrink-0 rounded-full border-[1.5px] border-dashed bg-transparent",
      hole.state === "waiting" ? "wf-lamp-hole-waiting border-warning" : "border-foreground-subtlest"
    );
  }
  const resolved = status ?? "pending";
  return cn(
    "wf-lamp size-2.5 shrink-0 rounded-full",
    STATUS_DOT[resolved],
    resolved === "running" && "wf-lamp-running motion-reduce:animate-none"
  );
}
function prefersReducedMotion2() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function Segment({ rail, width }) {
  if (rail?.kind === "twin") {
    return /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(
      "span",
      {
        "aria-hidden": true,
        className: "relative h-0 shrink-0",
        "data-ledge-ink": rail.ink,
        "data-ledge-twin": "true",
        style: { width },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
            "span",
            {
              className: "absolute inset-x-0 h-0 border-t border-foreground-subtlest",
              style: { top: -1 }
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
            "span",
            {
              className: "absolute inset-x-0 h-0 border-t border-foreground-subtlest",
              style: { top: 1 }
            }
          )
        ]
      }
    );
  }
  return /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
    "span",
    {
      "aria-hidden": true,
      className: cn(
        "h-0 shrink-0 border-t border-foreground-subtlest",
        rail === void 0 && "invisible"
      ),
      "data-ledge-ink": rail?.ink ?? "none",
      style: { width }
    }
  );
}
function WorkflowLedge({
  indexes,
  nameOf,
  onSelect,
  rails,
  side,
  stations,
  stubWidth,
  top
}) {
  const { intl } = useZCodeIntl();
  if (indexes.length === 0) return null;
  const { shown, more } = ledgeLamps(indexes, side);
  const stubRail = side === "left" ? rails.get(railKey(indexes[indexes.length - 1], indexes[indexes.length - 1] + 1)) : rails.get(railKey(indexes[0] - 1, indexes[0]));
  const stub = stubWidth > 0 ? /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(Segment, { rail: stubRail, width: stubWidth }) : null;
  const count = more > 0 ? /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(
    "span",
    {
      className: "shrink-0 text-center font-mono text-ui-2xs text-foreground-subtlest",
      "data-testid": "workflow-timeline-ledge-more",
      style: { width: 26 },
      children: [
        "+",
        more
      ]
    }
  ) : null;
  const lamps = shown.map((index, k) => {
    const station = stations[index];
    const label = `${nameOf(index)} · ${intl.formatMessage({ id: `chat.toolCall.workflow.graph.status.${station.status ?? "pending"}` })}`;
    return /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("span", { className: "flex items-center", children: [
      k > 0 ? /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
        Segment,
        {
          rail: rails.get(railKey(shown[k - 1], index)),
          width: LEDGE_PITCH - LEDGE_LAMP
        }
      ) : null,
      /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
        "button",
        {
          "aria-label": label,
          className: "wf-ledge-lamp relative flex shrink-0 cursor-pointer items-center justify-center rounded-full outline-none before:absolute before:-inset-1 before:content-[''] focus-visible:ring-2 focus-visible:ring-ring/40",
          "data-station-index": index,
          "data-testid": "workflow-timeline-ledge-lamp",
          onClick: () => onSelect(index),
          style: { height: LEDGE_LAMP, width: LEDGE_LAMP },
          title: label,
          type: "button",
          children: /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
            "span",
            {
              "aria-hidden": true,
              className: cn(stationLampClass(station.status, station.hole), "wf-land"),
              "data-lamp": station.status ?? "pending"
            }
          )
        }
      )
    ] }, station.id);
  });
  return /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(
    "div",
    {
      "aria-label": intl.formatMessage(
        { id: `chat.toolCall.workflow.timeline.ledge.${side === "left" ? "earlier" : "later"}` },
        { count: indexes.length }
      ),
      className: cn(
        "wf-ledge pointer-events-auto absolute flex h-6 items-center",
        side === "left" ? "left-0 pl-2" : "right-0 pr-2"
      ),
      "data-testid": `workflow-timeline-ledge-${side}`,
      role: "group",
      style: { top },
      children: [
        side === "left" ? count : stub,
        lamps,
        side === "left" ? stub : count
      ]
    }
  );
}
function stopClick(event) {
  event.stopPropagation();
}
function WorkflowTimelineScrollbar({
  scrollRef,
  viewport
}) {
  const { intl } = useZCodeIntl();
  const [dragging, setDragging] = (0, import_react7.useState)(false);
  const drag = (0, import_react7.useRef)(null);
  const thumb = scrollbarThumb(viewport.scrollLeft, viewport.clientWidth, viewport.scrollWidth);
  if (thumb === void 0) return null;
  const range = viewport.scrollWidth - viewport.clientWidth;
  const ratio = viewport.scrollWidth / viewport.clientWidth;
  const onThumbDown = (event) => {
    event.stopPropagation();
    event.preventDefault();
    drag.current = {
      pointerId: event.pointerId,
      startLeft: viewport.scrollLeft,
      startX: event.clientX
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onThumbMove = (event) => {
    const state = drag.current;
    const element = scrollRef.current;
    if (state === null || element === null || state.pointerId !== event.pointerId) return;
    element.scrollLeft = state.startLeft + (event.clientX - state.startX) * ratio;
  };
  const onThumbUp = (event) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setDragging(false);
  };
  const onTrackDown = (event) => {
    event.stopPropagation();
    const element = scrollRef.current;
    if (element === null) return;
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    const direction = x < thumb.left ? -1 : 1;
    element.scrollBy({
      behavior: prefersReducedMotion2() ? "auto" : "smooth",
      left: direction * viewport.clientWidth
    });
  };
  return /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
    "div",
    {
      "aria-label": intl.formatMessage({ id: "chat.toolCall.workflow.timeline.scrollbar" }),
      "aria-orientation": "horizontal",
      "aria-valuemax": 100,
      "aria-valuemin": 0,
      "aria-valuenow": Math.round(100 * Math.min(viewport.scrollLeft, range) / range),
      className: "wf-sb absolute inset-x-0 bottom-0 h-0.5 cursor-pointer rounded-full bg-border",
      "data-dragging": dragging ? "true" : void 0,
      "data-scrolling": viewport.scrolling ? "true" : void 0,
      "data-testid": "workflow-timeline-scrollbar",
      onClick: stopClick,
      onPointerDown: onTrackDown,
      role: "scrollbar",
      children: /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
        "span",
        {
          className: "wf-sb-thumb absolute inset-y-0 rounded-full bg-foreground-subtlest",
          "data-testid": "workflow-timeline-scrollbar-thumb",
          onPointerDown: onThumbDown,
          onPointerMove: onThumbMove,
          onPointerUp: onThumbUp,
          style: { left: thumb.left, width: thumb.width }
        }
      )
    }
  );
}
var import_react7, import_jsx_runtime12;
var init_WorkflowTimelineLedge = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineLedge.tsx"() {
    import_react7 = require("react");
    init_utils();
    init_run_status_presentation();
    init_intl();
    init_timeline_ledge();
    import_jsx_runtime12 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-fill-growth.ts
function shapeOf(model) {
  const fills = (model.fills ?? []).map((fill) => fill.holeId);
  return {
    key: `${model.stations.map((station) => station.id).join("\0")}${fills.join("\0")}`,
    stations: model.stations.length,
    fills
  };
}
function fillGrowth(previous, model) {
  const grown = (model.fills ?? []).filter((fill) => !previous.fills.includes(fill.holeId));
  const delta = model.stations.length - previous.stations;
  if (grown.length === 0 || delta <= 0) return void 0;
  return { after: Math.max(...grown.map((fill) => fill.to)), shift: delta * STATION_PITCH };
}
function useFillGrowth(model) {
  const shape = shapeOf(model);
  const [seen, setSeen] = (0, import_react8.useState)(shape);
  const [slide, setSlide] = (0, import_react8.useState)(void 0);
  if (seen.key !== shape.key) {
    const growth = fillGrowth(seen, model);
    setSeen(shape);
    if (growth !== void 0) setSlide((current) => ({ ...growth, key: (current?.key ?? 0) + 1 }));
  }
  (0, import_react8.useEffect)(() => {
    if (slide === void 0) return void 0;
    const timer = setTimeout(() => setSlide(void 0), SLIDE_MS);
    return () => clearTimeout(timer);
  }, [slide]);
  return slide;
}
function slideClass(index, slide) {
  return slide !== void 0 && index > slide.after ? "wf-slide" : void 0;
}
function slideStyle(index, slide) {
  return slide !== void 0 && index > slide.after ? { "--wf-slide": `${-slide.shift}px` } : {};
}
var import_react8, SLIDE_MS;
var init_use_fill_growth = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-fill-growth.ts"() {
    import_react8 = require("react");
    init_timeline_geometry();
    SLIDE_MS = 320;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineStation.tsx
function StationHead({
  caret,
  foldClass,
  name,
  onSelect,
  station,
  title
}) {
  const pending = station.status === void 0 || station.status === "pending";
  const hole = station.hole;
  const head = /* @__PURE__ */ (0, import_jsx_runtime13.jsxs)(import_jsx_runtime13.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime13.jsxs)(
      "span",
      {
        className: cn(
          "truncate text-ui-caption font-medium",
          pending ? "text-foreground-subtle" : "text-foreground"
        ),
        children: [
          name,
          caret
        ]
      }
    ),
    hole?.state === "filled" ? /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(HoleFillMark, { holeId: hole.siteId }) : null,
    hole?.state === "waiting" ? /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(HoleWaitingMeta, { hole }) : /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(StationMeta, { station })
  ] });
  return onSelect === void 0 ? /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
    "span",
    {
      className: cn(
        "wf-station flex h-6 min-w-0 shrink items-center gap-2 rounded-md text-left",
        foldClass
      ),
      "data-testid": "workflow-timeline-station-head",
      title,
      children: head
    }
  ) : /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
    "button",
    {
      className: cn(
        "wf-station wf-station-open flex h-6 min-w-0 shrink cursor-pointer items-center gap-2 rounded-md text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
        foldClass
      ),
      onClick: onSelect,
      title,
      type: "button",
      children: head
    }
  );
}
function WorkflowStationRow({
  draft,
  folded,
  fresh,
  fullNames,
  onSelectStation,
  pen,
  rails,
  slide,
  stations,
  tailStub,
  titleOf,
  top,
  width
}) {
  const n = stations.length;
  return /* @__PURE__ */ (0, import_jsx_runtime13.jsx)("div", { className: "absolute left-0 flex", style: { height: RAIL_ROW, top, width }, children: stations.map((station, i) => {
    const rail = rails.get(railKey(i, i + 1));
    const stream = rail?.kind === "stream";
    const full = fullNames[i];
    const name = draft ? full.slice(0, pen.shown[i] ?? 0) : full;
    const penHere = draft && i === n - 1;
    const foldClass = cn("wf-foldable", folded.has(i) && "wf-folded");
    const landing = draft || station.fill !== void 0 && fresh?.has(station.fill) === true;
    const last = i === n - 1;
    return /* @__PURE__ */ (0, import_jsx_runtime13.jsxs)(
      "div",
      {
        className: cn(
          "flex h-6 min-w-0 items-center",
          station.ghost && "wf-ghost",
          slideClass(i, slide)
        ),
        "data-fill": station.fill,
        "data-station-folded": folded.has(i) ? "true" : void 0,
        "data-station-ghost": station.ghost ? "true" : void 0,
        "data-station-hole": station.hole?.state,
        "data-station-status": station.status ?? "pending",
        "data-testid": "workflow-timeline-station",
        style: {
          ...slideStyle(i, slide),
          width: !last ? STATION_PITCH : STATION_WIDTH + (tailStub === void 0 ? 0 : TAIL_STUB)
        },
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
            "span",
            {
              "aria-hidden": true,
              className: cn(
                stationLampClass(station.status, station.hole),
                "mx-3",
                foldClass,
                landing && "wf-land"
              ),
              "data-lamp": station.hole !== void 0 && station.hole.state !== "filled" ? `hole-${station.hole.state}` : station.status ?? "pending"
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
            StationHead,
            {
              caret: penHere ? (
                // 光标跟着笔：写字时稳住，追上流时闪烁。
                /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
                  "span",
                  {
                    "aria-hidden": true,
                    className: cn(
                      "ml-px inline-block h-3 w-px bg-foreground align-[-1px]",
                      pen.idle && "wf-caret"
                    ),
                    "data-pen": pen.idle ? "idle" : "writing",
                    "data-testid": "workflow-timeline-caret"
                  }
                )
              ) : null,
              foldClass,
              name,
              station,
              title: titleOf(station),
              ...onSelectStation === void 0 ? {} : { onSelect: () => onSelectStation(station) }
            }
          ),
          !last ? /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
            "span",
            {
              "aria-hidden": true,
              className: cn(
                "wf-ink relative h-0 flex-1 rounded-full border-t border-foreground-subtlest",
                // 流轨（presentation.md「Stream rails」）：线在正中让出 chevron 的缺口（`::before`
                // 画线、border 透明），至少 42px 宽，三枚两侧各留得下一段线；它从不叠行进的光。
                stream ? "wf-rail-stream min-w-[42px]" : "min-w-3",
                landing && "wf-rail-grow",
                rail === void 0 && "invisible",
                // 触到开着的留白的段是虚线：那里还不是代码（docs/dynamic-workflow/presentation.md）。
                rail?.dashed && "border-dashed",
                // 行进的段照常画底线，再叠一道不动的光（`.wf-rail-march::after`）：朝着灯渐亮。
                !stream && rail?.ink === "march" && "wf-rail-march"
              ),
              "data-rail-dashed": rail?.dashed ? "true" : void 0,
              "data-rail-from": i,
              "data-rail-ink": rail?.ink ?? "none",
              "data-rail-kind": rail?.kind,
              "data-rail-to": i + 1,
              "data-testid": "workflow-timeline-rail",
              style: { marginLeft: 10, marginRight: -6 },
              children: stream ? /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(StreamChevronsBox, { ink: rail.ink, style: { left: "50%", top: -0.5 } }) : null
            }
          ) : tailStub === "open" ? (
            // 尾巴留白：轨道在它之后再跑 40px 并淡出——脚本的结尾还没有写下。
            /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
              "span",
              {
                "aria-hidden": true,
                className: "wf-tail-stub h-0 shrink-0 border-t border-dashed border-foreground-subtlest",
                "data-testid": "workflow-timeline-tail-stub",
                style: { marginLeft: 10, width: TAIL_STUB }
              }
            )
          ) : null
        ]
      },
      station.id
    );
  }) });
}
function WorkflowStationPlatform({
  folded,
  fullNames,
  layout,
  onSelectStation,
  slide,
  stations,
  titleOf
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(import_jsx_runtime13.Fragment, { children: stations.map((station, i) => /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
    "div",
    {
      className: cn(
        "absolute flex h-6 min-w-0 items-center",
        station.ghost && "wf-ghost",
        slideClass(i, slide)
      ),
      "data-fill": station.fill,
      "data-station-folded": folded.has(i) ? "true" : void 0,
      "data-station-hole": station.hole?.state,
      "data-station-status": station.status ?? "pending",
      "data-station-track": station.track,
      "data-testid": "workflow-timeline-station",
      style: {
        ...slideStyle(i, slide),
        left: stationX(i, layout.inset) + CAPTION_X,
        top: layout.capY - PLATFORM_ROW / 2,
        width: STATION_WIDTH - CAPTION_X
      },
      children: /* @__PURE__ */ (0, import_jsx_runtime13.jsx)(
        StationHead,
        {
          caret: null,
          foldClass: cn("wf-foldable", folded.has(i) && "wf-folded"),
          name: fullNames[i],
          station,
          title: titleOf(station),
          ...onSelectStation === void 0 ? {} : { onSelect: () => onSelectStation(station) }
        }
      )
    },
    station.id
  )) });
}
var import_jsx_runtime13;
var init_WorkflowTimelineStation = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineStation.tsx"() {
    init_utils();
    init_timeline_geometry();
    init_timeline_ledge();
    init_WorkflowHoleParts();
    init_WorkflowStationMeta();
    init_WorkflowStreamChevrons();
    init_WorkflowTimelineLedge();
    init_use_fill_growth();
    import_jsx_runtime13 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineTracks.tsx
function timelineRailPieces(model, layout) {
  const { bands, rails, stations } = model;
  const { inset, rowY } = layout;
  const y0 = rowY[0];
  const rowOf = (track) => rowY[track] ?? y0;
  const lx = (i) => lampX(i, inset);
  const forkX = (band) => bandForkX(band, inset);
  const mergeX = (band) => bandMergeX(band, inset);
  const trackOfStation = (i) => stations[i]?.track ?? 0;
  const straight = (x1, x2, y) => ({
    d: `M${x1},${y} H${x2}`,
    end: { x: x2, y },
    start: { x: x1, y }
  });
  const forkPath = (band, track, head) => {
    const xf = forkX(band) - 8 * (track - 1);
    const yt = rowOf(track);
    return {
      d: `M${xf},${y0} Q${xf + 8},${y0} ${xf + 8},${y0 - 8} V${yt + 8} Q${xf + 8},${yt} ${xf + 16},${yt} H${lx(head) - 8}`,
      end: { x: lx(head) - 8, y: yt },
      start: { x: xf, y: y0 }
    };
  };
  const mergePath = (band, track, tail) => {
    const xm = mergeX(band) - 8 * (band.tracks.length - 1 - track);
    const yt = rowOf(track);
    return {
      d: `M${lx(tail) + 8},${yt} H${xm - 8} Q${xm},${yt} ${xm},${yt + 8} V${y0 - 8} Q${xm},${y0} ${xm + 8},${y0}`,
      end: { x: xm + 8, y: y0 },
      start: { x: lx(tail) + 8, y: yt }
    };
  };
  const pieces = [];
  for (const band of bands) {
    const main = band.tracks[0];
    if (band.pred === void 0) {
      const head = main.stations[0];
      pieces.push({
        ...straight(forkX(band) - TAIL, lx(head) - 8, y0),
        ink: main.entry,
        key: `tail:${band.from}`,
        kind: "tail",
        to: head
      });
      band.tracks.forEach((track, t) => {
        if (t === 0) return;
        const first = track.stations[0];
        pieces.push({
          ...forkPath(band, t, first),
          ink: track.entry,
          key: `fork:${band.from}:${t}`,
          kind: "fork",
          to: first
        });
      });
    }
    if (band.join === void 0) {
      const last = main.stations[main.stations.length - 1];
      pieces.push({
        ...straight(lx(last) + 8, mergeX(band) + STUB, y0),
        ink: main.exit,
        key: `stub:${band.to}`,
        kind: "stub",
        from: last
      });
      band.tracks.forEach((track, t) => {
        if (t === 0) return;
        const end = track.stations[track.stations.length - 1];
        pieces.push({
          ...mergePath(band, t, end),
          ink: track.exit,
          key: `merge:${band.to}:${t}`,
          kind: "merge",
          from: end
        });
      });
    }
  }
  for (const rail of rails) {
    if (rail.kind === "twin") continue;
    const ends = { from: rail.from, ink: rail.ink, key: `${rail.from}>${rail.to}`, to: rail.to };
    if (rail.kind === "fork") {
      const band = bandAt(bands, rail.to);
      if (band === void 0) continue;
      pieces.push({ ...ends, ...forkPath(band, trackOfStation(rail.to), rail.to), kind: "fork" });
      continue;
    }
    if (rail.kind === "merge") {
      const band = bandAt(bands, rail.from);
      if (band === void 0) continue;
      pieces.push({
        ...ends,
        ...mergePath(band, trackOfStation(rail.from), rail.from),
        kind: "merge"
      });
      continue;
    }
    const source = bandAt(bands, rail.from);
    const target = bandAt(bands, rail.to);
    if (source !== void 0 && target !== void 0 && source !== target) {
      pieces.push({ ...ends, ...straight(mergeX(source), forkX(target), y0) });
      continue;
    }
    const yt = rowOf(trackOfStation(rail.from));
    const x1 = lx(rail.from) + 8;
    const x2 = lx(rail.to) - 8;
    if (rail.kind === "stream") {
      const mid = (x1 + x2) / 2;
      pieces.push({
        ...ends,
        chevrons: { x: mid, y: yt },
        d: `M${x1},${yt} H${mid - STREAM_GAP / 2} M${mid + STREAM_GAP / 2},${yt} H${x2}`,
        end: { x: x2, y: yt },
        kind: "stream",
        start: { x: x1, y: yt }
      });
      continue;
    }
    pieces.push({ ...ends, ...straight(x1, x2, yt) });
  }
  return pieces;
}
function WorkflowTimelineTracks({
  folded,
  layout,
  model
}) {
  const pieces = timelineRailPieces(model, layout);
  const gradientBase = (0, import_react9.useId)();
  return /* @__PURE__ */ (0, import_jsx_runtime14.jsxs)("g", { children: [
    pieces.map((piece) => /* @__PURE__ */ (0, import_jsx_runtime14.jsxs)(
      "g",
      {
        "data-rail-from": piece.from,
        "data-rail-ink": piece.ink,
        "data-rail-kind": piece.kind,
        "data-rail-to": piece.to,
        "data-testid": "workflow-timeline-rail",
        children: [
          /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(
            "path",
            {
              className: "wf-ink",
              d: piece.d,
              fill: "none",
              stroke: INK_STROKE2[piece.ink],
              strokeWidth: 1
            }
          ),
          piece.chevrons === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(StreamChevrons, { ink: piece.ink, x: piece.chevrons.x, y: piece.chevrons.y }),
          piece.ink === "march" && piece.kind !== "stream" ? /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(
            MarchLight,
            {
              d: piece.d,
              from: piece.start,
              id: `${gradientBase}lit-${piece.key.replace(/[^\w-]/g, "-")}`,
              to: piece.end
            }
          ) : null
        ]
      },
      piece.key
    )),
    model.stations.map(
      (station, i) => station.track === 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(
        "path",
        {
          className: cn("wf-foldable", folded.has(i) && "wf-folded"),
          d: `M${lampX(i, layout.inset)},${(layout.rowY[station.track] ?? layout.rowY[0]) + 7} V${layout.capY - 10}`,
          "data-leader-station": i,
          "data-testid": "workflow-timeline-leader",
          fill: "none",
          stroke: "var(--color-workflow-trace)",
          strokeDasharray: "1 2",
          strokeLinecap: "round",
          strokeWidth: 1
        },
        station.id
      )
    )
  ] });
}
function WorkflowTimelineLamps({
  draft,
  folded,
  layout,
  slide,
  stations
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(import_jsx_runtime14.Fragment, { children: stations.map((station, i) => /* @__PURE__ */ (0, import_jsx_runtime14.jsx)(
    "span",
    {
      "aria-hidden": true,
      className: cn(
        stationLampClass(station.status, station.hole),
        "absolute",
        "wf-foldable",
        folded.has(i) && "wf-folded",
        draft && "wf-land",
        slideClass(i, slide)
      ),
      "data-lamp": station.status ?? "pending",
      "data-lamp-track": station.track,
      style: {
        ...slideStyle(i, slide),
        left: lampX(i, layout.inset) - 5,
        top: (layout.rowY[station.track] ?? layout.rowY[0]) - 5
      }
    },
    station.id
  )) });
}
var import_react9, import_jsx_runtime14, INK_STROKE2;
var init_WorkflowTimelineTracks = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimelineTracks.tsx"() {
    import_react9 = require("react");
    init_utils();
    init_timeline_geometry();
    init_WorkflowMarchLight();
    init_WorkflowStreamChevrons();
    init_WorkflowTimelineLedge();
    init_use_fill_growth();
    import_jsx_runtime14 = require("react/jsx-runtime");
    INK_STROKE2 = {
      faint: "var(--color-workflow-trace)",
      march: "var(--color-workflow-trace-strong)",
      strong: "var(--color-workflow-trace-strong)"
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-timeline-viewport.ts
function measure(element) {
  return {
    clientWidth: element.clientWidth,
    scrollLeft: element.scrollLeft,
    scrollWidth: element.scrollWidth
  };
}
function merge(previous, measured, scrolling = previous.scrolling) {
  return previous.clientWidth === measured.clientWidth && previous.scrollLeft === measured.scrollLeft && previous.scrollWidth === measured.scrollWidth && previous.scrolling === scrolling ? previous : { ...measured, scrolling };
}
function useTimelineViewport(element, contentKey) {
  const [viewport, setViewport] = (0, import_react10.useState)(EMPTY);
  useIsomorphicLayoutEffect(() => {
    if (element === null) return;
    setViewport((previous) => merge(previous, measure(element)));
  }, [element, contentKey]);
  (0, import_react10.useEffect)(() => {
    if (element === null) return;
    let frame;
    let timer;
    const onScroll = () => {
      if (frame !== void 0) return;
      frame = requestAnimationFrame(() => {
        frame = void 0;
        setViewport((previous) => merge(previous, measure(element), true));
        if (timer !== void 0) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = void 0;
          setViewport(
            (previous) => previous.scrolling ? { ...previous, scrolling: false } : previous
          );
        }, SCROLLING_MS);
      });
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    let observer;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        setViewport((previous) => merge(previous, measure(element)));
      });
      observer.observe(element);
      const content = element.firstElementChild;
      if (content !== null) observer.observe(content);
    }
    return () => {
      element.removeEventListener("scroll", onScroll);
      if (frame !== void 0) cancelAnimationFrame(frame);
      if (timer !== void 0) clearTimeout(timer);
      observer?.disconnect();
    };
  }, [element]);
  return viewport;
}
var import_react10, SCROLLING_MS, EMPTY, useIsomorphicLayoutEffect;
var init_use_timeline_viewport = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/use-timeline-viewport.ts"() {
    import_react10 = require("react");
    SCROLLING_MS = 800;
    EMPTY = { clientWidth: 0, scrollLeft: 0, scrollWidth: 0, scrolling: false };
    useIsomorphicLayoutEffect = typeof window === "undefined" ? import_react10.useEffect : import_react10.useLayoutEffect;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimeline.tsx
function stationHeight(station) {
  const roster = stationRosterOf(station, ROSTER_PINS_CARD);
  const n = roster === void 0 ? station.pills.length : roster.pinned.length + 1;
  return n === 0 ? 0 : n * PILL_HEIGHT + (n - 1) * PILL_GAP;
}
function timelineHeight(model) {
  const rows = timelineLayout(model.arcs, model.bands, hasFillHeads(model));
  return rows.pillsTop + Math.max(0, ...model.stations.map(stationHeight)) + 8;
}
function hasFillHeads(model) {
  return (model.fills?.length ?? 0) > 0;
}
function pillName(pill, format) {
  return pill.runtimeName ?? laneDisplayName(pill.lane, format);
}
var import_react11, import_jsx_runtime15, PILL_STAGGER_MS, WorkflowTimeline;
var init_WorkflowTimeline = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowTimeline.tsx"() {
    import_react11 = require("react");
    init_utils();
    init_lane_name();
    init_phase_name();
    init_intl();
    init_roster_model();
    init_use_typewriter();
    init_WorkflowAgentPill();
    init_WorkflowMoreRow();
    init_timeline_geometry();
    init_WorkflowTimelineArcs();
    init_WorkflowTimelineFills();
    init_timeline_frames();
    init_WorkflowTimelineStation();
    init_WorkflowTimelineTracks();
    init_timeline_ledge();
    init_use_timeline_viewport();
    init_use_fill_growth();
    init_WorkflowTimelineLedge();
    init_timeline_geometry();
    import_jsx_runtime15 = require("react/jsx-runtime");
    PILL_STAGGER_MS = 30;
    WorkflowTimeline = (0, import_react11.memo)(function WorkflowTimeline2({
      className,
      model,
      onOpenFill,
      onOpenMore,
      onOpenPill,
      onOpenWorkspace,
      onSelectStation
    }) {
      const { intl } = useZCodeIntl();
      const format = intl.formatMessage.bind(intl);
      const markerId = (0, import_react11.useId)();
      const scrollRef = (0, import_react11.useRef)(null);
      const [scroller, setScroller] = (0, import_react11.useState)(null);
      const attachScroller = (0, import_react11.useCallback)((element) => {
        scrollRef.current = element;
        setScroller(element);
      }, []);
      const [flight, setFlight] = (0, import_react11.useState)(void 0);
      const { arcs } = model;
      const draft = model.draft !== void 0;
      const fullNames = model.stations.map((station) => phaseDisplayName(station.naming, format));
      const pen = useTypewriter(draft ? fullNames : void 0);
      const stations = draft ? model.stations.slice(0, pen.visible) : model.stations;
      const n = stations.length;
      const rails = draft ? model.rails.filter((rail) => rail.to < n) : model.rails;
      const fills = (model.fills ?? []).filter((fill) => fill.to < n);
      const layout = timelineLayout(model.arcs, model.bands, fills.length > 0);
      const { banded, inset, pillsTop } = layout;
      const top = layout.rowY[0] - RAIL_ROW / 2;
      const width = timelineWidth(n, inset, model.tailStub !== void 0);
      const height = timelineHeight(draft ? { ...model, stations } : model);
      const frames = timelineFrames({
        columnHeight: (i) => stationHeight(stations[i]),
        fills,
        height,
        inset,
        layout,
        parents: model.holeParents ?? {},
        stations,
        width
      });
      const fillTarget = useFillHeadTarget(frames.length > 0);
      const fresh = useFreshFills(frames);
      const slide = useFillGrowth(model);
      let pillOrdinal = 0;
      const nextDelay = () => {
        const delay = PILL_STAGGER_MS * pillOrdinal;
        pillOrdinal += 1;
        return delay;
      };
      const railByPair = (0, import_react11.useMemo)(
        () => new Map(rails.map((rail) => [railKey(rail.from, rail.to), rail])),
        [rails]
      );
      const viewport = useTimelineViewport(scroller, width);
      (0, import_react11.useEffect)(() => {
        setFlight((current) => flightAfterScroll(current, viewport.scrollLeft));
      }, [viewport.scrollLeft]);
      const overflow = viewport.clientWidth > 0 && viewport.scrollWidth > viewport.clientWidth;
      const fold = overflow ? foldStations(n, viewport.scrollLeft, viewport.clientWidth, flight?.index, inset) : NO_FOLD;
      const folded = (0, import_react11.useMemo)(() => /* @__PURE__ */ new Set([...fold.left, ...fold.right]), [fold]);
      const mask = overflow ? timelineMaskStyle(fold, pillsTop - 8, {
        left: viewport.scrollLeft > 0,
        right: viewport.scrollLeft < viewport.scrollWidth - viewport.clientWidth - 1
      }) : void 0;
      const scrollTo = (0, import_react11.useCallback)((left) => {
        const element = scrollRef.current;
        if (element === null) return;
        element.scrollTo({ behavior: prefersReducedMotion2() ? "auto" : "smooth", left });
      }, []);
      const selectFolded = (0, import_react11.useCallback)(
        (index) => scrollTo(stationCameraLeft(index, scrollRef.current?.clientWidth ?? 0, inset)),
        [inset, scrollTo]
      );
      const onKeyDown = (0, import_react11.useCallback)(
        (event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const target = event.target;
          if (target.closest("[data-testid='workflow-timeline-station'], .wf-ledge") === null) return;
          const element = scrollRef.current;
          if (element === null || element.scrollWidth <= element.clientWidth) return;
          event.preventDefault();
          scrollTo(element.scrollLeft + (event.key === "ArrowLeft" ? -STATION_PITCH : STATION_PITCH));
        },
        [scrollTo]
      );
      const focusIndex = draft ? n > 0 ? n - 1 : void 0 : model.runningIndex;
      (0, import_react11.useEffect)(() => {
        const element = scrollRef.current;
        if (element === null || focusIndex === void 0) return;
        if (element.scrollWidth <= element.clientWidth) return;
        const left = draft ? Math.max(0, stationX(focusIndex, inset) + STATION_WIDTH - element.clientWidth) : stationCameraLeft(focusIndex, element.clientWidth, inset);
        const target = Math.min(left, element.scrollWidth - element.clientWidth);
        const from = element.scrollLeft;
        setFlight(Math.abs(from - target) <= 1 ? void 0 : { from, index: focusIndex, target });
        element.scrollTo({ behavior: prefersReducedMotion2() ? "auto" : "smooth", left });
      }, [draft, focusIndex, inset]);
      if (n === 0) return null;
      const stationTitleOf = (phaseId) => {
        const station = model.stations.find((candidate) => candidate.id === phaseId);
        return station === void 0 ? phaseId : phaseDisplayName(station.naming, format);
      };
      const stationTitle = (station) => {
        const name = phaseDisplayName(station.naming, format);
        return station.onLoop && station.rounds > 0 ? `${name} · ${intl.formatMessage({ id: "chat.toolCall.workflow.timeline.rounds" }, { count: station.rounds })}` : name;
      };
      const renderPill = (pill) => {
        const enterDelayMs = nextDelay();
        const label = pillName(pill, format);
        const open = onOpenPill !== void 0 && pill.slot !== void 0 ? {
          label: format({ id: "chat.toolCall.workflow.timeline.openAgent" }, { name: label }),
          onOpen: () => onOpenPill(pill),
          testId: "workflow-timeline-pill-open"
        } : onOpenWorkspace !== void 0 && pill.workspace !== void 0 ? {
          label: format(
            { id: "chat.toolCall.workflow.timeline.openScript" },
            { phase: stationTitleOf(pill.workspace.phaseId) }
          ),
          onOpen: () => onOpenWorkspace(pill),
          testId: "workflow-timeline-workspace-open"
        } : void 0;
        return /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
          WorkflowAgentPill,
          {
            enterDelayMs,
            avatarIndex: pill.avatarIndex,
            laneClass: pill.laneClass,
            name: label,
            status: pill.status,
            ...open === void 0 ? {} : { open }
          },
          pill.key
        );
      };
      const ledgeProps = {
        nameOf: (index) => fullNames[index],
        onSelect: selectFolded,
        rails: railByPair,
        stations,
        top
      };
      return /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
        "div",
        {
          className: cn("wf-motion wf-timeline min-w-0", className),
          "data-testid": "workflow-timeline",
          onKeyDown,
          ...fillTarget.handlers,
          children: /* @__PURE__ */ (0, import_jsx_runtime15.jsxs)("div", { className: "relative", children: [
            /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
              "div",
              {
                className: "wf-scroller overflow-x-auto overflow-y-hidden",
                "data-testid": "workflow-timeline-scroller",
                "data-timeline-fade": fold.left.length > 0 && fold.right.length > 0 ? "both" : fold.left.length > 0 ? "left" : fold.right.length > 0 ? "right" : void 0,
                ref: attachScroller,
                style: mask,
                children: /* @__PURE__ */ (0, import_jsx_runtime15.jsxs)("div", { className: "relative", style: { height, width }, children: [
                  /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                    WorkflowTimelineFills,
                    {
                      active: fillTarget.active,
                      fills,
                      frames,
                      fresh,
                      height,
                      inset,
                      width,
                      ...onOpenFill === void 0 ? {} : { onOpenFill }
                    }
                  ),
                  /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                    WorkflowTimelineArcs,
                    {
                      arcs,
                      bands: model.bands,
                      height,
                      layout,
                      markerId,
                      stations: model.stations,
                      width,
                      children: banded ? /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                        WorkflowTimelineTracks,
                        {
                          folded,
                          layout,
                          model: { bands: model.bands, rails, stations }
                        }
                      ) : null
                    }
                  ),
                  banded ? /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                    WorkflowTimelineLamps,
                    {
                      draft,
                      folded,
                      layout,
                      stations,
                      ...slide === void 0 ? {} : { slide }
                    }
                  ) : null,
                  banded ? /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                    WorkflowStationPlatform,
                    {
                      folded,
                      fullNames,
                      layout,
                      stations,
                      titleOf: stationTitle,
                      ...slide === void 0 ? {} : { slide },
                      ...onSelectStation === void 0 ? {} : { onSelectStation }
                    }
                  ) : /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                    WorkflowStationRow,
                    {
                      draft,
                      folded,
                      fresh,
                      fullNames,
                      pen,
                      rails: railByPair,
                      stations,
                      titleOf: stationTitle,
                      top,
                      width,
                      ...slide === void 0 ? {} : { slide },
                      ...model.tailStub === void 0 ? {} : { tailStub: model.tailStub },
                      ...onSelectStation === void 0 ? {} : { onSelectStation }
                    }
                  ),
                  stations.map((station, i) => {
                    const roster = stationRosterOf(station, ROSTER_PINS_CARD);
                    if (station.pills.length === 0 && roster === void 0) return null;
                    return /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                      "div",
                      {
                        className: cn(
                          "absolute flex flex-col",
                          station.ghost && "wf-ghost",
                          slideClass(i, slide)
                        ),
                        "data-fill": station.fill,
                        "data-station-roster": roster === void 0 ? void 0 : "true",
                        "data-testid": "workflow-timeline-pills",
                        style: {
                          ...slideStyle(i, slide),
                          gap: PILL_GAP,
                          left: stationX(i, inset),
                          top: pillsTop,
                          width: STATION_WIDTH
                        },
                        children: roster === void 0 ? station.pills.map(renderPill) : (
                          // 名册站：钉住的五枚沿用药丸的接线，之后一行
                          // 「还有 n 个」——点它开 run 详情、落到这一站（`onOpenMore`，自己的门）。
                          /* @__PURE__ */ (0, import_jsx_runtime15.jsxs)(import_jsx_runtime15.Fragment, { children: [
                            roster.pinned.map(renderPill),
                            /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
                              WorkflowMoreRow,
                              {
                                enterDelayMs: nextDelay(),
                                more: rosterMore(roster),
                                ...onOpenMore === void 0 ? {} : { onOpen: () => onOpenMore(station) }
                              }
                            )
                          ] })
                        )
                      },
                      station.id
                    );
                  })
                ] })
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
              WorkflowLedge,
              {
                indexes: fold.left,
                side: "left",
                stubWidth: ledgeStubWidth(fold, "left", viewport.scrollLeft, viewport.clientWidth, inset),
                ...ledgeProps
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(
              WorkflowLedge,
              {
                indexes: fold.right,
                side: "right",
                stubWidth: ledgeStubWidth(
                  fold,
                  "right",
                  viewport.scrollLeft,
                  viewport.clientWidth,
                  inset
                ),
                ...ledgeProps
              }
            ),
            overflow ? /* @__PURE__ */ (0, import_jsx_runtime15.jsx)(WorkflowTimelineScrollbar, { scrollRef, viewport }) : null
          ] })
        }
      );
    });
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowRoll.tsx
function GroupIcon({ status }) {
  if (status === "done") return /* @__PURE__ */ (0, import_jsx_runtime16.jsx)(CircleCheck, { "aria-hidden": true, className: "size-2.5" });
  if (status === "running") {
    return /* @__PURE__ */ (0, import_jsx_runtime16.jsx)(LoaderCircle, { "aria-hidden": true, className: "size-2.5 animate-spin motion-reduce:animate-none" });
  }
  if (status === "failed") return /* @__PURE__ */ (0, import_jsx_runtime16.jsx)(CircleX, { "aria-hidden": true, className: "size-2.5" });
  return /* @__PURE__ */ (0, import_jsx_runtime16.jsx)("span", { "aria-hidden": true, className: "size-2 rounded-full border-[1.5px] border-current" });
}
function WorkflowRoll({
  groups,
  renderRow,
  unlisted = 0
}) {
  const { intl } = useZCodeIntl();
  let index = 0;
  return /* @__PURE__ */ (0, import_jsx_runtime16.jsxs)("div", { className: "wf-unfold grid grid-cols-2 gap-x-2 pt-0.5", "data-testid": "workflow-roster-roll", children: [
    groups.map((group) => {
      const label = intl.formatMessage(
        { id: `chat.toolCall.workflow.timeline.roster.${group.status}` },
        { count: group.pills.length }
      );
      const split = /^(\d+)(.*)$/.exec(label);
      return /* @__PURE__ */ (0, import_jsx_runtime16.jsxs)(import_react12.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime16.jsxs)(
          "div",
          {
            "aria-level": 4,
            className: cn(
              "col-span-2 mt-1 flex h-[22px] items-center gap-[5px] pl-1 font-mono text-ui-xs leading-none tabular-nums first:mt-0",
              GROUP_TONE[group.status]
            ),
            "data-roll-group": group.status,
            "data-testid": "workflow-roll-heading",
            role: "heading",
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime16.jsx)(GroupIcon, { status: group.status }),
              split === null ? /* @__PURE__ */ (0, import_jsx_runtime16.jsx)("span", { children: label }) : /* @__PURE__ */ (0, import_jsx_runtime16.jsxs)(import_jsx_runtime16.Fragment, { children: [
                /* @__PURE__ */ (0, import_jsx_runtime16.jsx)("span", { className: "font-medium", children: split[1] }),
                /* @__PURE__ */ (0, import_jsx_runtime16.jsx)("span", { children: split[2].trim() })
              ] }),
              /* @__PURE__ */ (0, import_jsx_runtime16.jsx)("span", { "aria-hidden": true, className: "ml-[3px] h-px flex-1 bg-border" })
            ]
          }
        ),
        group.pills.map(
          (pill) => renderRow(pill, Math.min(ROW_STAGGER_MS * index++, ROW_STAGGER_CAP_MS))
        )
      ] }, group.status);
    }),
    unlisted <= 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime16.jsx)(
      "p",
      {
        className: "col-span-2 mt-1.5 min-w-0 text-ui-xs text-foreground-subtlest",
        "data-testid": "workflow-roll-unlisted",
        children: intl.formatMessage(
          {
            id: unlisted === 1 ? "chat.toolCall.workflow.timeline.roster.unlisted.one" : "chat.toolCall.workflow.timeline.roster.unlisted.many"
          },
          { count: unlisted }
        )
      }
    )
  ] });
}
var import_react12, import_jsx_runtime16, ROW_STAGGER_MS, ROW_STAGGER_CAP_MS, GROUP_TONE;
var init_WorkflowRoll = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/WorkflowRoll.tsx"() {
    import_react12 = require("react");
    init_lucide_react();
    init_utils();
    init_intl();
    import_jsx_runtime16 = require("react/jsx-runtime");
    ROW_STAGGER_MS = 8;
    ROW_STAGGER_CAP_MS = 400;
    GROUP_TONE = {
      done: "text-success",
      failed: "text-destructive",
      pending: "text-foreground-subtlest",
      running: "text-warning"
    };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/workflowRunQuestions.ts
function workflowRunQuestionWaitedLabel(askedAt, now, formatMessage) {
  if (askedAt === void 0 || !Number.isFinite(askedAt)) return void 0;
  const elapsed = now - askedAt;
  if (elapsed < WAITED_MINUTE_MS) return formatMessage({ id: "sidePane.time.justNow" });
  if (elapsed < WAITED_HOUR_MS) {
    return formatMessage(
      { id: "sidePane.time.minutesAgo" },
      { count: String(Math.floor(elapsed / WAITED_MINUTE_MS)) }
    );
  }
  if (elapsed < WAITED_DAY_MS) {
    return formatMessage(
      { id: "sidePane.time.hoursAgo" },
      { count: String(Math.floor(elapsed / WAITED_HOUR_MS)) }
    );
  }
  return formatMessage(
    { id: "sidePane.time.daysAgo" },
    { count: String(Math.floor(elapsed / WAITED_DAY_MS)) }
  );
}
var WAITED_MINUTE_MS, WAITED_HOUR_MS, WAITED_DAY_MS;
var init_workflowRunQuestions = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/workflowRunQuestions.ts"() {
    WAITED_MINUTE_MS = 6e4;
    WAITED_HOUR_MS = 60 * WAITED_MINUTE_MS;
    WAITED_DAY_MS = 24 * WAITED_HOUR_MS;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunQuestionRow.tsx
function WorkflowRunQuestionRow({
  className,
  now,
  question,
  showAsker = false
}) {
  const { intl } = useZCodeIntl();
  const waited = workflowRunQuestionWaitedLabel(
    question.askedAt,
    now,
    (descriptor, values) => intl.formatMessage(descriptor, values)
  );
  return /* @__PURE__ */ (0, import_jsx_runtime17.jsxs)(
    "div",
    {
      className: cn(
        "mt-1 flex min-w-0 items-start gap-2 rounded-lg bg-[var(--color-interaction-confirmation-surface)] px-2 py-1.5 text-ui-sm text-[var(--color-interaction-confirmation-foreground)]",
        className
      ),
      "data-qid": question.qid,
      "data-testid": "workflow-run-question",
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime17.jsx)(MessageCircleQuestionMark, { "aria-hidden": true, className: "mt-0.5 size-3.5 shrink-0" }),
        /* @__PURE__ */ (0, import_jsx_runtime17.jsxs)("div", { className: "min-w-0 flex-1", children: [
          showAsker ? /* @__PURE__ */ (0, import_jsx_runtime17.jsx)("span", { className: "mr-2 font-mono text-ui-xs font-medium", children: question.actorName ?? (question.actorSiteId === void 0 ? intl.formatMessage({ id: "chat.toolCall.workflow.graph.lane.anonymous" }) : `${question.actorSiteId}@${question.actorOrdinal}`) }) : null,
          /* @__PURE__ */ (0, import_jsx_runtime17.jsx)("span", { className: "whitespace-pre-wrap break-words", children: question.question }),
          question.context === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime17.jsx)(
            "p",
            {
              className: "mt-0.5 whitespace-pre-wrap break-words text-ui-xs opacity-80",
              "data-testid": "workflow-run-question-context",
              children: question.context
            }
          )
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime17.jsxs)("span", { className: "flex shrink-0 items-baseline gap-2 font-mono text-ui-xs", children: [
          waited === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime17.jsx)("span", { "data-testid": "workflow-run-question-waited", children: waited }),
          /* @__PURE__ */ (0, import_jsx_runtime17.jsx)("span", { className: "opacity-70", children: question.qid })
        ] })
      ]
    }
  );
}
var import_jsx_runtime17;
var init_WorkflowRunQuestionRow = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunQuestionRow.tsx"() {
    init_lucide_react();
    init_utils();
    init_intl();
    init_workflowRunQuestions();
    import_jsx_runtime17 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/chat-input-toolbar/thoughtLevelLabels.ts
function thoughtLevelLabelId(value) {
  const normalized = value.trim().toLowerCase();
  return Object.hasOwn(THOUGHT_LEVEL_LABEL_IDS, normalized) ? THOUGHT_LEVEL_LABEL_IDS[normalized] : void 0;
}
var THOUGHT_LEVEL_LABEL_IDS;
var init_thoughtLevelLabels = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/chat-input-toolbar/thoughtLevelLabels.ts"() {
    THOUGHT_LEVEL_LABEL_IDS = {
      disabled: "chat.toolbar.thoughtLevel.value.off",
      false: "chat.toolbar.thoughtLevel.value.off",
      no: "chat.toolbar.thoughtLevel.value.off",
      none: "chat.toolbar.thoughtLevel.value.off",
      nothink: "chat.toolbar.thoughtLevel.value.off",
      "no-think": "chat.toolbar.thoughtLevel.value.off",
      no_think: "chat.toolbar.thoughtLevel.value.off",
      off: "chat.toolbar.thoughtLevel.value.off",
      enable: "chat.toolbar.thoughtLevel.value.on",
      enabled: "chat.toolbar.thoughtLevel.value.on",
      on: "chat.toolbar.thoughtLevel.value.on",
      true: "chat.toolbar.thoughtLevel.value.on",
      low: "chat.toolbar.thoughtLevel.value.low",
      minimal: "chat.toolbar.thoughtLevel.value.minimal",
      medium: "chat.toolbar.thoughtLevel.value.medium",
      high: "chat.toolbar.thoughtLevel.value.high",
      "extra-high": "chat.toolbar.thoughtLevel.value.xhigh",
      extra_high: "chat.toolbar.thoughtLevel.value.xhigh",
      xhigh: "chat.toolbar.thoughtLevel.value.xhigh",
      max: "chat.toolbar.thoughtLevel.value.max",
      ultra: "chat.toolbar.thoughtLevel.value.ultra"
    };
  }
});

// ../../components/local-console/ui/workflow-zcode/session-projection.ts
function parseModelPickerValue(value) {
  const raw = String(value || "");
  const [head, reasoningLevel] = raw.split("$");
  const slash = head.indexOf("/");
  if (slash < 0) return { modelId: head || void 0, ...reasoningLevel ? { reasoningLevel } : {} };
  return {
    providerId: head.slice(0, slash) || void 0,
    modelId: head.slice(slash + 1) || void 0,
    ...reasoningLevel ? { reasoningLevel } : {}
  };
}
var init_session_projection = __esm({
  "../../components/local-console/ui/workflow-zcode/session-projection.ts"() {
  }
});

// ../../components/local-console/ui/workflow-zcode/model-trigger.ts
function formatProviderModelLabel(providerId, providerName, modelName) {
  const name = String(modelName || "");
  const provider = String(providerName || "").trim();
  if (!provider) return name;
  if (providerId && /^(zai|bigmodel)[-_]/i.test(providerId)) return name;
  return `${provider}/${name}`;
}
var init_model_trigger = __esm({
  "../../components/local-console/ui/workflow-zcode/model-trigger.ts"() {
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/subagent-model-label.ts
function fallbackName(canonical) {
  const separatorIndex = canonical.indexOf("/");
  const rest = separatorIndex > 0 ? canonical.slice(separatorIndex + 1) : canonical;
  const levelIndex = rest.indexOf("$");
  const name = levelIndex > 0 ? rest.slice(0, levelIndex) : rest;
  return name.length > 0 ? name : canonical;
}
function describeWorkflowSubagentModel(canonical, deps) {
  const trimmed = canonical.trim();
  let parsed;
  try {
    parsed = parseModelPickerValue(trimmed);
  } catch {
    parsed = void 0;
  }
  if (parsed === void 0) {
    return { canonical: trimmed, name: fallbackName(trimmed) };
  }
  const resolvedName = deps.providerName?.(parsed.providerId)?.trim();
  const providerName = resolvedName === void 0 || resolvedName === parsed.providerId ? void 0 : resolvedName;
  const name = formatProviderModelLabel(parsed.providerId, providerName, parsed.modelId);
  const rawLevel = parsed.options?.reasoningLevel;
  if (rawLevel === void 0) {
    return { canonical: trimmed, name };
  }
  const labelId = thoughtLevelLabelId(rawLevel);
  return {
    canonical: trimmed,
    level: labelId === void 0 ? rawLevel : deps.formatMessage({ id: labelId }),
    name
  };
}
function workflowActorModelLabels(actors, deps) {
  const labels = /* @__PURE__ */ new Map();
  for (const actor of actors ?? []) {
    if (actor.model === void 0) continue;
    const label = describeWorkflowSubagentModel(actor.model, deps);
    labels.set(`${actor.siteId}@${actor.ordinal}`, {
      name: label.name,
      canonical: label.canonical
    });
  }
  return labels;
}
var init_subagent_model_label = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/subagent-model-label.ts"() {
    init_thoughtLevelLabels();
    init_session_projection();
    init_model_trigger();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/workflowRunSpine.ts
function spineLayout(model) {
  const { bands, rails, stations } = model;
  const widest = Math.max(1, ...bands.map((band) => band.tracks.length));
  const pitch = widest - 1 <= WIDE_PITCH_BRANCHES ? 12 : 8;
  const bandAt2 = (i) => bands.find((band) => band.from <= i && i <= band.to);
  const plain = rails.filter((rail) => rail.kind === void 0 || rail.kind === "stream");
  const railOf = (from, to) => plain.find((rail) => rail.from === from && rail.to === to);
  const plainInk = (from, to) => railOf(from, to)?.ink ?? "faint";
  const streamMark = (from, to) => railOf(from, to)?.kind === "stream" ? { stream: true } : {};
  const sections = stations.map((_, i) => {
    const band = bandAt2(i);
    if (band === void 0) {
      const pieces2 = [];
      const above = plain.find((rail) => rail.to === i);
      const below = plain.find((rail) => rail.from === i);
      if (above !== void 0)
        pieces2.push({ ink: above.ink, position: "above", ...streamMark(above.from, i), track: 0 });
      if (below !== void 0)
        pieces2.push({ ink: below.ink, position: "below", ...streamMark(i, below.to), track: 0 });
      return { rails: pieces2 };
    }
    const pieces = [];
    band.tracks.forEach((track, t) => {
      const members = track.stations;
      const at = members.indexOf(i);
      if (at >= 0) {
        const previous = members[at - 1];
        const next = members[at + 1];
        pieces.push({
          ink: previous === void 0 ? track.entry : plainInk(previous, i),
          position: "above",
          ...previous === void 0 ? {} : streamMark(previous, i),
          track: t
        });
        pieces.push({
          ink: next === void 0 ? track.exit : plainInk(i, next),
          position: "below",
          ...next === void 0 ? {} : streamMark(i, next),
          track: t
        });
        return;
      }
      const before = members.filter((member) => member < i).pop();
      const after = members.find((member) => member > i);
      const ink = before === void 0 ? track.entry : after === void 0 ? track.exit : plainInk(before, after);
      pieces.push({ ink, position: "full", track: t });
    });
    return { rails: pieces };
  });
  for (const band of bands) {
    const main = band.tracks[0];
    const branches = (end) => band.tracks.slice(1).map((track, k) => ({ ink: track[end], track: k + 1 }));
    sections[band.from].fork = {
      branches: branches("entry"),
      main: main.entry,
      ...band.pred === void 0 ? { open: true } : {}
    };
    sections[band.to].merge = {
      branches: branches("exit"),
      main: main.exit,
      ...band.join === void 0 ? { open: true } : {}
    };
  }
  return { gutter: pitch * (widest - 1), pitch, sections };
}
var SPINE_JOINT_PX, SPINE_TRACK_X, WIDE_PITCH_BRANCHES;
var init_workflowRunSpine = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/workflowRunSpine.ts"() {
    SPINE_JOINT_PX = 16;
    SPINE_TRACK_X = 21;
    WIDE_PITCH_BRANCHES = 4;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunSpineParts.tsx
function SpineRail({
  ink,
  overhang,
  pitch,
  position,
  stream,
  track = 0
}) {
  const x = SPINE_TRACK_X + pitch * track;
  const style = {};
  const lit = ink === "march" && stream !== true;
  if (track > 0) style.left = lit ? x - 0.75 : x - 0.5;
  if (stream === true && position === "below") style.bottom = SPINE_STREAM_GAP_PX;
  if (stream === true && position === "above") {
    style.top = SPINE_STREAM_GAP_PX;
    style.height = 12 - SPINE_STREAM_GAP_PX;
  }
  if (overhang !== void 0) {
    style.top = overhang === "top" ? -SPINE_STUB_PX : 0;
    style.bottom = overhang === "bottom" ? -SPINE_STUB_PX : 0;
  }
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
    "span",
    {
      "aria-hidden": true,
      className: cn(
        "wf-ink absolute rounded-full",
        lit ? "left-[20.25px] w-[1.5px]" : "left-[20.5px] w-px",
        position === "above" ? "top-0 h-3" : position === "below" ? "bottom-0 top-6" : "inset-y-0",
        !lit && "bg-foreground-subtlest",
        lit && "wf-spine-march"
      ),
      "data-rail-ink": ink,
      "data-rail-kind": stream === true ? "stream" : void 0,
      "data-rail-position": position,
      "data-rail-track": track,
      "data-testid": "workflow-run-spine-rail",
      style: Object.keys(style).length === 0 ? void 0 : style
    }
  );
}
function SpinePieces({ pitch, section }) {
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)(import_jsx_runtime18.Fragment, { children: [
    section.rails.map((rail) => /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(SpineRail, { pitch, ...rail }, `${rail.track}:${rail.position}`)),
    section.rails.map(
      (rail) => rail.stream === true && rail.position === "below" ? /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
        StreamChevronsBox,
        {
          count: 2,
          direction: "down",
          ink: rail.ink,
          style: { left: SPINE_TRACK_X + pitch * rail.track, top: "100%", zIndex: 1 }
        },
        `stream:${rail.track}`
      ) : null
    )
  ] });
}
function SpineJointRow({
  joint,
  kind,
  pitch
}) {
  const lightBase = (0, import_react13.useId)();
  if (joint === void 0) return null;
  const main = SPINE_TRACK_X - 0.5;
  const r2 = Math.min(6, pitch / 2);
  const bus = SPINE_JOINT_PX / 2;
  const curves = joint.branches.map((branch) => {
    const x = main + pitch * branch.track;
    const d = kind === "fork" ? `M${main},0 V${bus - r2} Q${main},${bus} ${main + r2},${bus} H${x - r2} Q${x},${bus} ${x},${bus + r2} V${SPINE_JOINT_PX}` : `M${x},0 V${bus - r2} Q${x},${bus} ${x - r2},${bus} H${main + r2} Q${main},${bus} ${main},${bus + r2} V${SPINE_JOINT_PX}`;
    const from = kind === "fork" ? { x: main, y: 0 } : { x, y: 0 };
    const to = kind === "fork" ? { x, y: SPINE_JOINT_PX } : { x: main, y: SPINE_JOINT_PX };
    return { ...branch, d, from, to };
  });
  const width = main + pitch * Math.max(1, ...joint.branches.map((branch) => branch.track)) + 8;
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)(
    "div",
    {
      "aria-hidden": true,
      className: "relative shrink-0",
      "data-joint-kind": kind,
      "data-joint-open": joint.open === true ? "true" : void 0,
      "data-testid": "workflow-run-spine-joint",
      style: { height: SPINE_JOINT_PX },
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
          SpineRail,
          {
            ink: joint.main,
            pitch,
            position: "full",
            ...joint.open === true ? { overhang: kind === "fork" ? "top" : "bottom" } : {}
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)(
          "svg",
          {
            className: "absolute left-0 top-0 overflow-visible",
            height: SPINE_JOINT_PX,
            viewBox: `0 0 ${width} ${SPINE_JOINT_PX}`,
            width,
            children: [
              curves.map((curve) => /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
                "g",
                {
                  "data-curve-ink": curve.ink,
                  "data-curve-track": curve.track,
                  "data-testid": `workflow-run-spine-${kind}`,
                  children: /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
                    "path",
                    {
                      className: "wf-ink",
                      d: curve.d,
                      fill: "none",
                      stroke: "var(--color-foreground-subtlest)",
                      strokeLinecap: "round",
                      strokeWidth: 1
                    }
                  )
                },
                curve.track
              )),
              curves.map(
                (curve) => curve.ink === "march" ? /* @__PURE__ */ (0, import_jsx_runtime18.jsx)("g", { "data-testid": `workflow-run-spine-${kind}-lit`, children: /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
                  MarchLight,
                  {
                    d: curve.d,
                    from: curve.from,
                    id: `${lightBase}lit-${curve.track}`,
                    to: curve.to
                  }
                ) }, `lit:${curve.track}`) : null
              )
            ]
          }
        )
      ]
    }
  );
}
function SpineLamp({
  pitch,
  status,
  track = 0
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
    "span",
    {
      "aria-hidden": true,
      className: cn(
        "wf-lamp absolute left-4 top-[13px] size-2.5 rounded-full",
        STATUS_DOT[status],
        status === "pending" && "bg-background",
        status === "running" && "wf-lamp-running motion-reduce:animate-none"
      ),
      "data-lamp": status,
      "data-testid": "workflow-run-phase-lamp",
      style: track === 0 ? void 0 : { left: 16 + pitch * track }
    }
  );
}
function AvatarCluster({
  pills,
  nameOf
}) {
  if (pills.length === 0) return null;
  const shown = pills.slice(0, CLUSTER_MAX);
  const more = pills.length - shown.length;
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)("span", { className: "flex items-center gap-1", "data-testid": "workflow-run-phase-cluster", children: [
    shown.map((pill) => {
      const tinted = pill.laneClass === "agent";
      const color = tinted ? agentColor(pill.avatarIndex, nameOf(pill)) : void 0;
      return /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
        "span",
        {
          className: cn(
            "contents",
            tinted ? "text-[var(--wf-avatar)]" : "text-foreground-subtle"
          ),
          style: color === void 0 ? void 0 : { ["--wf-avatar"]: color },
          title: nameOf(pill),
          children: /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
            LaneGlyph,
            {
              className: "size-4 shrink-0",
              avatarIndex: pill.avatarIndex,
              laneClass: pill.laneClass,
              name: nameOf(pill),
              status: pill.status
            }
          )
        },
        pill.key
      );
    }),
    more > 0 ? /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)("span", { className: "ml-1 font-mono text-ui-xs tabular-nums text-foreground-subtlest", children: [
      "+",
      more
    ] }) : null
  ] });
}
function Rounds({ station }) {
  const { intl } = useZCodeIntl();
  if (!station.onLoop || station.rounds === 0) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)(
    "span",
    {
      className: "flex items-center gap-[3px]",
      "data-testid": "workflow-run-phase-rounds",
      title: intl.formatMessage(
        { id: "chat.toolCall.workflow.timeline.rounds" },
        { count: station.rounds }
      ),
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(Repeat2, { "aria-hidden": true, className: "size-[11px]" }),
        /* @__PURE__ */ (0, import_jsx_runtime18.jsx)("span", { children: station.rounds })
      ]
    }
  );
}
function SpinePillTrailer({
  counts,
  modelName
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime18.jsxs)(import_jsx_runtime18.Fragment, { children: [
    counts.length === 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime18.jsx)("span", { className: "shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest", children: counts.join(" · ") }),
    modelName === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime18.jsx)(
      "span",
      {
        className: "min-w-0 max-w-[45%] truncate font-mono text-ui-xs text-foreground-subtlest",
        "data-testid": "workflow-run-agent-model",
        children: counts.length === 0 ? modelName : `· ${modelName}`
      }
    )
  ] });
}
function useWorkflowActorModelLabels(actors, providerName) {
  const { intl } = useZCodeIntl();
  return (0, import_react13.useMemo)(
    () => workflowActorModelLabels(actors, {
      formatMessage: intl.formatMessage.bind(intl),
      ...providerName === void 0 ? {} : { providerName }
    }),
    [actors, intl, providerName]
  );
}
var import_react13, import_jsx_runtime18, SPINE_STUB_PX, SPINE_STREAM_GAP_PX, CLUSTER_MAX;
var init_WorkflowRunSpineParts = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunSpineParts.tsx"() {
    import_react13 = require("react");
    init_lucide_react();
    init_utils();
    init_run_status_presentation();
    init_subagent_model_label();
    init_WorkflowAgentPill();
    init_WorkflowMarchLight();
    init_WorkflowStreamChevrons();
    init_workflowRunSpine();
    init_intl();
    import_jsx_runtime18 = require("react/jsx-runtime");
    SPINE_STUB_PX = 4;
    SPINE_STREAM_GAP_PX = 7;
    CLUSTER_MAX = 3;
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/instance-phases.ts
function runHasPhaseVocabulary(run) {
  if (run === void 0) return false;
  return run.actors.some((actor) => actor.phaseName !== void 0) || run.nodes.some((node) => node.phaseName !== void 0);
}
function phasesOf(phaseName, graph, runHasVocabulary) {
  const phases = graph.phases ?? [];
  const all = () => new Set(phases.map((phase) => phase.id));
  if (phaseName === void 0 && !runHasVocabulary) return all();
  const matched = phases.filter(
    (phase) => phaseName === void 0 ? phase.name === void 0 : phaseNameMatches(phase.name, phaseName)
  );
  return matched.length === 0 ? all() : new Set(matched.map((phase) => phase.id));
}
function phaseBinder(graph, run) {
  const vocabulary = runHasPhaseVocabulary(run);
  const ungrouped = (graph.phases ?? []).length === 0;
  const cache = /* @__PURE__ */ new Map();
  const resolve = (phaseName) => {
    const hit = cache.get(phaseName);
    if (hit !== void 0) return hit;
    const phases = phasesOf(phaseName, graph, vocabulary);
    cache.set(phaseName, phases);
    return phases;
  };
  return {
    has: (phaseId, phaseName) => ungrouped || resolve(phaseName).has(phaseId),
    phasesOf: resolve
  };
}
var init_instance_phases = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/instance-phases.ts"() {
    init_phase_name();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/run-status.ts
function statusOfRunNode(node) {
  switch (node.phase) {
    case "executing":
    case "repairing":
    case "nudged":
      return "running";
    case "settled":
      return node.outcome === "failed" || node.outcome === "cancelled" ? "failed" : "done";
    default:
      return "pending";
  }
}
function aggregateRunStatuses(statuses) {
  if (statuses.length === 0) return void 0;
  if (statuses.includes("running")) return "running";
  const queued = statuses.includes("pending");
  const settled = statuses.some((status) => status === "done" || status === "failed");
  if (queued) return settled ? "running" : "pending";
  return statuses.includes("failed") ? "failed" : "done";
}
function workflowRunOverlay(run, graph) {
  if (!run) return { statuses: {}, animatedEdges: false };
  const byStepId = /* @__PURE__ */ new Map();
  const targetsBySiteId = /* @__PURE__ */ new Map();
  for (const step of graph.steps) {
    const instances = [];
    byStepId.set(step.id, instances);
    const target = {
      instances,
      ...step.source === void 0 ? {} : { lane: step.lane },
      ...step.phase === void 0 ? {} : { phase: step.phase }
    };
    const siteId = step.source ?? step.id;
    const targets = targetsBySiteId.get(siteId);
    if (targets === void 0) targetsBySiteId.set(siteId, [target]);
    else targets.push(target);
  }
  const binder = phaseBinder(graph, run);
  for (const node of run.nodes) {
    const targets = targetsBySiteId.get(node.siteId);
    if (targets === void 0) continue;
    const status = statusOfRunNode(node);
    for (const target of targets) {
      const belongsToOtherLane = target.lane !== void 0 && node.actorSiteId !== void 0 && node.actorSiteId !== target.lane;
      if (belongsToOtherLane) continue;
      const belongsToOtherPhase = target.phase !== void 0 && !binder.has(target.phase, node.phaseName);
      if (belongsToOtherPhase) continue;
      target.instances.push(status);
    }
  }
  const statuses = {};
  let anyRunning = false;
  for (const [stepId, instanceStatuses] of byStepId) {
    const status = aggregateRunStatuses(instanceStatuses);
    if (status === void 0) continue;
    statuses[stepId] = status;
    if (status === "running") anyRunning = true;
  }
  return { statuses, animatedEdges: anyRunning };
}
var init_run_status = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/run-status.ts"() {
    init_instance_phases();
    init_types();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-pill-activity.ts
function pillActivity(graph, run, pill) {
  const stepsById = new Map(graph.steps.map((step) => [step.id, step]));
  const statuses = run === void 0 ? {} : workflowRunOverlay(run, graph).statuses;
  let asks = 0;
  let reads = 0;
  let running;
  let done;
  let first;
  for (const id of pill.stepIds) {
    const step = stepsById.get(id);
    if (step === void 0 || step.kind === "hole") continue;
    if (step.kind === "world-read") reads += 1;
    else asks += 1;
    first ??= step.label;
    const status = statuses[id];
    if (status === "running") running ??= step.label;
    else if (status === "done" || status === "failed") done = step.label;
  }
  return { asks, label: running ?? done ?? first ?? "", reads };
}
var init_timeline_pill_activity = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-pill-activity.ts"() {
    init_run_status();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunPhasePills.tsx
function phasePillRenderers({
  actorModels,
  format,
  graph,
  model,
  now,
  onOpenActor,
  onOpenWorkspace,
  questionsByInstance,
  run
}) {
  const pillKey2 = pillInstanceKey;
  const nameOf = (pill) => pill.runtimeName ?? laneDisplayName(pill.lane, format);
  const phaseNameOf3 = (phaseId) => {
    const station = model.stations.find((candidate) => candidate.id === phaseId);
    return station === void 0 ? phaseId : phaseDisplayName(station.naming, format);
  };
  const openActor = (pill) => {
    const slot = pill.slot;
    if (onOpenActor === void 0 || slot === void 0) return;
    const sessionId = pill.instance?.sessionId;
    onOpenActor({
      ordinal: slot.ordinal,
      ...sessionId === void 0 ? {} : { sessionId },
      siteId: slot.siteId,
      status: pill.status === "running" ? "running" : pill.status === "done" || pill.status === "failed" ? "completed" : "waiting",
      ...pill.runtimeName === void 0 ? {} : { name: pill.runtimeName }
    });
  };
  const pillProps = (pill) => {
    const label = nameOf(pill);
    const openable = onOpenActor !== void 0 && pill.slot !== void 0;
    const workspacePhaseId = onOpenWorkspace === void 0 ? void 0 : pill.workspace?.phaseId;
    const open = openable ? {
      data: {
        "data-agent-key": pillKey2(pill) ?? "",
        "data-agent-session-id": pill.instance?.sessionId ?? "",
        "data-agent-status": pill.status ?? "pending"
      },
      label: format({ id: "chat.toolCall.workflow.timeline.openAgent" }, { name: label }),
      onOpen: () => openActor(pill),
      testId: "workflow-run-agent-open"
    } : workspacePhaseId !== void 0 ? {
      data: { "data-phase-id": workspacePhaseId },
      label: format(
        { id: "chat.toolCall.workflow.timeline.openScript" },
        { phase: phaseNameOf3(workspacePhaseId) }
      ),
      onOpen: () => onOpenWorkspace?.(workspacePhaseId),
      testId: "workflow-run-workspace-open"
    } : void 0;
    const actorModel = actorModels.get(pillKey2(pill) ?? "");
    return {
      avatarIndex: pill.avatarIndex,
      laneClass: pill.laneClass,
      name: label,
      status: pill.status,
      title: actorModel === void 0 ? label : `${label}
${actorModel.canonical}`,
      ...open === void 0 ? {} : { open }
    };
  };
  const renderPill = (pill) => {
    const activity = pillActivity(graph, run, pill);
    const key = pillKey2(pill);
    const questions = key === void 0 ? [] : questionsByInstance.get(key) ?? [];
    const counts = [];
    if (activity.asks > 0) {
      counts.push(
        format({ id: "chat.toolCall.workflow.graph.card.tasks" }, { count: activity.asks })
      );
    }
    if (activity.reads > 0) {
      counts.push(
        format({ id: "chat.toolCall.workflow.graph.card.reads" }, { count: activity.reads })
      );
    }
    return /* @__PURE__ */ (0, import_jsx_runtime19.jsxs)("div", { className: "flex min-w-0 flex-col", children: [
      /* @__PURE__ */ (0, import_jsx_runtime19.jsx)(WorkflowAgentPill, { ...pillProps(pill), children: /* @__PURE__ */ (0, import_jsx_runtime19.jsx)(SpinePillTrailer, { counts, modelName: actorModels.get(key ?? "")?.name }) }),
      questions.map((question) => /* @__PURE__ */ (0, import_jsx_runtime19.jsx)(
        WorkflowRunQuestionRow,
        {
          className: "ml-[26px]",
          now,
          question
        },
        question.qid
      ))
    ] }, pill.key);
  };
  return { nameOf, pillProps, renderPill };
}
var import_jsx_runtime19;
var init_WorkflowRunPhasePills = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunPhasePills.tsx"() {
    init_lane_name();
    init_phase_name();
    init_timeline_pill_activity();
    init_roster_model();
    init_WorkflowAgentPill();
    init_WorkflowRunQuestionRow();
    init_WorkflowRunSpineParts();
    import_jsx_runtime19 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunHoleParts.tsx
function SpineHoleLamp({
  hole,
  pitch,
  track = 0
}) {
  return /* @__PURE__ */ (0, import_jsx_runtime20.jsx)(
    "span",
    {
      "aria-hidden": true,
      className: cn(
        "wf-lamp absolute left-4 top-[13px] size-2.5 rounded-full border-[1.5px] border-dashed bg-background",
        hole.state === "waiting" ? "wf-lamp-hole-waiting border-warning" : "border-foreground-subtlest"
      ),
      "data-lamp": `hole-${hole.state}`,
      "data-testid": "workflow-run-phase-lamp",
      style: track === 0 ? void 0 : { left: 16 + pitch * track }
    }
  );
}
function HoleWaitingBody({ hole, now }) {
  const { intl } = useZCodeIntl();
  const waited = workflowRunQuestionWaitedLabel(
    hole.since,
    now,
    (descriptor, values) => intl.formatMessage(descriptor, values)
  );
  return /* @__PURE__ */ (0, import_jsx_runtime20.jsxs)(
    "div",
    {
      className: "flex flex-col gap-1 pb-3 pr-3 text-ui-sm text-foreground-subtle",
      "data-testid": "workflow-run-hole-waiting",
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime20.jsxs)("span", { className: "text-warning", children: [
          intl.formatMessage({ id: "chat.toolCall.workflow.run.hole.waitingFor" }),
          waited === void 0 ? null : ` · ${waited}`
        ] }),
        hole.prompt === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime20.jsx)(
          "p",
          {
            className: "whitespace-pre-wrap break-words text-foreground",
            "data-testid": "workflow-run-hole-prompt",
            children: hole.prompt
          }
        )
      ]
    }
  );
}
function FillHeadingRow({
  fill,
  fresh = false,
  on = false,
  onSelect,
  textColumn
}) {
  const { intl, locale } = useZCodeIntl();
  const time = fill.filledAt === void 0 ? void 0 : new Date(fill.filledAt).toLocaleTimeString(locale);
  const title = intl.formatMessage(
    {
      id: time === void 0 ? "chat.toolCall.workflow.hole.head.title.untimed" : "chat.toolCall.workflow.hole.head.title"
    },
    { name: fill.name, time: time ?? "" }
  );
  const body = /* @__PURE__ */ (0, import_jsx_runtime20.jsxs)(import_jsx_runtime20.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime20.jsx)(
      "span",
      {
        "aria-hidden": true,
        className: "absolute left-[14px] top-[5px] grid size-3.5 place-items-center bg-background",
        children: /* @__PURE__ */ (0, import_jsx_runtime20.jsx)(Pen, { className: "size-3.5" })
      }
    ),
    /* @__PURE__ */ (0, import_jsx_runtime20.jsx)("span", { className: "min-w-0 truncate bg-background pr-1.5 text-ui-sm font-medium", children: fill.name })
  ] });
  const className = cn(
    "wf-fill-head relative flex h-6 w-full items-center gap-1.5 pl-[39px] pr-3 text-left outline-none",
    fresh ? "text-warning" : on ? "text-foreground" : "text-foreground-subtle"
  );
  const shared = {
    className,
    "data-fill-head": fill.holeId,
    "data-fill-heading": fill.holeId,
    "data-fill-on": on ? "true" : void 0,
    "data-testid": "workflow-run-fill-heading",
    style: textColumn,
    title
  };
  return onSelect === void 0 ? /* @__PURE__ */ (0, import_jsx_runtime20.jsx)("div", { ...shared, children: body }) : /* @__PURE__ */ (0, import_jsx_runtime20.jsx)(
    "button",
    {
      ...shared,
      "aria-label": intl.formatMessage(
        { id: "chat.toolCall.workflow.hole.open" },
        { name: fill.name }
      ),
      className: cn(
        className,
        "cursor-pointer hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      ),
      onClick: onSelect,
      type: "button",
      children: body
    }
  );
}
var import_jsx_runtime20;
var init_WorkflowRunHoleParts = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunHoleParts.tsx"() {
    init_lucide_react();
    init_utils();
    init_workflowRunQuestions();
    init_intl();
    import_jsx_runtime20 = require("react/jsx-runtime");
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunFillFrames.tsx
function sectionOf(root, attribute, value) {
  return [...root.querySelectorAll(`[${attribute}]`)].find(
    (element) => element.getAttribute(attribute) === value
  );
}
function useSpineFillFrames(rootRef, model) {
  const fills = model.fills ?? [];
  const marks = fillMarksOf(model.stations, fills);
  const parents = model.holeParents ?? {};
  const fresh = useFreshFills([...fills, ...marks]);
  const [geometry, setGeometry] = (0, import_react14.useState)(EMPTY2);
  const any = fills.length + marks.length > 0;
  const measure2 = () => {
    const root = rootRef.current;
    if (root === null || !any) return;
    const rootTop = root.getBoundingClientRect().top - root.scrollTop;
    const top = (element) => element.getBoundingClientRect().top - rootTop;
    const bottom = (element) => top(element) + element.getBoundingClientRect().height;
    const width = root.clientWidth;
    const boxes = {};
    for (const fill of fills) {
      const heading = sectionOf(root, "data-fill-heading", fill.holeId);
      const last = model.stations[fill.to];
      const section = last === void 0 ? void 0 : sectionOf(root, "data-phase-id", last.id);
      if (heading === void 0 || section === void 0) continue;
      boxes[fill.holeId] = spineFrameBox({
        bottom: bottom(section),
        depth: fillDepthOf(fill.holeId, fills, parents),
        headed: true,
        top: top(heading),
        width
      });
    }
    for (const mark of marks) {
      const station = model.stations[mark.index];
      const section = station === void 0 ? void 0 : sectionOf(root, "data-phase-id", station.id);
      if (section === void 0) continue;
      boxes[mark.holeId] = spineFrameBox({
        bottom: bottom(section),
        depth: fillDepthOf(mark.holeId, fills, parents),
        headed: false,
        top: top(section),
        width
      });
    }
    const next = { boxes, width };
    setGeometry(
      (previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next
    );
  };
  const measureRef = (0, import_react14.useRef)(measure2);
  measureRef.current = measure2;
  (0, import_react14.useLayoutEffect)(() => measureRef.current());
  (0, import_react14.useEffect)(() => {
    const root = rootRef.current;
    if (root === null || !any || typeof ResizeObserver === "undefined") return void 0;
    const observer = new ResizeObserver(() => measureRef.current());
    observer.observe(root);
    for (const child of root.children) if (!(child instanceof SVGElement)) observer.observe(child);
    return () => observer.disconnect();
  }, [any, rootRef]);
  const { active, handlers } = useFillHeadTarget(any);
  if (!any) return { active: void 0, fresh, frames: null, handlers };
  const frames = /* @__PURE__ */ (0, import_jsx_runtime21.jsx)(
    "svg",
    {
      "aria-hidden": true,
      className: "pointer-events-none absolute left-0 top-0 size-px overflow-visible",
      "data-testid": "workflow-run-fill-frames",
      children: [...fills, ...marks].map(({ holeId }) => {
        const box = geometry.boxes[holeId];
        const isFresh = fresh.has(holeId);
        return /* @__PURE__ */ (0, import_jsx_runtime21.jsx)(
          "path",
          {
            className: cn("wf-fill-frame", isFresh && "wf-fill-frame-fresh"),
            d: box === void 0 ? "" : framePath(box),
            "data-fill-frame": holeId,
            "data-fill-fresh": isFresh ? "true" : void 0,
            "data-fill-on": isFresh || active === holeId ? "true" : void 0,
            "data-testid": "workflow-run-fill-frame",
            pathLength: 1
          },
          holeId
        );
      })
    }
  );
  return { active, fresh, frames, handlers };
}
var import_react14, import_jsx_runtime21, EMPTY2;
var init_WorkflowRunFillFrames = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunFillFrames.tsx"() {
    import_react14 = require("react");
    init_utils();
    init_timeline_frames();
    init_WorkflowTimelineFills();
    import_jsx_runtime21 = require("react/jsx-runtime");
    EMPTY2 = { width: 0, boxes: {} };
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunPhaseList.tsx
function questionKey(question) {
  return question.actorSiteId === void 0 || question.actorOrdinal === void 0 ? void 0 : `${question.actorSiteId}@${question.actorOrdinal}`;
}
var import_react15, import_jsx_runtime22, QUESTION_TICK_MS, LANDING_MS, pillKey, WorkflowRunPhaseList;
var init_WorkflowRunPhaseList = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/app-shell/WorkflowRunPhaseList.tsx"() {
    import_react15 = require("react");
    init_lucide_react();
    init_utils();
    init_phase_name();
    init_roster_model();
    init_WorkflowAgentPill();
    init_WorkflowMoreRow();
    init_WorkflowRoll();
    init_WorkflowRosterParts();
    init_WorkflowRunQuestionRow();
    init_WorkflowRunSpineParts();
    init_WorkflowRunPhasePills();
    init_workflowRunSpine();
    init_WorkflowRunHoleParts();
    init_WorkflowRunFillFrames();
    init_WorkflowHoleParts();
    init_intl();
    import_jsx_runtime22 = require("react/jsx-runtime");
    QUESTION_TICK_MS = 3e4;
    LANDING_MS = 1200;
    pillKey = pillInstanceKey;
    WorkflowRunPhaseList = (0, import_react15.memo)(function WorkflowRunPhaseList2({
      graph,
      landing,
      model,
      onOpenActor,
      onOpenWorkspace,
      pendingQuestions,
      run,
      subagentModelProviderName
    }) {
      const { intl } = useZCodeIntl();
      const format = intl.formatMessage.bind(intl);
      const actorModels = useWorkflowActorModelLabels(run?.actors, subagentModelProviderName);
      const runningKey = model.stations.filter((station) => station.status === "running").map((station) => station.id).join("\0");
      const runningIds = (0, import_react15.useMemo)(
        () => runningKey === "" ? [] : runningKey.split("\0"),
        [runningKey]
      );
      const [open, setOpen] = (0, import_react15.useState)(() => new Set(runningIds));
      (0, import_react15.useEffect)(() => {
        setOpen(
          (previous) => runningIds.every((id) => previous.has(id)) ? previous : /* @__PURE__ */ new Set([...previous, ...runningIds])
        );
      }, [runningIds]);
      const toggle = (0, import_react15.useCallback)((id) => {
        setOpen((previous) => {
          const next = new Set(previous);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      }, []);
      const [listed, setListed] = (0, import_react15.useState)(() => /* @__PURE__ */ new Set());
      const toggleListed = (0, import_react15.useCallback)((id) => {
        setListed((previous) => {
          const next = new Set(previous);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      }, []);
      const rootRef = (0, import_react15.useRef)(null);
      const landedOnceRef = (0, import_react15.useRef)(void 0);
      const [landed, setLanded] = (0, import_react15.useState)(void 0);
      (0, import_react15.useEffect)(() => {
        if (landing === void 0 || landedOnceRef.current === landing.key) return void 0;
        landedOnceRef.current = landing.key;
        const { phaseId } = landing;
        setOpen((previous) => previous.has(phaseId) ? previous : /* @__PURE__ */ new Set([...previous, phaseId]));
        setListed((previous) => previous.has(phaseId) ? previous : /* @__PURE__ */ new Set([...previous, phaseId]));
        setLanded(landing);
        const timer = setTimeout(
          () => setLanded((current) => current?.key === landing.key ? void 0 : current),
          LANDING_MS
        );
        return () => clearTimeout(timer);
      }, [landing]);
      (0, import_react15.useEffect)(() => {
        if (landed === void 0) return;
        const root = rootRef.current;
        if (root === null) return;
        const section = [...root.querySelectorAll("[data-phase-id]")].find(
          (candidate) => candidate.getAttribute("data-phase-id") === landed.phaseId
        );
        const head = section?.querySelector('[data-testid="workflow-run-phase-toggle"]');
        if (head === void 0 || head === null || typeof head.scrollIntoView !== "function") return;
        const reduced = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        head.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      }, [landed]);
      const [now, setNow] = (0, import_react15.useState)(() => Date.now());
      const hasQuestions = pendingQuestions.length > 0 || model.stations.some((station) => station.hole?.state === "waiting");
      (0, import_react15.useEffect)(() => {
        if (!hasQuestions) return void 0;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), QUESTION_TICK_MS);
        return () => clearInterval(timer);
      }, [hasQuestions]);
      const waitingHoleKey = model.stations.filter((station) => station.hole?.state === "waiting").map((station) => station.id).join("\0");
      (0, import_react15.useEffect)(() => {
        if (waitingHoleKey === "") return;
        const ids = waitingHoleKey.split("\0");
        setOpen(
          (previous) => ids.every((id) => previous.has(id)) ? previous : /* @__PURE__ */ new Set([...previous, ...ids])
        );
      }, [waitingHoleKey]);
      const questionsByInstance = (0, import_react15.useMemo)(() => {
        const byKey = /* @__PURE__ */ new Map();
        for (const question of pendingQuestions) {
          const key = questionKey(question);
          if (key === void 0) continue;
          const list = byKey.get(key) ?? [];
          list.push(question);
          byKey.set(key, list);
        }
        return byKey;
      }, [pendingQuestions]);
      const attachedKeys = (0, import_react15.useMemo)(() => {
        const keys = /* @__PURE__ */ new Set();
        for (const station of model.stations) {
          for (const pill of station.pills) {
            const key = pillKey(pill);
            if (key !== void 0) keys.add(key);
          }
        }
        return keys;
      }, [model]);
      const orphanQuestions = pendingQuestions.filter((question) => {
        const key = questionKey(question);
        return key === void 0 || !attachedKeys.has(key);
      });
      const spine = spineLayout(model);
      const fillFrames = useSpineFillFrames(rootRef, model);
      const textColumn = spine.gutter === 0 ? void 0 : { paddingLeft: 39 + spine.gutter };
      const { nameOf, pillProps, renderPill } = phasePillRenderers({
        actorModels,
        format,
        graph,
        model,
        now,
        questionsByInstance,
        run,
        ...onOpenActor === void 0 ? {} : { onOpenActor },
        ...onOpenWorkspace === void 0 ? {} : { onOpenWorkspace }
      });
      return /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(
        "div",
        {
          className: "wf-motion relative flex min-h-0 flex-1 flex-col overflow-auto pb-3 pt-2.5",
          "data-testid": "workflow-run-phases",
          ref: rootRef,
          ...fillFrames.handlers,
          children: [
            fillFrames.frames,
            model.stations.map((station, index) => {
              const expanded = open.has(station.id);
              const name = phaseDisplayName(station.naming, format);
              const status = station.status ?? "pending";
              const pending = status === "pending";
              const section = spine.sections[index] ?? { rails: [] };
              const roster = stationRosterOf(station, ROSTER_PINS_PANE);
              const hole = station.hole;
              const headings = (model.fills ?? []).filter((fill) => fill.from === index);
              const column = textColumn;
              return /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(import_react15.Fragment, { children: [
                /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(SpineJointRow, { joint: section.fork, kind: "fork", pitch: spine.pitch }),
                headings.map((heading) => /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                  FillHeadingRow,
                  {
                    fill: heading,
                    fresh: fillFrames.fresh.has(heading.holeId),
                    on: fillFrames.active === heading.holeId,
                    onSelect: () => toggle(station.id),
                    textColumn
                  },
                  heading.holeId
                )),
                /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(
                  "section",
                  {
                    className: "relative",
                    "data-phase-fill": station.fill,
                    "data-phase-hole": hole?.state,
                    "data-phase-id": station.id,
                    "data-phase-landed": landed?.phaseId === station.id ? "true" : void 0,
                    "data-phase-open": expanded ? "true" : "false",
                    "data-phase-status": status,
                    "data-phase-track": station.track,
                    "data-testid": "workflow-run-phase",
                    children: [
                      /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(SpinePieces, { pitch: spine.pitch, section }),
                      /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(
                        "button",
                        {
                          "aria-expanded": expanded,
                          "aria-label": intl.formatMessage(
                            {
                              id: expanded ? "chat.toolCall.workflow.run.phase.collapse" : "chat.toolCall.workflow.run.phase.expand"
                            },
                            { name }
                          ),
                          className: cn(
                            "wf-station-open relative flex h-9 w-full items-center gap-2 pl-[39px] pr-3 text-left outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/40",
                            landed?.phaseId === station.id && "wf-landed"
                          ),
                          "data-testid": "workflow-run-phase-toggle",
                          onClick: () => toggle(station.id),
                          style: column,
                          type: "button",
                          children: [
                            hole !== void 0 && hole.state !== "filled" ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(SpineHoleLamp, { hole, pitch: spine.pitch, track: station.track }) : /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(SpineLamp, { pitch: spine.pitch, status, track: station.track }),
                            /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                              "span",
                              {
                                className: cn(
                                  "min-w-0 flex-1 truncate text-ui-base",
                                  pending ? "text-foreground-subtle" : "font-medium text-foreground"
                                ),
                                children: name
                              }
                            ),
                            hole?.state === "filled" ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(HoleFillMark, { holeId: hole.siteId }) : null,
                            /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)("span", { className: "flex shrink-0 items-center gap-2.5 font-mono text-ui-xs tabular-nums text-foreground-subtlest", children: [
                              expanded ? null : roster !== void 0 ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(RosterMeter, { counts: roster.counts, mini: true }) : /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(AvatarCluster, { nameOf, pills: station.pills }),
                              station.fraction === void 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)("span", { "data-testid": "workflow-run-phase-fraction", children: [
                                station.fraction.settled,
                                "/",
                                station.fraction.observed
                              ] }),
                              /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(Rounds, { station }),
                              /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                                ChevronRight,
                                {
                                  "aria-hidden": true,
                                  className: cn("size-3.5 transition-transform", expanded && "rotate-90")
                                }
                              )
                            ] })
                          ]
                        },
                        landed?.phaseId === station.id ? landed.key : "head"
                      ),
                      expanded ? /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(
                        "div",
                        {
                          className: "wf-unfold flex flex-col gap-1.5 pb-3 pl-[39px] pr-3 pt-0.5",
                          "data-testid": "workflow-run-phase-body",
                          style: column,
                          children: [
                            hole?.state === "waiting" ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(HoleWaitingBody, { hole, now }) : null,
                            roster === void 0 ? station.pills.map(renderPill) : /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(import_jsx_runtime22.Fragment, { children: [
                              /* @__PURE__ */ (0, import_jsx_runtime22.jsx)("div", { className: "flex flex-col gap-1.5", "data-testid": "workflow-roster-pins", children: roster.pinned.map(renderPill) }),
                              /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                                WorkflowMoreRow,
                                {
                                  door: {
                                    open: listed.has(station.id),
                                    tally: rosterRestCounts(roster)
                                  },
                                  more: rosterMore(roster),
                                  onOpen: () => toggleListed(station.id)
                                }
                              ),
                              listed.has(station.id) ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                                WorkflowRoll,
                                {
                                  groups: rosterRoll(roster),
                                  unlisted: roster.unlisted.actors,
                                  renderRow: (pill, enterDelayMs) => /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                                    WorkflowAgentPill,
                                    {
                                      enterDelayMs,
                                      size: "row",
                                      ...pillProps(pill),
                                      children: pill.asking === true ? /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(
                                        CircleQuestionMark,
                                        {
                                          "aria-hidden": true,
                                          className: "size-3 shrink-0 text-warning",
                                          "data-testid": "workflow-roll-asking"
                                        }
                                      ) : null
                                    },
                                    pill.key
                                  )
                                }
                              ) : null
                            ] })
                          ]
                        }
                      ) : null
                    ]
                  }
                ),
                /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(SpineJointRow, { joint: section.merge, kind: "merge", pitch: spine.pitch })
              ] }, station.id);
            }),
            orphanQuestions.length === 0 ? null : /* @__PURE__ */ (0, import_jsx_runtime22.jsxs)(
              "div",
              {
                className: "flex flex-col gap-1 pl-[39px] pr-3 pt-2",
                "data-testid": "workflow-run-orphan-questions",
                style: textColumn,
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime22.jsx)("span", { className: "text-ui-xs font-medium text-foreground-subtle", children: intl.formatMessage({ id: "chat.toolCall.workflow.run.questions.title" }) }),
                  orphanQuestions.map((question) => /* @__PURE__ */ (0, import_jsx_runtime22.jsx)(WorkflowRunQuestionRow, { now, question, showAsker: true }, question.qid))
                ]
              }
            )
          ]
        }
      );
    });
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/participant-model.ts
function hasPhaseVocabulary(graph) {
  return graph.phases !== void 0 && graph.phases.length > 0;
}
function withImplicitPhase(graph) {
  if (hasPhaseVocabulary(graph)) return graph;
  return {
    ...graph,
    exits: graph.sink !== void 0 && graph.sink.length > 0 ? [IMPLICIT_PHASE_ID] : [],
    participants: graph.participants.map((participant) => ({
      ...participant,
      phase: IMPLICIT_PHASE_ID
    })),
    phaseEdges: [],
    phases: [{ id: IMPLICIT_PHASE_ID }],
    steps: graph.steps.map((step) => ({ ...step, phase: IMPLICIT_PHASE_ID }))
  };
}
function participantsOfPhase(graph, phaseId) {
  return graph.participants.filter(
    (participant) => participant.phase === phaseId && participant.lane !== MAIN_LANE_ID
  );
}
function collapseStatuses(stepIds, statuses) {
  if (statuses === void 0) return void 0;
  const values = [];
  for (const id of stepIds) {
    const status = statuses[id];
    if (status !== void 0) values.push(status);
  }
  return aggregateRunStatuses(values);
}
function participantStatus(participant, statuses, participantStatuses) {
  return participantStatuses?.[participant.id] ?? collapseStatuses(participant.steps, statuses);
}
function instanceCardId(participantId, ordinal) {
  return `${participantId}@${ordinal}`;
}
function liveParticipantView(graph, run) {
  if (run === void 0) return { graph, instances: {}, participantStatuses: {} };
  const siteOf = new Map(graph.steps.map((step) => [step.id, step.source ?? step.id]));
  const binder = phaseBinder(graph, run);
  const sitesOf = (participant) => new Set(participant.steps.map((id) => siteOf.get(id) ?? id));
  const index = runIndex(run);
  const instancesOfCard = (participant, sites) => {
    const claimed = [];
    for (const actor of index.actorsBySite.get(participant.lane) ?? []) {
      let seen = false;
      let here = false;
      for (const node of index.nodesByActor.get(actorKey(participant.lane, actor.ordinal)) ?? []) {
        if (!sites.has(node.siteId)) continue;
        seen = true;
        if (binder.has(participant.phase, node.phaseName)) {
          here = true;
          break;
        }
      }
      if (here || !seen && binder.has(participant.phase, actor.phaseName)) claimed.push(actor);
    }
    return claimed;
  };
  const statusFor = (participant, ordinal, sites) => {
    const values = [];
    for (const node of index.nodesByActor.get(actorKey(participant.lane, ordinal)) ?? []) {
      if (!sites.has(node.siteId) || !binder.has(participant.phase, node.phaseName)) continue;
      values.push(statusOfRunNode(node));
    }
    return aggregateRunStatuses(values) ?? "pending";
  };
  const participants = [];
  const replacements = /* @__PURE__ */ new Map();
  const participantStatuses = {};
  const instances = {};
  let changed = false;
  for (const participant of graph.participants) {
    const sites = sitesOf(participant);
    const actors = instancesOfCard(participant, sites);
    if (participant.member !== void 0) {
      const actor = actors[participant.member.index];
      participantStatuses[participant.id] = actor === void 0 ? "pending" : statusFor(participant, actor.ordinal, sites);
      if (actor !== void 0) instances[participant.id] = boundInstance(participant.id, actor);
      participants.push(participant);
      continue;
    }
    if (participant.many !== true && actors.length === 1) {
      instances[participant.id] = boundInstance(participant.id, actors[0]);
      participants.push(participant);
      continue;
    }
    if (participant.many === true || actors.length > 1) {
      if (actors.length === 0) {
        participants.push(participant);
        continue;
      }
      changed = true;
      const ids = [];
      for (const actor of actors) {
        const id = instanceCardId(participant.id, actor.ordinal);
        const { many: _many, ...rest } = participant;
        participants.push({ ...rest, id });
        participantStatuses[id] = statusFor(participant, actor.ordinal, sites);
        instances[id] = {
          ordinal: actor.ordinal,
          participant: participant.id,
          ...actor.name === void 0 ? {} : { name: actor.name }
        };
        ids.push(id);
      }
      replacements.set(participant.id, ids);
      continue;
    }
    participants.push(participant);
  }
  if (!changed) return { graph, instances, participantStatuses };
  const handoffs = [];
  for (const edge of graph.handoffs) {
    const froms = replacements.get(edge.from) ?? [edge.from];
    const tos = replacements.get(edge.to) ?? [edge.to];
    for (const from of froms) for (const to of tos) handoffs.push({ ...edge, from, to });
  }
  return { graph: { ...graph, handoffs, participants }, instances, participantStatuses };
}
function actorKey(siteId, ordinal) {
  return `${siteId}\0${ordinal}`;
}
function runIndex(run) {
  const nodesByActor = /* @__PURE__ */ new Map();
  for (const node of run.nodes) {
    if (node.actorSiteId === void 0 || node.actorOrdinal === void 0) continue;
    const key = actorKey(node.actorSiteId, node.actorOrdinal);
    const bucket = nodesByActor.get(key);
    if (bucket === void 0) nodesByActor.set(key, [node]);
    else bucket.push(node);
  }
  const actorsBySite = /* @__PURE__ */ new Map();
  for (const actor of run.actors) {
    const bucket = actorsBySite.get(actor.siteId);
    if (bucket === void 0) actorsBySite.set(actor.siteId, [actor]);
    else bucket.push(actor);
  }
  for (const actors of actorsBySite.values()) actors.sort((a, b) => a.ordinal - b.ordinal);
  return { actorsBySite, nodesByActor };
}
function boundInstance(participantId, actor) {
  return {
    bound: true,
    ordinal: actor.ordinal,
    participant: participantId,
    ...actor.name === void 0 ? {} : { name: actor.name }
  };
}
var init_participant_model = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/participant-model.ts"() {
    init_instance_phases();
    init_run_status();
    init_types();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/phase-model.ts
function phaseMembers(graph) {
  const members = new Map(
    (graph.phases ?? []).map((phase) => [phase.id, []])
  );
  for (const step of graph.steps) {
    if (step.phase === void 0) continue;
    members.get(step.phase)?.push(step);
  }
  return members;
}
var init_phase_model = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-graph/phase-model.ts"() {
    init_participant_model();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-cache.ts
function sharedTimelineModel(graph, run, build) {
  const runKey = run ?? NO_RUN;
  let byGraph = BY_RUN.get(runKey);
  if (byGraph === void 0) {
    byGraph = /* @__PURE__ */ new WeakMap();
    BY_RUN.set(runKey, byGraph);
  }
  if (byGraph.has(graph)) return byGraph.get(graph);
  const model = build();
  byGraph.set(graph, model);
  return model;
}
var BY_RUN, NO_RUN;
var init_timeline_cache = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-cache.ts"() {
    BY_RUN = /* @__PURE__ */ new WeakMap();
    NO_RUN = {};
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/stage-lamps.ts
function isCurrentPhase(run, name) {
  return phaseNameMatches(name, run?.currentPhase);
}
function stationStatus(run, nodeStatus, current, entered) {
  if (run === void 0) return void 0;
  if (nodeStatus === "running" || nodeStatus === "failed") return nodeStatus;
  const live = run.status === "running" || run.status === "pending";
  if (current && live) return "running";
  if (current) return run.status === "completed" ? "done" : "failed";
  if (nodeStatus !== void 0) return nodeStatus;
  return entered ? "done" : "pending";
}
function stageStatuses(input) {
  const { alongside, entered, hasMembers, nodeStatuses, run, sequential, streams } = input;
  if (run === void 0) return [...sequential];
  const parallel = /* @__PURE__ */ new Set([
    ...streams.flatMap((stream) => [stream.from, stream.to]),
    ...alongside.flatMap((near, i) => near.length > 0 ? [i, ...near] : [])
  ]);
  const stage = nodeStatuses.map((_, i) => hasMembers[i] === true && parallel.has(i));
  const live = run.status === "running" || run.status === "pending";
  const feeders = nodeStatuses.map(() => []);
  for (const stream of streams) feeders[stream.to]?.push(stream.from);
  const own = (i) => stage[i] ? nodeStatuses[i] ?? "pending" : sequential[i];
  const open = nodeStatuses.map((_, i) => live && (own(i) === "running" || own(i) === "pending"));
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < open.length; i += 1) {
      if (open[i] || !live || !feeders[i].some((f) => open[f])) continue;
      open[i] = true;
      changed = true;
    }
  }
  return nodeStatuses.map((status, i) => {
    if (!stage[i]) return sequential[i];
    if (status === void 0) {
      if (live) return "pending";
      return run.status === "completed" && entered[i] ? "done" : "pending";
    }
    if (status === "done" && live && feeders[i].some((f) => open[f])) return "running";
    return status;
  });
}
function phaseStreamIndexes(streams, index) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const stream of streams ?? []) {
    const from = index.get(stream.from);
    const to = index.get(stream.to);
    if (from === void 0 || to === void 0 || from === to || seen.has(`${from}>${to}`))
      continue;
    seen.add(`${from}>${to}`);
    out.push({ from, to });
  }
  return out;
}
function streamInk(from, to) {
  if (from.status === "running" && to.status === "running") return "march";
  return to.fraction === void 0 ? "faint" : "strong";
}
var init_stage_lamps = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/stage-lamps.ts"() {
    init_phase_name();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/station-observation.ts
function stationUnlisted(run, binder, phaseId) {
  const buckets = run?.unlistedByPhase;
  if (buckets === void 0) return void 0;
  const total = { actors: 0, failed: 0, nodesSettled: 0, settled: 0 };
  for (const bucket of buckets) {
    if (!binder.has(phaseId, bucket.phaseName)) continue;
    total.actors += bucket.actors;
    total.settled += bucket.actorsSettled ?? 0;
    total.failed += bucket.actorsFailed ?? 0;
    total.nodesSettled += bucket.settled;
  }
  return total.actors === 0 && total.settled === 0 && total.nodesSettled === 0 ? void 0 : total;
}
function phaseEntryFor(run, name) {
  const entries = run?.phases;
  if (entries === void 0 || name === void 0) return void 0;
  return entries.find((entry) => entry.name === name) ?? entries.find((entry) => phaseNameMatches(name, entry.name));
}
function siteIdsOf(steps) {
  return new Set(steps.map((step) => step.source ?? step.id));
}
function observePhase(run, siteIds, entry, belongs, unlisted) {
  const result = {
    entered: false,
    observed: 0,
    rounds: 0,
    settled: 0,
    visited: false
  };
  if (run === void 0) return result;
  for (const node of run.nodes) {
    if (!siteIds.has(node.siteId) || !belongs(node)) continue;
    result.visited = true;
    result.observed += 1;
    if (node.ordinal > result.rounds) result.rounds = node.ordinal;
    if (node.phase === "settled") result.settled += 1;
  }
  result.observed += unlisted?.nodesSettled ?? 0;
  result.settled += unlisted?.nodesSettled ?? 0;
  if (entry !== void 0) {
    result.entered = true;
    result.visited = true;
    if (entry.rounds > result.rounds) result.rounds = entry.rounds;
  }
  return result;
}
var init_station_observation = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/station-observation.ts"() {
    init_phase_name();
  }
});

// ../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-model.ts
function buildWorkflowTimeline(input, run, holeLabels) {
  if (holeLabels !== void 0) return computeWorkflowTimeline(input, run, holeLabels);
  return sharedTimelineModel(input, run, () => computeWorkflowTimeline(input, run, void 0));
}
function computeWorkflowTimeline(input, run, holeLabels) {
  const { graph, parents, phases } = timelineHoleGraph(withImplicitPhase(input));
  const index = new Map(phases.map((phase, i) => [phase.id, i]));
  const members = phaseMembers(graph);
  const holes = holeTable(graph, phases, run, holeLabels, parents);
  const overlay = workflowRunOverlay(run, graph);
  const live = liveParticipantView(graph, run);
  const binder = phaseBinder(graph, run);
  const laneRefs = laneRefsById(graph.lanes);
  const sessionByInstance = new Map(
    (run?.actors ?? []).map((actor) => [`${actor.siteId}@${actor.ordinal}`, actor.sessionId])
  );
  const askingInstances = new Set(
    (run?.pendingQuestions ?? []).filter(
      (question) => question.actorSiteId !== void 0 && question.actorOrdinal !== void 0
    ).map((question) => `${question.actorSiteId}@${question.actorOrdinal}`)
  );
  const edges = [];
  const seen = /* @__PURE__ */ new Set();
  for (const edge of graph.phaseEdges ?? []) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === void 0 || to === void 0 || from === to) continue;
    const key = `${from}>${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to });
  }
  const streams = phaseStreamIndexes(graph.phaseStreams, index);
  const alongsideIndexes = phases.map(
    (phase) => (phase.alongside ?? []).flatMap((id) => {
      const at = index.get(id);
      return at === void 0 ? [] : [at];
    })
  );
  const folded = foldPhaseBands(phases.length, alongsideIndexes, streams);
  const fold = foldPhaseEdges(phases.length, folded, edges, streams);
  const arcPairs = [...fold.arcs].sort(
    (left, right) => Math.abs(left.from - left.to) - Math.abs(right.from - right.to)
  );
  const onLoop = /* @__PURE__ */ new Set();
  for (const arc of arcPairs) {
    if (arc.to >= arc.from || arc.stream) continue;
    for (const end of [arc.from, arc.to]) {
      const band = bandOf(folded, end);
      if (band === void 0) onLoop.add(end);
      else for (let i = band.from; i <= band.to; i += 1) onLoop.add(i);
    }
  }
  const avatarIndexes = /* @__PURE__ */ new Map();
  const nodeStatuses = [];
  const entered = [];
  const hasMembers = [];
  const stations = phases.map((phase, i) => {
    const memberSteps = members.get(phase.id) ?? [];
    const unlisted = stationUnlisted(run, binder, phase.id);
    const observed = observePhase(
      run,
      siteIdsOf(memberSteps),
      phaseEntryFor(run, phase.name),
      (node) => binder.has(phase.id, node.phaseName),
      unlisted
    );
    const pills = participantsOfPhase(live.graph, phase.id).map((participant) => {
      const instance = live.instances[participant.id];
      const lane = laneRefs.get(participant.lane) ?? {
        id: participant.lane,
        laneClass: laneClassOf(participant.lane)
      };
      const status = run === void 0 ? void 0 : participantStatus(participant, overlay.statuses, live.participantStatuses) ?? "pending";
      const sessionId = instance === void 0 ? void 0 : sessionByInstance.get(`${participant.lane}@${instance.ordinal}`);
      const slot = run !== void 0 && lane.laneClass === "agent" ? {
        ordinal: instance?.ordinal ?? (participant.member?.index ?? 0) + 1,
        siteId: participant.lane
      } : void 0;
      const avatarKey = `${participant.lane}@${instance?.ordinal ?? (participant.member?.index ?? 0) + 1}`;
      if (lane.laneClass === "agent" && !avatarIndexes.has(avatarKey)) {
        avatarIndexes.set(avatarKey, avatarIndexes.size);
      }
      return {
        ...lane.laneClass === "agent" ? { avatarIndex: avatarIndexes.get(avatarKey) } : {},
        key: participant.id,
        lane,
        laneClass: lane.laneClass,
        ...instance?.name === void 0 ? {} : { runtimeName: instance.name },
        status,
        ...instance === void 0 ? {} : {
          instance: {
            ordinal: instance.ordinal,
            siteId: participant.lane,
            ...sessionId === void 0 ? {} : { sessionId }
          }
        },
        ...slot === void 0 ? {} : { slot },
        ...run !== void 0 && lane.laneClass === "workspace" ? { workspace: { phaseId: phase.id } } : {},
        stepIds: [...participant.steps],
        ...instance !== void 0 && askingInstances.has(`${participant.lane}@${instance.ordinal}`) ? { asking: true } : {}
      };
    });
    const nodeStatus = collapseStatuses(
      memberSteps.map((step) => step.id),
      overlay.statuses
    );
    nodeStatuses.push(nodeStatus);
    entered.push(observed.entered);
    hasMembers.push(memberSteps.length > 0);
    const hole = holes.byPhase.get(phase.id);
    const waiting = hole?.state === "waiting";
    return {
      id: phase.id,
      naming: { id: phase.id, ...phase.name === void 0 ? {} : { name: phase.name } },
      pills,
      status: waiting ? "running" : stationStatus(run, nodeStatus, isCurrentPhase(run, phase.name), observed.entered),
      visited: observed.visited || waiting,
      rounds: observed.rounds,
      ...hole === void 0 ? {} : { hole },
      ...stationFillOf(phase, hole),
      onLoop: onLoop.has(i),
      track: trackOf(folded, i),
      ...observed.observed === 0 ? {} : { fraction: { observed: observed.observed, settled: observed.settled } },
      ...unlisted === void 0 ? {} : { unlisted }
    };
  });
  const staged = stageStatuses({
    alongside: alongsideIndexes,
    entered,
    hasMembers,
    nodeStatuses,
    run,
    sequential: stations.map((station) => station.status),
    streams
  });
  stations.forEach((station, i) => {
    if (station.hole?.state !== "waiting") station.status = staged[i];
  });
  const visited = (i) => stations[i]?.visited === true;
  let runningIndex;
  for (let i = stations.length - 1; i >= 0; i -= 1) {
    if (stations[i]?.status === "running") {
      runningIndex = i;
      break;
    }
  }
  const rails = fold.rails.map((rail) => ({
    from: rail.from,
    ink: rail.kind === "stream" ? streamInk(stations[rail.from], stations[rail.to]) : visited(rail.from) && visited(rail.to) ? "strong" : "faint",
    ...rail.kind === void 0 ? {} : { kind: rail.kind },
    to: rail.to,
    ...railTouchesHole(stations, rail) ? { dashed: true } : {}
  }));
  const lanes = assignAirLanes(arcPairs);
  const arcs = arcPairs.map((arc, at) => {
    const back = arc.to < arc.from;
    const strong = back ? visited(arc.from) && (stations[arc.to]?.rounds ?? 0) >= 2 : visited(arc.from) && visited(arc.to);
    return {
      air: arc.air,
      from: arc.from,
      ink: arc.stream ? streamInk(stations[arc.from], stations[arc.to]) : strong ? "strong" : "faint",
      lane: lanes[at] ?? 0,
      ...arc.stream ? { stream: true } : {},
      to: arc.to
    };
  });
  for (let r2 = 0; r2 < stations.length; r2 += 1) {
    if (stations[r2]?.status !== "running") continue;
    const entry = bandOf(folded, r2)?.from ?? r2;
    const reentry = arcs.find(
      (arc) => !arc.stream && arc.to === entry && arc.from > arc.to && visited(arc.from) && stations[r2].rounds >= 2
    );
    if (reentry !== void 0) {
      reentry.ink = "march";
      continue;
    }
    const inbound = rails.filter(
      (rail) => rail.to === r2 && rail.kind !== "twin" && rail.kind !== "stream" && visited(rail.from)
    );
    if (inbound.length > 0) {
      for (const rail of inbound) rail.ink = "march";
      continue;
    }
    const landing = arcs.find((arc) => !arc.stream && arc.to === r2 && visited(arc.from));
    if (landing !== void 0) landing.ink = "march";
  }
  const railInk = (from, to) => rails.find((rail) => rail.from === from && rail.to === to && rail.kind !== "twin")?.ink ?? "faint";
  const bands = fold.bands.map((band) => ({
    from: band.from,
    ...band.join === void 0 ? {} : { join: band.join },
    ...band.pred === void 0 ? {} : { pred: band.pred },
    to: band.to,
    tracks: band.tracks.map((members2) => {
      const head = members2[0];
      const tail = members2[members2.length - 1];
      return {
        entry: band.pred === void 0 ? visited(head) ? "strong" : "faint" : railInk(band.pred, head),
        exit: band.join === void 0 ? visited(tail) ? "strong" : "faint" : railInk(tail, band.join),
        stations: [...members2]
      };
    })
  }));
  const tailStub = tailStubOf(stations);
  return {
    arcs,
    bands,
    fills: holes.fills,
    ...Object.keys(holes.parents).length === 0 ? {} : { holeParents: holes.parents },
    live: run !== void 0,
    rails,
    runningIndex,
    stations,
    ...tailStub === void 0 ? {} : { tailStub }
  };
}
var init_timeline_model = __esm({
  "../../components/local-console/ui/vendor/zcode-workflow/components/workflow-timeline/timeline-model.ts"() {
    init_lane_name();
    init_participant_model();
    init_instance_phases();
    init_phase_model();
    init_run_status();
    init_types();
    init_timeline_cache();
    init_stage_lamps();
    init_timeline_holes();
    init_station_observation();
    init_timeline_bands();
    init_timeline_bands();
  }
});

// ../../components/local-console/ui/workflow-zcode/graph-adapter.js
function visibleNodes(nodes) {
  return (nodes || []).filter((n) => n && n.nodeId && n.hidden !== true && n.visible !== false);
}
function waves(nodes) {
  const out = [];
  for (const node of nodes) {
    const group = node.parallelGroup || "";
    const prev = out[out.length - 1];
    const prevGroup = prev ? prev[0].parallelGroup || "" : "";
    if (group && prev && prevGroup === group) prev.push(node);
    else out.push([node]);
  }
  return out;
}
function stepStatus(status) {
  switch (status) {
    case "running":
    case "waiting_approval":
    case "starting":
      return "running";
    case "completed":
    case "done":
    case "settled":
      return "done";
    case "failed":
    case "errored":
    case "error":
    case "interrupted":
      return "failed";
    default:
      return "pending";
  }
}
function nodePhase(status) {
  const s = stepStatus(status);
  if (s === "running") return { phase: status === "waiting_approval" ? "waiting" : "executing" };
  if (s === "done") return { phase: "settled", outcome: "ok" };
  if (s === "failed") return { phase: "settled", outcome: "failed" };
  if (status === "stopped" || status === "skipped" || status === "cancelled") {
    return { phase: "settled", outcome: "cancelled" };
  }
  return { phase: "queued" };
}
function runStatus(status) {
  if (status === "running" || status === "waiting_approval") return "running";
  if (status === "completed" || status === "done" || status === "settled") return "completed";
  if (status === "failed" || status === "errored" || status === "error") return "errored";
  if (status === "stopped" || status === "cancelled") return "stopped";
  return "pending";
}
function actorStatus(status) {
  const s = stepStatus(status);
  if (s === "running") return "running";
  if (s === "pending") return "waiting";
  return "completed";
}
function phaseNameOf(wave, index) {
  if (wave.length === 1) return wave[0].title || `阶段 ${index + 1}`;
  const titles = wave.map((n) => n.title || n.nodeId).join("、");
  return titles.length > 24 ? titles.slice(0, 23) + "…" : titles;
}
function buildLocalGraph(view) {
  const nodes = visibleNodes(view.nodes || []);
  const batches = waves(nodes);
  const phases = batches.map((wave, i) => ({ id: `wave-${i + 1}`, name: phaseNameOf(wave, i) }));
  const phaseOf = /* @__PURE__ */ new Map();
  batches.forEach((wave, i) => wave.forEach((n) => phaseOf.set(n.nodeId, phases[i].id)));
  const lanes = nodes.map((n) => ({ id: n.nodeId, ...n.title ? { name: n.title } : {} }));
  const steps = nodes.map((n) => ({
    id: n.nodeId,
    kind: "ask",
    label: n.title || n.nodeId,
    lane: n.nodeId,
    phase: phaseOf.get(n.nodeId)
  }));
  const participants = nodes.map((n) => ({
    id: `p-${n.nodeId}`,
    phase: phaseOf.get(n.nodeId),
    lane: n.nodeId,
    steps: [n.nodeId]
  }));
  const partOf = new Map(nodes.map((n) => [n.nodeId, `p-${n.nodeId}`]));
  const handoffs = (view.messages || []).filter((m) => m && partOf.has(m.from) && partOf.has(m.to)).map((m) => ({ from: partOf.get(m.from), to: partOf.get(m.to) }));
  const phaseEdges = phases.slice(1).map((p, i) => ({ from: phases[i].id, to: p.id }));
  return { steps, lanes, participants, handoffs, phases, phaseEdges };
}
function buildLocalRun(view) {
  const nodes = visibleNodes(view.nodes || []);
  const batches = waves(nodes);
  const phaseNames = batches.map((wave, i) => phaseNameOf(wave, i));
  const phaseNameOfNode = /* @__PURE__ */ new Map();
  batches.forEach((wave, i) => wave.forEach((n) => phaseNameOfNode.set(n.nodeId, phaseNames[i])));
  const actors = nodes.map((n) => ({
    siteId: n.nodeId,
    ordinal: 1,
    ...n.title ? { name: n.title } : {},
    ...n.threadId ? { sessionId: n.threadId } : {},
    status: actorStatus(n.status),
    ...phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {},
    ...n.model ? { model: n.model } : {}
  }));
  const runNodes = nodes.map((n) => {
    const { phase, outcome } = nodePhase(n.status);
    return {
      siteId: n.nodeId,
      ordinal: 1,
      kind: "ask",
      phase,
      ...outcome ? { outcome } : {},
      actorSiteId: n.nodeId,
      actorOrdinal: 1,
      ...phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {},
      ...n.instruction ? { instructionsHead: String(n.instruction).slice(0, 240) } : {}
    };
  });
  return {
    runId: view.id || "run",
    status: runStatus(view.status),
    usage: { spentTokens: 0, nodesUsed: nodes.length },
    actors,
    nodes: runNodes,
    ...phaseNames.length ? { phaseNames } : {}
  };
}
var init_graph_adapter = __esm({
  "../../components/local-console/ui/workflow-zcode/graph-adapter.js"() {
  }
});

// plugins-src/@cmc/workflow-studio/src/ZcodeRun.tsx
var ZcodeRun_exports = {};
__export(ZcodeRun_exports, {
  ZcodeRun: () => ZcodeRun
});
function depsOf(node, selfId) {
  const raw = [];
  if (Array.isArray(node.dependsOn)) raw.push(...node.dependsOn.filter((d) => typeof d === "string"));
  if (Array.isArray(node.after)) raw.push(...node.after.filter((d) => typeof d === "string"));
  else if (typeof node.after === "string" && node.after) raw.push(node.after);
  return [...new Set(raw)].filter((d) => d && d !== selfId);
}
function toViewNodes(run, dagMode) {
  return (Array.isArray(run.nodes) ? run.nodes : []).filter((node) => node && typeof node === "object").map((node) => {
    const nodeId = dagMode ? str(node.id) || str(node.nodeId) : str(node.nodeId) || str(node.id);
    return {
      nodeId,
      title: dagMode ? str(node.label) || str(node.title) : str(node.title) || str(node.label),
      instruction: str(node.instruction) || str(node.text) || str(node.summary),
      model: str(node.model),
      status: str(node.status),
      threadId: str(node.threadId),
      parallelGroup: str(node.parallelGroup),
      ...node.hidden === true ? { hidden: true } : {},
      ...node.visible === false ? { visible: false } : {},
      dependsOn: depsOf(node, nodeId)
    };
  }).filter((node) => node.nodeId);
}
function visibleNodes2(nodes) {
  return nodes.filter((n) => n.hidden !== true && n.visible !== false);
}
function phaseNameOf2(wave, index) {
  if (wave.length === 1) return wave[0].title || `阶段 ${index + 1}`;
  const titles = wave.map((n) => n.title || n.nodeId).join("、");
  return titles.length > 24 ? titles.slice(0, 23) + "…" : titles;
}
function dagWaves(nodes) {
  const ids = new Set(nodes.map((n) => n.nodeId));
  const placed = /* @__PURE__ */ new Set();
  const waves2 = [];
  let remaining = [...nodes];
  while (remaining.length) {
    const wave = remaining.filter(
      (n) => n.dependsOn.every((dep) => !ids.has(dep) || placed.has(dep))
    );
    if (!wave.length) {
      waves2.push(remaining);
      break;
    }
    waves2.push(wave);
    wave.forEach((n) => placed.add(n.nodeId));
    const waveIds = new Set(wave.map((n) => n.nodeId));
    remaining = remaining.filter((n) => !waveIds.has(n.nodeId));
  }
  return waves2.filter((wave) => wave.length > 0);
}
function buildDagGraph(nodes, waves2) {
  const phases = waves2.map((wave, i) => ({ id: `wave-${i + 1}`, name: phaseNameOf2(wave, i) }));
  const phaseOf = /* @__PURE__ */ new Map();
  waves2.forEach((wave, i) => wave.forEach((n) => phaseOf.set(n.nodeId, phases[i].id)));
  const lanes = nodes.map((n) => ({ id: n.nodeId, ...n.title ? { name: n.title } : {} }));
  const steps = nodes.map((n) => ({
    id: n.nodeId,
    kind: "ask",
    label: n.title || n.nodeId,
    lane: n.nodeId,
    phase: phaseOf.get(n.nodeId)
  }));
  const participants = nodes.map((n) => ({
    id: `p-${n.nodeId}`,
    phase: phaseOf.get(n.nodeId),
    lane: n.nodeId,
    steps: [n.nodeId]
  }));
  const partOf = new Map(nodes.map((n) => [n.nodeId, `p-${n.nodeId}`]));
  const ids = new Set(nodes.map((n) => n.nodeId));
  const edgeSeen = /* @__PURE__ */ new Set();
  const phaseEdges = [];
  const handoffs = [];
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!ids.has(dep)) continue;
      handoffs.push({ from: partOf.get(dep), to: partOf.get(node.nodeId) });
      const from = phaseOf.get(dep);
      const to = phaseOf.get(node.nodeId);
      if (!from || !to || from === to) continue;
      const key = `${from}>${to}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      phaseEdges.push({ from, to });
    }
  }
  return { steps, lanes, participants, handoffs, phases, phaseEdges };
}
function dagStepStatus(status) {
  switch (status) {
    case "running":
    case "waiting_approval":
    case "starting":
      return "running";
    case "succeeded":
    case "completed":
    case "done":
    case "settled":
      return "done";
    case "failed":
    case "errored":
    case "error":
    case "interrupted":
      return "failed";
    default:
      return "pending";
  }
}
function dagNodePhase(status) {
  const s = dagStepStatus(status);
  if (s === "running") return { phase: status === "waiting_approval" ? "waiting" : "executing" };
  if (s === "done") return { phase: "settled", outcome: "ok" };
  if (s === "failed") return { phase: "settled", outcome: "failed" };
  if (status === "stopped" || status === "skipped" || status === "cancelled") {
    return { phase: "settled", outcome: "cancelled" };
  }
  return { phase: "queued" };
}
function dagActorStatus(status) {
  const s = dagStepStatus(status);
  if (s === "running") return "running";
  if (s === "pending") return "waiting";
  return "completed";
}
function dagRunStatus(status) {
  if (status === "running" || status === "waiting_approval" || status === "blocked") return "running";
  if (status === "succeeded" || status === "completed" || status === "done" || status === "settled") return "completed";
  if (status === "failed" || status === "errored" || status === "error") return "errored";
  if (status === "stopped" || status === "cancelled") return "stopped";
  return "pending";
}
function buildDagRun(run, nodes, waves2) {
  const phaseNames = waves2.map((wave, i) => phaseNameOf2(wave, i));
  const phaseNameOfNode = /* @__PURE__ */ new Map();
  waves2.forEach((wave, i) => wave.forEach((n) => phaseNameOfNode.set(n.nodeId, phaseNames[i])));
  const actors = nodes.map((n) => ({
    siteId: n.nodeId,
    ordinal: 1,
    ...n.title ? { name: n.title } : {},
    ...n.threadId ? { sessionId: n.threadId } : {},
    status: dagActorStatus(n.status),
    ...phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {},
    ...n.model ? { model: n.model } : {}
  }));
  const runNodes = nodes.map((n) => {
    const { phase, outcome } = dagNodePhase(n.status);
    return {
      siteId: n.nodeId,
      ordinal: 1,
      kind: "ask",
      phase,
      ...outcome ? { outcome } : {},
      actorSiteId: n.nodeId,
      actorOrdinal: 1,
      ...phaseNameOfNode.get(n.nodeId) ? { phaseName: phaseNameOfNode.get(n.nodeId) } : {},
      ...n.instruction ? { instructionsHead: n.instruction.slice(0, 240) } : {}
    };
  });
  return {
    runId: str(run.id) || "run",
    status: dagRunStatus(str(run.status)),
    usage: { spentTokens: 0, nodesUsed: nodes.length },
    actors,
    nodes: runNodes,
    ...phaseNames.length ? { phaseNames } : {}
  };
}
function looksDag(nodes) {
  return (Array.isArray(nodes) ? nodes : []).some(
    (node) => Array.isArray(node?.dependsOn) || node?.after !== void 0 || typeof node?.label === "string" && typeof node?.type === "string" && !node?.nodeId
  );
}
function nodeIdOfPill(pill) {
  if (pill.slot?.siteId) return pill.slot.siteId;
  if (pill.instance?.siteId) return pill.instance.siteId;
  const key = str(pill.key);
  if (!key) return "";
  return (key.startsWith("p-") ? key.slice(2) : key).split("@")[0];
}
function ZcodeRun({ run, dag, onSelect }) {
  const runId = str(run?.id);
  const isDag = dag !== void 0 ? dag === true : looksDag(run?.nodes);
  const built = React.useMemo(() => {
    const viewNodes = toViewNodes(run ?? {}, isDag);
    const nodes = visibleNodes2(viewNodes);
    let graph;
    let runState;
    if (isDag) {
      const waves2 = dagWaves(nodes);
      graph = buildDagGraph(nodes, waves2);
      runState = buildDagRun(run ?? {}, nodes, waves2);
    } else {
      const view = {
        id: runId || "run",
        status: str(run?.status),
        nodes: viewNodes,
        messages: Array.isArray(run?.messages) ? run.messages : []
      };
      graph = localGraph(view);
      runState = localRun(view);
    }
    const model = buildWorkflowTimeline(graph, runState);
    return { graph, runState, model };
  }, [run, runId, isDag]);
  const [landing, setLanding] = React.useState(void 0);
  React.useEffect(() => {
    setLanding(void 0);
  }, [runId]);
  const landOnPhase = React.useCallback((phaseId) => {
    if (phaseId) setLanding({ phaseId, key: `${phaseId}@${Date.now()}` });
  }, []);
  const handleOpenPill = React.useCallback((pill) => {
    const nodeId = nodeIdOfPill(pill);
    if (nodeId) onSelect(nodeId);
  }, [onSelect]);
  const handleOpenActor = React.useCallback((instance) => {
    if (instance?.siteId) onSelect(instance.siteId);
  }, [onSelect]);
  const stations = built.model.stations;
  return /* @__PURE__ */ (0, import_jsx_runtime23.jsxs)("div", { className: "cmc-zcode-run", children: [
    /* @__PURE__ */ (0, import_jsx_runtime23.jsx)("style", { children: ZCODE_RUN_CSS }),
    stations.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime23.jsx)("div", { className: "cmc-zcode-run-empty", children: "暂无节点" }) : /* @__PURE__ */ (0, import_jsx_runtime23.jsxs)(ZcodeIntlProvider, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime23.jsx)("div", { className: "cmc-zcode-run-timeline", children: /* @__PURE__ */ (0, import_jsx_runtime23.jsx)(
        WorkflowTimeline,
        {
          model: built.model,
          onOpenPill: handleOpenPill,
          onOpenMore: (station) => landOnPhase(station.id),
          onSelectStation: (station) => {
            landOnPhase(station.id);
            const pills = station.pills;
            if (pills && pills.length === 1) {
              const nodeId = nodeIdOfPill(pills[0]);
              if (nodeId) onSelect(nodeId);
            }
          }
        }
      ) }),
      /* @__PURE__ */ (0, import_jsx_runtime23.jsx)("div", { className: "cmc-zcode-run-phases", children: /* @__PURE__ */ (0, import_jsx_runtime23.jsx)(
        WorkflowRunPhaseList,
        {
          graph: built.graph,
          model: built.model,
          run: built.runState,
          pendingQuestions: [],
          ...landing ? { landing } : {},
          onOpenActor: handleOpenActor,
          onOpenWorkspace: (phaseId) => landOnPhase(phaseId)
        }
      ) })
    ] })
  ] });
}
var React, import_jsx_runtime23, str, localGraph, localRun, ZCODE_RUN_CSS;
var init_ZcodeRun = __esm({
  "plugins-src/@cmc/workflow-studio/src/ZcodeRun.tsx"() {
    React = __toESM(require("react"), 1);
    init_WorkflowTimeline();
    init_WorkflowRunPhaseList();
    init_timeline_model();
    init_intl();
    init_graph_adapter();
    import_jsx_runtime23 = require("react/jsx-runtime");
    str = (value) => typeof value === "string" ? value : "";
    localGraph = buildLocalGraph;
    localRun = buildLocalRun;
    ZCODE_RUN_CSS = `
.cmc-zcode-run { display: grid; gap: 12px; min-width: 0; color: var(--dsw-alias-label-primary, inherit); font: inherit; container-type: inline-size; container-name: cmc-zcode-run;
  --color-foreground: var(--dsw-alias-label-primary, #1c2a23);
  --color-foreground-subtle: var(--dsw-alias-label-secondary, #4d6156);
  --color-foreground-subtlest: var(--dsw-alias-label-tertiary, #64776b);
  --color-background: var(--dsw-alias-fill-l1, #ffffff);
  --color-surface: var(--dsw-alias-fill-l1, #ffffff);
  --color-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.10));
  --color-hover: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.10));
  --color-border: var(--dsw-alias-border-l1, #dfe7e2);
  --color-border-hover: var(--dsw-alias-border-l1, #b9c6be);
  --color-warning: var(--dsw-alias-state-warning-primary, #b07d17);
  --color-destructive: var(--dsw-alias-state-error-primary, #9a3b31);
  --color-success: var(--dsw-alias-state-success-primary, #1a7f37);
  --color-ring: var(--dsw-alias-state-info-primary, #275a44);
  --color-workflow-trace: var(--dsw-alias-border-l1, #8a9a90);
}
.cmc-zcode-run, .cmc-zcode-run *, .cmc-zcode-run *::before, .cmc-zcode-run *::after { box-sizing: border-box; }
.cmc-zcode-run .wf-motion button {
  appearance: none; border: 0; margin: 0; padding: 0; background-color: transparent;
  color: inherit; font: inherit; text-align: inherit; cursor: pointer; min-height: 0;
}
.cmc-zcode-run .wf-motion button:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .wf-pill-tail > * { grid-area: 1 / 1; }
.cmc-zcode-run .wf-motion button:focus-visible { outline: 2px solid var(--color-ring); outline-offset: -2px; }
.cmc-zcode-run .wf-scroller { scrollbar-width: none; }
.cmc-zcode-run-timeline { min-width: 0; }
.cmc-zcode-run-phases { display: flex; flex-direction: column; min-height: 0; max-height: min(52vh, 600px); border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); overflow: hidden; }
.cmc-zcode-run-empty { padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); color: var(--dsw-alias-label-tertiary, inherit); font-size: 13px; line-height: 1.5; min-width: 0; }
.cmc-zcode-run :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: -2px; }
@container cmc-zcode-run (max-width: 480px) {
  .cmc-zcode-run { gap: 10px; }
  .cmc-zcode-run-phases { max-height: 44vh; }
}
@media (forced-colors: active) {
  .cmc-zcode-run :focus-visible { outline-color: Highlight; }
  .cmc-zcode-run-phases, .cmc-zcode-run-empty { border-color: CanvasText; }
}
/* Tailwind 最小回退（仅 .cmc-zcode-run .wf-motion 内，与本地控制台 workflow-studio.css 同集）：
   DSH 宿主不提供工具类；只覆盖原版组件用到的布局/溢出/定位与颜色类，颜色走上方 --color-* 映射。 */
.cmc-zcode-run .wf-motion.relative, .cmc-zcode-run .wf-motion .relative { position: relative; }
.cmc-zcode-run .wf-motion.absolute, .cmc-zcode-run .wf-motion .absolute { position: absolute; }
.cmc-zcode-run .wf-motion .inset-x-0 { left: 0; right: 0; }
.cmc-zcode-run .wf-motion .inset-y-0 { top: 0; bottom: 0; }
.cmc-zcode-run .wf-motion .left-0 { left: 0; } .cmc-zcode-run .wf-motion .right-0 { right: 0; }
.cmc-zcode-run .wf-motion .top-0 { top: 0; } .cmc-zcode-run .wf-motion .bottom-0 { bottom: 0; }
.cmc-zcode-run .wf-motion .left-4 { left: 16px; } .cmc-zcode-run .wf-motion .top-6 { top: 24px; }
.cmc-zcode-run .wf-motion .left-\\[14px\\] { left: 14px; } .cmc-zcode-run .wf-motion .top-\\[5px\\] { top: 5px; }
.cmc-zcode-run .wf-motion .top-\\[13px\\] { top: 13px; }
.cmc-zcode-run .wf-motion .left-\\[20\\.25px\\] { left: 20.25px; } .cmc-zcode-run .wf-motion .left-\\[20\\.5px\\] { left: 20.5px; }
.cmc-zcode-run .wf-motion.flex, .cmc-zcode-run .wf-motion .flex { display: flex; }
.cmc-zcode-run .wf-motion .inline-flex { display: inline-flex; }
.cmc-zcode-run .wf-motion .grid { display: grid; } .cmc-zcode-run .wf-motion .inline-block { display: inline-block; }
.cmc-zcode-run .wf-motion .contents { display: contents; } .cmc-zcode-run .wf-motion .block { display: block; }
.cmc-zcode-run .wf-motion.flex-1, .cmc-zcode-run .wf-motion .flex-1 { flex: 1 1 0%; }
.cmc-zcode-run .wf-motion.flex-col, .cmc-zcode-run .wf-motion .flex-col { flex-direction: column; }
.cmc-zcode-run .wf-motion .shrink-0 { flex-shrink: 0; } .cmc-zcode-run .wf-motion .shrink { flex-shrink: 1; }
.cmc-zcode-run .wf-motion .basis-0 { flex-basis: 0; }
.cmc-zcode-run .wf-motion .items-center { align-items: center; } .cmc-zcode-run .wf-motion .items-baseline { align-items: baseline; }
.cmc-zcode-run .wf-motion .items-start { align-items: flex-start; }
.cmc-zcode-run .wf-motion .justify-center { justify-content: center; } .cmc-zcode-run .wf-motion .place-items-center { place-items: center; }
.cmc-zcode-run .wf-motion .gap-px, .cmc-zcode-run .wf-motion .gap-x-2 { column-gap: 8px; }
.cmc-zcode-run .wf-motion .gap-1 { gap: 4px; } .cmc-zcode-run .wf-motion .gap-1\\.5 { gap: 6px; }
.cmc-zcode-run .wf-motion .gap-2 { gap: 8px; } .cmc-zcode-run .wf-motion .gap-2\\.5 { gap: 10px; } .cmc-zcode-run .wf-motion .gap-3 { gap: 12px; }
.cmc-zcode-run .wf-motion .gap-\\[3px\\] { gap: 3px; } .cmc-zcode-run .wf-motion .gap-\\[5px\\] { gap: 5px; } .cmc-zcode-run .wf-motion .gap-px { gap: 1px; }
.cmc-zcode-run .wf-motion .grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cmc-zcode-run .wf-motion .col-span-2 { grid-column: span 2 / span 2; }
.cmc-zcode-run .wf-motion.overflow-auto, .cmc-zcode-run .wf-motion .overflow-auto { overflow: auto; }
.cmc-zcode-run .wf-motion .overflow-hidden { overflow: hidden; }
.cmc-zcode-run .wf-motion .overflow-visible { overflow: visible; }
.cmc-zcode-run .wf-motion .overflow-x-auto { overflow-x: auto; } .cmc-zcode-run .wf-motion .overflow-y-hidden { overflow-y: hidden; }
.cmc-zcode-run .wf-motion.min-w-0, .cmc-zcode-run .wf-motion .min-w-0 { min-width: 0; }
.cmc-zcode-run .wf-motion.min-h-0, .cmc-zcode-run .wf-motion .min-h-0 { min-height: 0; }
.cmc-zcode-run .wf-motion .min-w-3 { min-width: 12px; } .cmc-zcode-run .wf-motion .min-w-0\\.5 { min-width: 2px; }
.cmc-zcode-run .wf-motion .min-w-\\[42px\\] { min-width: 42px; } .cmc-zcode-run .wf-motion .max-w-\\[300px\\] { max-width: 300px; }
.cmc-zcode-run .wf-motion .max-w-\\[45\\%\\] { max-width: 45%; }
.cmc-zcode-run .wf-motion .w-full { width: 100%; } .cmc-zcode-run .wf-motion .w-11 { width: 44px; }
.cmc-zcode-run .wf-motion .w-px { width: 1px; } .cmc-zcode-run .wf-motion .w-\\[1\\.5px\\] { width: 1.5px; }
.cmc-zcode-run .wf-motion .h-0 { height: 0; } .cmc-zcode-run .wf-motion .h-px { height: 1px; } .cmc-zcode-run .wf-motion .h-0\\.5 { height: 2px; }
.cmc-zcode-run .wf-motion .h-3 { height: 12px; } .cmc-zcode-run .wf-motion .h-3\\.5 { height: 14px; } .cmc-zcode-run .wf-motion .h-4 { height: 16px; }
.cmc-zcode-run .wf-motion .h-6 { height: 24px; } .cmc-zcode-run .wf-motion .h-8 { height: 32px; } .cmc-zcode-run .wf-motion .h-9 { height: 36px; }
.cmc-zcode-run .wf-motion .h-\\[3px\\] { height: 3px; } .cmc-zcode-run .wf-motion .h-\\[22px\\] { height: 22px; } .cmc-zcode-run .wf-motion .h-full { height: 100%; }
.cmc-zcode-run .wf-motion .size-2 { width: 8px; height: 8px; } .cmc-zcode-run .wf-motion .size-2\\.5 { width: 10px; height: 10px; }
.cmc-zcode-run .wf-motion .size-3 { width: 12px; height: 12px; } .cmc-zcode-run .wf-motion .size-3\\.5 { width: 14px; height: 14px; }
.cmc-zcode-run .wf-motion .size-4 { width: 16px; height: 16px; }
.cmc-zcode-run .wf-motion .size-px { width: 1px; height: 1px; } .cmc-zcode-run .wf-motion .size-\\[11px\\] { width: 11px; height: 11px; }
.cmc-zcode-run .wf-motion .p-1, .cmc-zcode-run .wf-motion .px-1 { padding-left: 4px; padding-right: 4px; }
.cmc-zcode-run .wf-motion .px-2 { padding-left: 8px; padding-right: 8px; }
.cmc-zcode-run .wf-motion .pl-1 { padding-left: 4px; } .cmc-zcode-run .wf-motion .pl-1\\.5 { padding-left: 6px; } .cmc-zcode-run .wf-motion .pl-2 { padding-left: 8px; }
.cmc-zcode-run .wf-motion .pl-\\[39px\\] { padding-left: 39px; }
.cmc-zcode-run .wf-motion .pr-1\\.5 { padding-right: 6px; } .cmc-zcode-run .wf-motion .pr-2 { padding-right: 8px; }
.cmc-zcode-run .wf-motion .pr-2\\.5 { padding-right: 10px; } .cmc-zcode-run .wf-motion .pr-3 { padding-right: 12px; }
.cmc-zcode-run .wf-motion .pt-0\\.5 { padding-top: 2px; } .cmc-zcode-run .wf-motion .pt-2 { padding-top: 8px; } .cmc-zcode-run .wf-motion .pt-2\\.5 { padding-top: 10px; }
.cmc-zcode-run .wf-motion .py-1 { padding-top: 4px; padding-bottom: 4px; } .cmc-zcode-run .wf-motion .py-1\\.5 { padding-top: 6px; padding-bottom: 6px; }
.cmc-zcode-run .wf-motion .pb-3 { padding-bottom: 12px; }
.cmc-zcode-run .wf-motion .ml-1 { margin-left: 4px; } .cmc-zcode-run .wf-motion .ml-px { margin-left: 1px; }
.cmc-zcode-run .wf-motion .ml-\\[3px\\] { margin-left: 3px; } .cmc-zcode-run .wf-motion .ml-\\[26px\\] { margin-left: 26px; }
.cmc-zcode-run .wf-motion .mr-0\\.5 { margin-right: 2px; } .cmc-zcode-run .wf-motion .mr-2 { margin-right: 8px; }
.cmc-zcode-run .wf-motion .mt-0\\.5 { margin-top: 2px; } .cmc-zcode-run .wf-motion .mt-1 { margin-top: 4px; }
.cmc-zcode-run .wf-motion .first\\:mt-0:first-child { margin-top: 0; }
.cmc-zcode-run .wf-motion .mx-3 { margin-left: 12px; margin-right: 12px; }
.cmc-zcode-run .wf-motion .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmc-zcode-run .wf-motion .whitespace-nowrap { white-space: nowrap; }
.cmc-zcode-run .wf-motion .whitespace-pre-wrap { white-space: pre-wrap; } .cmc-zcode-run .wf-motion .break-words { overflow-wrap: break-word; }
.cmc-zcode-run .wf-motion .text-left { text-align: left; } .cmc-zcode-run .wf-motion .text-center { text-align: center; }
.cmc-zcode-run .wf-motion .align-\\[-1px\\] { vertical-align: -1px; }
.cmc-zcode-run .wf-motion .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.cmc-zcode-run .wf-motion .cursor-pointer { cursor: pointer; } .cmc-zcode-run .wf-motion .outline-none { outline: none; }
.cmc-zcode-run .wf-motion .pointer-events-none { pointer-events: none; } .cmc-zcode-run .wf-motion .pointer-events-auto { pointer-events: auto; }
.cmc-zcode-run .wf-motion .rounded-full { border-radius: 999px; } .cmc-zcode-run .wf-motion .rounded-lg { border-radius: 8px; }
.cmc-zcode-run .wf-motion .rounded-md { border-radius: 8px; }
.cmc-zcode-run .wf-motion .rounded-sm { border-radius: 6px; } .cmc-zcode-run .wf-motion .rounded-xs { border-radius: 4px; }
.cmc-zcode-run .wf-motion .border-t { border-top: 1px solid var(--color-border, #dfe7e2); }
.cmc-zcode-run .wf-motion .border-dashed { border-style: dashed; } .cmc-zcode-run .wf-motion .border-\\[1\\.5px\\] { border-width: 1.5px; }
.cmc-zcode-run .wf-motion .border-solid { border-style: solid; }
.cmc-zcode-run .wf-motion .border-current { border-color: currentColor; }
.cmc-zcode-run .wf-motion .border-warning { border-color: var(--color-warning); }
.cmc-zcode-run .wf-motion .border-foreground-subtlest { border-color: var(--color-foreground-subtlest); }
.cmc-zcode-run .wf-motion .text-ui-base { font-size: 14px; } .cmc-zcode-run .wf-motion .text-ui-sm { font-size: 12px; }
.cmc-zcode-run .wf-motion .text-ui-xs { font-size: 10px; } .cmc-zcode-run .wf-motion .text-ui-2xs { font-size: 9px; } .cmc-zcode-run .wf-motion .text-ui-caption { font-size: 13px; }
.cmc-zcode-run .wf-motion .font-medium { font-weight: 600; } .cmc-zcode-run .wf-motion .font-mono { font-family: ui-monospace, Consolas, monospace; }
.cmc-zcode-run .wf-motion .leading-none { line-height: 1; } .cmc-zcode-run .wf-motion .tabular-nums { font-variant-numeric: tabular-nums; }
.cmc-zcode-run .wf-motion .text-foreground { color: var(--color-foreground, #1c2a23); }
.cmc-zcode-run .wf-motion .text-foreground-subtle { color: var(--color-foreground-subtle, #4d6156); }
.cmc-zcode-run .wf-motion .text-foreground-subtlest { color: var(--color-foreground-subtlest, #64776b); }
.cmc-zcode-run .wf-motion .text-destructive { color: var(--color-destructive, #9a3b31); }
.cmc-zcode-run .wf-motion .text-warning { color: var(--color-warning, #b07d17); }
.cmc-zcode-run .wf-motion .text-success { color: var(--color-success); }
.cmc-zcode-run .wf-motion .bg-surface { background: var(--color-surface, #fff); }
.cmc-zcode-run .wf-motion .bg-background { background: var(--color-background, #fff); }
.cmc-zcode-run .wf-motion .bg-transparent { background: transparent; }
.cmc-zcode-run .wf-motion .bg-success { background: var(--color-success); }
.cmc-zcode-run .wf-motion .bg-warning { background: var(--color-warning); }
.cmc-zcode-run .wf-motion .bg-destructive { background: var(--color-destructive); }
.cmc-zcode-run .wf-motion .bg-foreground { background: var(--color-foreground); }
.cmc-zcode-run .wf-motion .bg-foreground-subtlest { background: var(--color-foreground-subtlest); }
.cmc-zcode-run .wf-motion .bg-border { background: var(--color-border); }
.cmc-zcode-run .wf-motion .bg-tag { background: color-mix(in oklab, var(--color-foreground) 8%, transparent); }
.cmc-zcode-run .wf-motion .opacity-70 { opacity: .7; } .cmc-zcode-run .wf-motion .opacity-80 { opacity: .8; }
.cmc-zcode-run .wf-motion .rotate-90 { transform: rotate(90deg); } .cmc-zcode-run .wf-motion .rotate-180 { transform: rotate(180deg); }
.cmc-zcode-run .wf-motion .transition-colors { transition: color var(--wf-t-base, 160ms) var(--wf-ease, ease), background-color var(--wf-t-base, 160ms) var(--wf-ease, ease), border-color var(--wf-t-base, 160ms) var(--wf-ease, ease); }
.cmc-zcode-run .wf-motion .transition-transform { transition: transform var(--wf-t-fast, 120ms) var(--wf-ease, ease); }
.cmc-zcode-run .wf-motion .hover\\:bg-surface:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .hover\\:bg-surface-hover:hover { background-color: var(--color-surface-hover); }
.cmc-zcode-run .wf-motion .hover\\:text-foreground:hover { color: var(--color-foreground); }
.cmc-zcode-run .wf-motion .focus-visible\\:ring-2:focus-visible, .cmc-zcode-run .wf-motion .focus-visible\\:ring-ring\\/40:focus-visible { box-shadow: 0 0 0 2px color-mix(in oklab, var(--color-ring) 40%, transparent); }
.cmc-zcode-run .wf-motion .animate-spin { animation: wf-spin 1s linear infinite; }
@keyframes wf-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .cmc-zcode-run .wf-motion .motion-reduce\\:animate-none { animation: none; }
}
`;
  }
});

// plugins-src/@cmc/workflow-studio/src/client.tsx
var client_exports = {};
__export(client_exports, {
  __cmcWorkflowStudio: () => __cmcWorkflowStudio,
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);

// host-bus.ts
var HostBus = class {
  interactions;
  sessionTail;
  seq = 0;
  pending = /* @__PURE__ */ new Map();
  panels = /* @__PURE__ */ new Map();
  emit(name, detail) {
    return !window.dispatchEvent(new CustomEvent(name, { detail, cancelable: name === "cmc:open-session" }));
  }
  routePanel = (event) => {
    const handlers = this.panels.get(event.detail?.kind);
    if (handlers) for (const handler of [...handlers]) handler(event);
  };
  onPanel(kinds, handler) {
    if (!this.panels.size) window.addEventListener("cmc:open-panel", this.routePanel);
    for (const kind of kinds) {
      const group = this.panels.get(kind) ?? /* @__PURE__ */ new Set();
      group.add(handler);
      this.panels.set(kind, group);
    }
    return () => {
      for (const kind of kinds) {
        const group = this.panels.get(kind);
        if (group?.delete(handler) && !group.size) this.panels.delete(kind);
      }
      if (!this.panels.size) window.removeEventListener("cmc:open-panel", this.routePanel);
    };
  }
  requestWithAck(name, payload, timeoutMs) {
    const sync = name === "cmc:open-file-preview";
    const key = JSON.stringify([name, payload]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const requestId = "cmc-" + Date.now() + "-" + ++this.seq;
    const ackName = `${name}-ack`;
    let done = false, result = null, timer;
    let complete;
    const promise = sync ? void 0 : new Promise((resolve) => {
      complete = resolve;
    });
    if (promise) this.pending.set(key, promise);
    const finish = (ack) => {
      if (done) return;
      done = true;
      result = ack;
      clearTimeout(timer);
      window.removeEventListener(ackName, onAck);
      this.pending.delete(key);
      complete?.(ack);
    };
    const onAck = ({ detail }) => {
      if (detail?.requestId !== requestId) return;
      if ("sessionId" in payload && detail.sessionId && detail.sessionId !== payload.sessionId) return;
      if ("harness" in payload && payload.harness && detail.harness && detail.harness !== payload.harness) return;
      finish(detail);
    };
    try {
      window.addEventListener(ackName, onAck);
      if (!sync) timer = setTimeout(() => finish(null), timeoutMs);
      window.dispatchEvent(new CustomEvent(name, { detail: { ...payload, requestId } }));
    } catch {
      finish(null);
    }
    if (sync) finish(null);
    return promise ?? result;
  }
};
function hostBus() {
  return window.__cmcHost ??= new HostBus();
}

// plugins-src/@cmc/workflow-studio/src/shared.tsx
var import_jsx_runtime24 = require("react/jsx-runtime");
var react_jsx_runtime = require("react/jsx-runtime");
var react = require("react");
function RunGraph(props) {
  const { ZcodeRun: ZcodeRun2 } = (init_ZcodeRun(), __toCommonJS(ZcodeRun_exports));
  return /* @__PURE__ */ (0, import_jsx_runtime24.jsx)(ZcodeRun2, { ...props });
}
var STATUS_LABELS = {
  idle: "待命",
  starting: "启动中",
  accepted: "已提交",
  submitted: "已提交",
  running: "执行中",
  waiting_approval: "等待确认",
  completed: "已完成",
  settled: "已完成",
  done: "已完成",
  failed: "失败",
  errored: "失败",
  error: "执行失败",
  stopped: "已停止",
  cancelled: "已停止",
  skipped: "未执行",
  interrupted: "已中断",
  pending: "待执行",
  queued: "等待中",
  uncertain: "待确认",
  unknown: "状态未知",
  succeeded: "成功",
  blocked: "已阻塞"
};
var ACTIVE_RUN = /* @__PURE__ */ new Set(["running", "waiting_approval"]);
var LIST_POLL_MS = 15e3;
var DETAIL_POLL_MS = 3e3;
var REQUEST_TIMEOUT_MS = 1e4;
var RUNS_PER_WORKFLOW = 20;
var RUNS_CONCURRENCY = 3;
var AUTOMATION_TAB_ID = "@cmc/workflow-studio/right";
var AUTOMATION_TAB_KIND = "cmcAutomation";
var AUTOMATION_TAB_TITLE = "自动化";
var AUTOMATION_OPEN_RIGHT_EVENT = "cmc-workflow-studio:open-right";
var preservedState = {
  tab: "automations",
  selectedRunId: "",
  dagSelectedRunId: "",
  dagComposerOpen: false,
  dagComposerMounted: false,
  dagSeed: null,
  dagSeedNonce: 0,
  autoComposerOpen: false,
  autoComposerMounted: false,
  autoSeedTask: null,
  autoSeedNonce: 0,
  automationFilter: "all",
  scrollTop: 0,
  dagDraft: null,
  automationDraftKey: null,
  automationDraft: null,
  openTarget: null
};
function consumePreservedOpenTarget() {
  const target = preservedState.openTarget;
  preservedState.openTarget = null;
  return target;
}
function preservedAutomationTab() {
  return preservedState.tab;
}
function automationTabDefinition() {
  return { id: AUTOMATION_TAB_ID, kind: AUTOMATION_TAB_KIND, priority: "extension", title: () => AUTOMATION_TAB_TITLE };
}
function WfRefreshIcon() {
  return (0, react_jsx_runtime.jsxs)("svg", {
    width: "15",
    height: "15",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "2",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true",
    focusable: "false",
    children: [
      (0, react_jsx_runtime.jsx)("path", { d: "M20 12a8 8 0 1 1-2.34-5.66" }),
      (0, react_jsx_runtime.jsx)("path", { d: "M20 3v5h-5" })
    ]
  });
}
var AUTOMATION_PANEL_CSS = `
.cmc-workflow-studio-right { container-type: inline-size; container-name: cmc-workflow-studio-right; }
.cmc-workflow-studio-right button, .cmc-workflow-studio-right input, .cmc-workflow-studio-right select { min-height: 24px; }
.cmc-workflow-studio-right :focus-visible { outline: 2px solid var(--dsw-alias-state-info-primary, #2563eb); outline-offset: 2px; }
.cmc-workflow-studio-right [hidden] { display: none !important; }
.cmc-workflow-studio-right button:disabled { opacity: .55; cursor: not-allowed; }
.cmc-wf-icon-btn { display: inline-flex !important; align-items: center; justify-content: center; width: 28px !important; height: 28px !important; padding: 4px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4)) !important; border-radius: 6px !important; background: transparent !important; box-shadow: none !important; color: inherit; flex: none; cursor: pointer; box-sizing: border-box; }
/* ---- 标签导航（协作台 .cmc-huddle-tabs 同规格：灰字、选中蓝字细下划线、透明无边框无阴影无圆角） ---- */
.cmc-wf-tabs { display: flex; flex-wrap: nowrap; gap: 20px; padding: 0 16px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3)); overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scrollbar-width: thin; flex: none; min-width: 0; }
.cmc-wf-tabs > button { position: relative; flex: 0 0 auto; margin: 0; padding: 8px 2px 10px; border: 0 !important; border-radius: 0 !important; background: transparent !important; box-shadow: none !important; color: var(--dsw-alias-label-tertiary, inherit); font: inherit; font-size: 13px; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.cmc-wf-tabs > button:hover { color: var(--dsw-alias-state-info-primary, #2563eb); }
.cmc-wf-tabs > button[aria-selected="true"] { color: var(--dsw-alias-state-info-primary, #2563eb) !important; font-weight: 600; }
.cmc-wf-tabs > button[aria-selected="true"]::after { content: ""; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px; background: currentColor; }
.cmc-wf-tabs > button:focus-visible { outline-offset: -3px; border-radius: 4px; }
/* ---- 工具条（协作台 .cmc-huddle-toolbar 同规格） ---- */
.cmc-wf-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; min-width: 0; }
/* ---- 工作行（协作台 .cmc-huddle-work-card 同规格：主题面板底、极细边、12px 圆角、全宽长行） ---- */
.cmc-wf-run-item { display: block; width: 100%; text-align: left; padding: 12px 14px !important; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; box-sizing: border-box; min-width: 0; margin: 0 0 8px; }
.cmc-wf-run-item[aria-pressed="true"] { background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, transparent)) !important; }
.cmc-wf-task { display: block; width: 100%; text-align: left; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)) !important; border-radius: 12px !important; background: var(--dsw-alias-fill-l1, Canvas) !important; box-shadow: none !important; color: inherit; font: inherit; font-size: 13px; line-height: 1.5; margin: 0 0 8px; box-sizing: border-box; min-width: 0; }
.cmc-wf-task-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.cmc-wf-actions { flex-wrap: wrap; }
.cmc-wf-run-detail { display: grid; grid-template-columns: minmax(0,1fr); gap: 12px; min-width: 0; }
.cmc-wf-saved-item { cursor: default; }
.cmc-wf-saved-item .cmc-zcode-run { margin-top: 12px; }
.cmc-wf-saved-item > div:last-child:not(.cmc-wf-task-actions) { margin-top: 6px; }
.cmc-wf-node[data-status="failed"], .cmc-wf-node[data-status="error"], .cmc-wf-node[data-status="errored"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 45%, transparent) !important; }
.cmc-wf-node[data-status="running"], .cmc-wf-node[data-status="waiting_approval"] { border-color: color-mix(in srgb, #bf8700 55%, transparent) !important; }
/* ---- 协作消息块（25818 .wf-collab-item 形态，底改主题面板色与工作行统一） ---- */
.cmc-wf-collab-item { display: grid; gap: 6px; min-width: 0; padding: 11px 12px; border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35)); border-radius: 12px; background: var(--dsw-alias-fill-l1, Canvas); }
.cmc-wf-msg-route { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; min-width: 0; }
.cmc-wf-msg-route b { color: inherit; font-weight: 600; overflow-wrap: anywhere; }
.cmc-wf-msg-route time { margin-inline-start: auto; font-variant-numeric: tabular-nums; }
.cmc-wf-collab-body { font-size: 13px; line-height: 1.65; min-width: 0; white-space: pre-wrap; }
/* ---- 状态徽章（协作台 .cmc-huddle-state 同规格：颜色 + 形状双重编码） ---- */
.cmc-wf-state { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border: 1px solid transparent; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #888) 14%, transparent); color: var(--dsw-alias-label-tertiary, inherit); font-size: 12px; white-space: nowrap; flex: none; }
.cmc-wf-state::before { flex: none; font-weight: 700; line-height: 1; }
.cmc-wf-state[data-state="running"]::before, .cmc-wf-state[data-state="starting"]::before, .cmc-wf-state[data-state="queued"]::before, .cmc-wf-state[data-state="pending"]::before, .cmc-wf-state[data-state="idle"]::before { content: ""; width: .5em; height: .5em; border-radius: 50%; background: currentColor; }
.cmc-wf-state[data-state="running"], .cmc-wf-state[data-state="completed"], .cmc-wf-state[data-state="settled"], .cmc-wf-state[data-state="ACTIVE"] { color: var(--dsw-alias-state-success-primary, #238636); }
.cmc-wf-state[data-state="completed"]::before, .cmc-wf-state[data-state="settled"]::before, .cmc-wf-state[data-state="succeeded"]::before, .cmc-wf-state[data-state="done"]::before, .cmc-wf-state[data-state="COMPLETED"]::before { content: "✓"; }
.cmc-wf-state[data-state="waiting_approval"] { color: #855300; border-color: color-mix(in srgb, #855300 40%, transparent); background: color-mix(in srgb, #855300 10%, transparent); }
.cmc-wf-state[data-state="waiting_approval"]::before { content: "!"; }
.cmc-wf-state[data-state="failed"], .cmc-wf-state[data-state="error"], .cmc-wf-state[data-state="timeout"] { color: var(--dsw-alias-state-error-primary, #d1242f); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 8%, transparent); }
.cmc-wf-state[data-state="failed"]::before, .cmc-wf-state[data-state="error"]::before, .cmc-wf-state[data-state="timeout"]::before { content: "×"; }
.cmc-wf-state[data-state="interrupted"]::before, .cmc-wf-state[data-state="cancelled"]::before, .cmc-wf-state[data-state="canceled"]::before { content: "■"; }
.cmc-workflow-studio-right div, .cmc-workflow-studio-right span, .cmc-workflow-studio-right p { overflow-wrap: anywhere; }
@container cmc-workflow-studio-right (max-width: 480px) {
  .cmc-wf-title-summary { display: none !important; }
  .cmc-wf-tabs { gap: 14px; }
  .cmc-wf-run-item, .cmc-wf-task { padding: 10px 12px !important; }
}
@container cmc-workflow-studio-right (min-width: 480px) {
  .cmc-wf-saved-item { display: flex !important; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .cmc-wf-saved-main { flex: 1 1 auto; min-width: 0; }
  .cmc-wf-saved-item .cmc-wf-task-actions { margin-top: 0; margin-inline-start: auto; flex: none; }
}
@container cmc-workflow-studio-right (min-width: 720px) {
  .cmc-wf-panel { min-width: 0; }
}
@media (pointer: coarse) {
  .cmc-wf-tabs > button { padding-right: 10px; padding-left: 10px; min-height: 44px; }
}
@media (forced-colors: active) {
  .cmc-wf-run-item, .cmc-wf-task, .cmc-wf-state { border: 1px solid CanvasText; }
  .cmc-wf-tabs > button[aria-selected="true"] { text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 6px; }
  .cmc-wf-tabs > button[aria-selected="true"]::after { background: Highlight; }
  .cmc-workflow-studio-right :focus-visible { outline-color: Highlight; }
}
`;
function statusDotColor(status) {
  const s = str2(status);
  if (["running", "starting", "queued", "accepted", "submitted", "ACTIVE"].includes(s)) return "#0969da";
  if (["waiting_approval", "pending", "uncertain", "blocked", "PAUSED"].includes(s)) return "#bf8700";
  if (["failed", "error", "errored"].includes(s)) return "#d1242f";
  if (["completed", "settled", "succeeded", "done", "COMPLETED"].includes(s)) return "#1a7f37";
  return "#6e7781";
}
function statusIndicator(status, text) {
  const label = text ?? statusLabel(status);
  return (0, react_jsx_runtime.jsx)("span", {
    className: "cmc-wf-state",
    "data-state": str2(status) || "unknown",
    title: `状态：${label}`,
    "aria-label": `状态：${label}`,
    children: label
  });
}
function openAutomationRightTab(ctx) {
  try {
    if (typeof ctx?.sidebarRight?.openTab !== "function") return false;
    ctx.sidebarRight.openTab(AUTOMATION_TAB_KIND);
    return true;
  } catch (error) {
    console.error("[cmc-workflow-studio] 打开右侧自动化页签失败：", error);
    return false;
  }
}
function openAutomationRightPanel(detail) {
  try {
    window.dispatchEvent(new CustomEvent(AUTOMATION_OPEN_RIGHT_EVENT, { detail }));
  } catch {
  }
}
function rememberAutomationOpenDetail(detail) {
  const tab = tabForOpenDetail(detail);
  preservedState.tab = tab;
  const target = normalizeWorkflowOpenDetail(detail);
  if (tab === "workflows" && (target.runId || target.workflowId)) {
    preservedState.openTarget = { workflowId: target.workflowId, runId: target.runId };
  } else {
    preservedState.openTarget = null;
  }
  return tab;
}
var str2 = (v) => typeof v === "string" ? v : "";
var num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
function statusLabel(status) {
  return STATUS_LABELS[status] || status || "待确认";
}
function timeText(value) {
  const raw = typeof value === "number" ? value : Date.parse(str2(value));
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function errorText(error) {
  const message = String(error?.message || error || "").trim();
  if (/ECONNREFUSED|ECONNRESET|fetch failed|Failed to fetch|NetworkError|timeout|超时|timed out|网关请求超时/i.test(message)) {
    return "网关离线，暂时读不到数据";
  }
  return message ? message.slice(0, 200) : "读取失败";
}
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_r, reject) => setTimeout(() => reject(new Error("网关请求超时")), ms))
  ]);
}
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(concurrency || 1, items.length || 1));
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}
function normalizeWorkflowOpenDetail(detail) {
  if (!detail || typeof detail !== "object") return { workflowId: "", runId: "" };
  return { workflowId: str2(detail.workflowId), runId: str2(detail.runId) };
}
async function gatewayApi(method, fullPath, body) {
  const bridge = window.dshChat;
  if (bridge && typeof bridge.api === "function") {
    return body === void 0 ? bridge.api(method, fullPath) : bridge.api(method, fullPath, body);
  }
  const headers = {};
  try {
    const token = window.localStorage?.getItem("cmc.token") || "";
    if (token) headers.Authorization = "Bearer " + token;
  } catch {
  }
  const init = { method, headers, credentials: "same-origin" };
  if (body !== void 0) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await window.fetch(fullPath, init);
  let data = null;
  try {
    data = await response.json();
  } catch {
  }
  if (!response.ok) {
    const message = typeof data?.error === "string" ? data.error : data?.error?.message;
    throw new Error(message || `请求失败（${response.status}）`);
  }
  return data;
}
function studioApi(method, path, body) {
  return gatewayApi(method, "/api/console-management/workflow-studio/" + path, body);
}
function automationApi(method, path, body) {
  return gatewayApi(method, "/api/automations" + (path || ""), body);
}
function tabForOpenDetail(detail) {
  if (detail && typeof detail === "object") {
    if (str2(detail.runId) || str2(detail.workflowId)) return "workflows";
    if (detail.tab === "automations" || detail.tab === "workflows") return detail.tab;
  }
  return "automations";
}
var styles = {
  trigger: {
    fontSize: "12px",
    padding: "2px 6px",
    borderRadius: "6px",
    border: "1px solid transparent",
    background: "transparent",
    cursor: "pointer",
    color: "inherit",
    display: "flex",
    width: "100%",
    boxSizing: "border-box",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "4px",
    textAlign: "left",
    whiteSpace: "nowrap"
  },
  dot: { width: "7px", height: "7px", borderRadius: "50%", background: "#3fb950", flex: "none" },
  badge: {
    minWidth: "16px",
    padding: "0 6px",
    borderRadius: "8px",
    fontSize: "12px",
    lineHeight: "18px",
    background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))",
    color: "inherit",
    textAlign: "center",
    flex: "none"
  },
  rightShell: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: "0",
    overflowY: "hidden",
    overflowX: "hidden",
    boxSizing: "border-box",
    color: "inherit",
    padding: "0px",
    fontSize: "13px",
    lineHeight: "20px"
  },
  panelRoot: { display: "flex", flexDirection: "column", flex: "1", minHeight: "0", height: "100%", minWidth: "0" },
  topBar: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "8px 16px",
    flexWrap: "nowrap",
    overflow: "hidden",
    minWidth: "0",
    boxSizing: "border-box",
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    flex: "none"
  },
  headTitle: { fontSize: "15px", fontWeight: 600, lineHeight: "20px", whiteSpace: "nowrap", flex: "none" },
  iconButton: {
    fontSize: "12px",
    padding: "4px",
    borderRadius: "6px",
    cursor: "pointer",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    flex: "none",
    lineHeight: "18px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "28px",
    height: "28px",
    boxSizing: "border-box"
  },
  scrollPane: {
    flex: "1 1 auto",
    minHeight: "0",
    overflowY: "auto",
    overflowX: "hidden",
    boxSizing: "border-box",
    minWidth: "0"
  },
  contentPad: { padding: "8px 16px", boxSizing: "border-box", minWidth: "0" },
  tabRow: {
    display: "flex",
    gap: "20px",
    padding: "0 16px",
    flexWrap: "nowrap",
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "thin",
    borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    flex: "none",
    minWidth: "0"
  },
  tabButton: {
    fontSize: "13px",
    padding: "8px 2px 10px",
    borderRadius: "0",
    cursor: "pointer",
    border: "0",
    background: "transparent",
    color: "var(--dsw-alias-label-tertiary, inherit)",
    whiteSpace: "nowrap",
    lineHeight: "1.2",
    position: "relative",
    flex: "0 0 auto",
    margin: "0"
  },
  tabButtonActive: {
    color: "var(--dsw-alias-state-info-primary, #2563eb)",
    fontWeight: 600,
    background: "transparent",
    border: "0",
    borderRadius: "0",
    boxShadow: "none"
  },
  actionRow: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px", alignItems: "center" },
  row: {
    display: "block",
    width: "100%",
    textAlign: "left",
    cursor: "pointer",
    background: "transparent",
    border: "0",
    borderRadius: "6px",
    padding: "8px",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    boxSizing: "border-box",
    overflowWrap: "anywhere"
  },
  rowMeta: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: "18px", overflowWrap: "anywhere" },
  note: { color: "var(--dsw-alias-label-tertiary, inherit)", padding: "8px 2px" },
  error: { color: "var(--dsw-alias-state-error-primary, #d1242f)", padding: "8px 2px" },
  smallButton: {
    fontSize: "12px",
    padding: "4px 8px",
    borderRadius: "6px",
    cursor: "pointer",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    flex: "none",
    lineHeight: "18px"
  },
  sectionTitle: { fontWeight: 600, margin: "8px 2px 4px", fontSize: "13px", lineHeight: "20px" },
  detailBox: {
    marginTop: "8px",
    borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3))",
    paddingTop: "8px",
    minWidth: "0"
  },
  barTrack: {
    height: "6px",
    borderRadius: "3px",
    background: "var(--dsw-alias-fill-l2, rgba(128,128,128,.25))",
    overflow: "hidden",
    margin: "6px 0 2px"
  },
  barFill: { height: "100%", background: "#3fb950" },
  // 节点/审批块：与工作行同底同边，标题行在上、内容折叠在下。
  nodeRow: {
    display: "grid",
    gap: "8px",
    padding: "12px 14px",
    marginBottom: "8px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    borderRadius: "12px",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    minWidth: "0",
    overflowWrap: "anywhere",
    boxSizing: "border-box"
  },
  // 工作行（协作台 .cmc-huddle-work-card 同规格）：面板底、极细边、12px 圆角、全宽。
  runItem: {
    display: "block",
    width: "100%",
    textAlign: "left",
    padding: "12px 14px",
    margin: "0 0 8px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    borderRadius: "12px",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    boxSizing: "border-box",
    minWidth: "0"
  },
  runItemActive: {
    background: "color-mix(in srgb, var(--dsw-alias-state-info-primary, #3b82f6) 12%, var(--dsw-alias-fill-l1, Canvas))"
  },
  // 定时任务行卡片：与工作行同规格（块级全宽，动作行在元信息之下）。
  taskCard: {
    padding: "12px 14px",
    marginBottom: "8px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))",
    borderRadius: "12px",
    background: "var(--dsw-alias-fill-l1, Canvas)",
    minWidth: "0",
    overflowWrap: "anywhere",
    boxSizing: "border-box"
  },
  pre: { whiteSpace: "pre-wrap", wordBreak: "break-word", overflowWrap: "anywhere", margin: "4px 0", fontSize: "13px", lineHeight: "20px" },
  input: {
    display: "block",
    width: "100%",
    boxSizing: "border-box",
    margin: "4px 0 8px",
    padding: "6px 8px",
    borderRadius: "6px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4))",
    background: "transparent",
    color: "inherit",
    fontSize: "13px",
    lineHeight: "20px",
    minHeight: "28px"
  },
  fieldLabel: { display: "block", fontWeight: 600, margin: "8px 0 0", fontSize: "13px", lineHeight: "20px" },
  fieldError: { color: "var(--dsw-alias-state-error-primary, #d1242f)", fontSize: "12px", lineHeight: "16px", margin: "2px 0 6px" },
  checkRow: { display: "flex", alignItems: "center", gap: "8px", margin: "4px 0", flexWrap: "wrap" },
  nodeFieldset: {
    border: "0",
    borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))",
    padding: "8px 0",
    margin: "8px 0",
    minWidth: "0"
  }
};
function progressBar(run) {
  const { done, total } = run.progress || { done: 0, total: 0 };
  if (!total) return null;
  const pct = Math.min(100, Math.round(done / total * 100));
  return (0, react_jsx_runtime.jsxs)("div", {
    "aria-label": `进度 ${done}/${total}`,
    children: [
      (0, react_jsx_runtime.jsx)("div", { style: styles.barTrack, children: [
        (0, react_jsx_runtime.jsx)("div", { style: { ...styles.barFill, width: pct + "%" } })
      ] }),
      (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: `${done}/${total} 步${run.failedCount ? ` · ${run.failedCount} 步失败` : ""}` })
    ]
  });
}

// plugins-src/@cmc/workflow-studio/src/workflow.tsx
var import_jsx_runtime25 = require("react/jsx-runtime");
function TemplatePreview({ workflow }) {
  const [open, setOpen] = react.useState(false);
  const [selected, select] = react.useState("");
  const node = workflow.nodes.find((n) => n.nodeId === selected) || workflow.nodes[0];
  return /* @__PURE__ */ (0, import_jsx_runtime25.jsxs)("div", { style: { flexBasis: "100%", minWidth: 0 }, children: [
    /* @__PURE__ */ (0, import_jsx_runtime25.jsxs)("button", { type: "button", style: styles.smallButton, "aria-expanded": open, onClick: () => setOpen(!open), children: [
      open ? "收起流程" : "预览流程",
      " · ",
      workflow.nodes.length,
      " 步"
    ] }),
    open && /* @__PURE__ */ (0, import_jsx_runtime25.jsxs)(import_jsx_runtime25.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime25.jsx)(RunGraph, { run: workflow, onSelect: select }),
      /* @__PURE__ */ (0, import_jsx_runtime25.jsxs)("div", { className: "cmc-wf-node", style: styles.nodeRow, children: [
        /* @__PURE__ */ (0, import_jsx_runtime25.jsx)("strong", { children: node.title || node.nodeId }),
        /* @__PURE__ */ (0, import_jsx_runtime25.jsx)("div", { style: styles.rowMeta, children: [node.model, node.effort].filter(Boolean).join(" · ") }),
        node.instruction && /* @__PURE__ */ (0, import_jsx_runtime25.jsx)("p", { style: styles.pre, children: node.instruction }),
        node.acceptance && /* @__PURE__ */ (0, import_jsx_runtime25.jsxs)("p", { style: styles.rowMeta, children: [
          "验收：",
          node.acceptance
        ] })
      ] })
    ] })
  ] });
}
function newStartRequestId() {
  let suffix = "";
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) suffix = uuid;
  } catch {
  }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return ("wf-start-" + Date.now().toString(36) + "-" + suffix).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}
function startBodyFor(workflow, requestId) {
  return { workflowId: workflow.id, requestId, expectedProjectPath: str2(workflow.projectPath) };
}
function normalizeWorkflows(payload) {
  return (Array.isArray(payload?.workflows) ? payload.workflows : []).filter((w) => w && typeof w.id === "string" && w.id).map((w) => ({
    id: w.id,
    title: str2(w.title) || "工作流",
    projectPath: str2(w.projectPath),
    nodes: (Array.isArray(w.definition?.steps) ? w.definition.steps : []).filter((n) => n && !n.hidden && n.visible !== false).map(normalizeNode).filter((n) => n.nodeId)
  }));
}
function normalizeRuns(payload, workflowTitle) {
  return (Array.isArray(payload?.runs) ? payload.runs : []).filter((r2) => r2 && typeof r2.id === "string" && r2.id).map((r2) => ({
    id: r2.id,
    workflowId: str2(r2.workflowId),
    workflowTitle: str2(workflowTitle),
    title: str2(r2.goal) || str2(workflowTitle) || "运行",
    status: str2(r2.status),
    projectPath: str2(r2.projectPath),
    createdAt: r2.createdAt || "",
    finishedAt: r2.finishedAt || "",
    updatedAt: r2.updatedAt || "",
    progress: r2.progress && typeof r2.progress === "object" ? { done: num(r2.progress.done), total: num(r2.progress.total) } : null
  }));
}
function normalizeNode(node) {
  return {
    nodeId: str2(node?.nodeId) || str2(node?.id),
    ordinal: num(node?.ordinal),
    title: str2(node?.title),
    status: str2(node?.status),
    model: str2(node?.model),
    effort: str2(node?.effort),
    activity: str2(node?.activity),
    acceptance: str2(node?.acceptance),
    instruction: str2(node?.instruction),
    output: str2(node?.output),
    error: str2(node?.error),
    threadId: str2(node?.threadId),
    parallelGroup: str2(node?.parallelGroup)
  };
}
function normalizeRunDetail(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.id !== "string") return null;
  const nodes = (Array.isArray(payload.nodes) ? payload.nodes : []).filter((n) => !n?.hidden && n?.visible !== false).map(normalizeNode).filter((n) => n.nodeId);
  const progress = payload.progress && typeof payload.progress === "object" && num(payload.progress.total) > 0 ? { done: num(payload.progress.done), total: num(payload.progress.total) } : { done: nodes.filter((n) => n.status === "completed").length, total: nodes.length };
  return {
    id: payload.id,
    workflowId: str2(payload.workflowId),
    status: str2(payload.status),
    goal: str2(payload.goal),
    projectPath: str2(payload.projectPath),
    error: str2(payload.error),
    activeNodeId: str2(payload.activeNodeId),
    createdAt: payload.createdAt || "",
    finishedAt: payload.finishedAt || "",
    nodes,
    progress,
    failedCount: nodes.filter((n) => n.status === "failed").length,
    approvals: (Array.isArray(payload.approvals) ? payload.approvals : []).filter((a) => a && typeof a.id === "string" && a.id).map((a) => ({ id: a.id, title: str2(a.title) || "需要你的确认", detail: str2(a.detail) })),
    messages: (Array.isArray(payload.messages) ? payload.messages : []).filter((m) => m && typeof m.text === "string").map((m) => ({
      id: str2(m.id),
      from: str2(m.from),
      to: str2(m.to),
      text: m.text,
      createdAt: m.createdAt || ""
    }))
  };
}
function parseApprovalQuestions(approval) {
  try {
    const detail = JSON.parse(approval?.detail || "{}");
    return Array.isArray(detail?.questions) ? detail.questions : [];
  } catch {
    return [];
  }
}
function canRetryNode(run, node) {
  return Boolean(run && node && ["failed", "stopped", "skipped", "uncertain"].includes(node.status) && !ACTIVE_RUN.has(run.status));
}
function activeNodes(run) {
  return (run?.nodes || []).filter((n) => n.status === "running" || n.status === "waiting_approval");
}
function openHuddleForRun(run) {
  const runId = str2(run?.id) || str2(run?.runId);
  if (!runId) return;
  const workflowId = str2(run?.workflowId);
  const detail = { groupId: "workflow:" + runId, runId, ...workflowId ? { workflowId } : {} };
  window.dispatchEvent(new CustomEvent("cmc-huddle:open", { detail }));
}
function ApprovalCard({ approval, runId, onDone, onError }) {
  const [busy, setBusy] = react.useState(false);
  const [answers, setAnswers] = react.useState({});
  const questions = parseApprovalQuestions(approval);
  const act = async (body) => {
    setBusy(true);
    try {
      await withTimeout(studioApi("POST", "runs/approve", body), REQUEST_TIMEOUT_MS);
      onDone();
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (0, react_jsx_runtime.jsxs)("div", { style: styles.nodeRow, role: "group", "aria-label": approval.title, children: [
    (0, react_jsx_runtime.jsx)("b", { children: approval.title }),
    approval.detail && !questions.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: approval.detail }) : null,
    questions.length ? (0, react_jsx_runtime.jsxs)("form", {
      onSubmit: (event) => {
        event.preventDefault();
        void act({ runId, approvalId: approval.id, answers });
      },
      children: [
        questions.map((q, i) => {
          const qid = str2(q.id) || String(i);
          return (0, react_jsx_runtime.jsxs)("label", { style: { display: "block" }, children: [
            (0, react_jsx_runtime.jsx)("span", { children: str2(q.question) || str2(q.header) || "请回答" }),
            (0, react_jsx_runtime.jsx)("input", {
              style: styles.input,
              required: true,
              autoComplete: "off",
              value: answers[qid] || "",
              onChange: (e) => setAnswers({ ...answers, [qid]: e.target.value })
            })
          ] }, qid);
        }),
        (0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: "提交回答" })
      ]
    }) : (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
      (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        disabled: busy,
        onClick: () => void act({ runId, approvalId: approval.id, decision: "accept" }),
        children: "允许"
      }),
      (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        disabled: busy,
        onClick: () => void act({ runId, approvalId: approval.id, decision: "decline" }),
        children: "拒绝"
      })
    ] })
  ] });
}
function nodeDetail(run, node, handlers) {
  if (!node) return (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无步骤记录" });
  const retry = canRetryNode(run, node);
  const activity = node.activity && ACTIVE_RUN.has(node.status) ? "正在：" + node.activity : node.status === "running" ? "执行中…" : node.status === "waiting_approval" ? "等待确认权限" : "";
  const modelLine = [node.model, node.effort].filter(Boolean).join(" · ");
  return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-node", "data-status": node.status, style: styles.nodeRow, children: [
    (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
      (0, react_jsx_runtime.jsx)("b", { children: `${node.ordinal ? node.ordinal + ". " : ""}${node.title || node.nodeId}` }),
      statusIndicator(node.status),
      activity ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: activity }) : null,
      modelLine ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: modelLine }) : null
    ] }),
    node.acceptance ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "验收：" + node.acceptance }) : null,
    node.instruction ? (0, react_jsx_runtime.jsxs)("details", { children: [
      (0, react_jsx_runtime.jsx)("summary", { children: "任务说明" }),
      (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.instruction })
    ] }) : null,
    node.output ? (0, react_jsx_runtime.jsxs)("details", { children: [
      (0, react_jsx_runtime.jsx)("summary", { children: "查看输出" }),
      (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.output })
    ] }) : null,
    node.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: node.error }) : null,
    node.status === "uncertain" ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "原请求已保留，核对后继续，不会直接重发。" }) : null,
    node.threadId || retry ? (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
      node.threadId ? (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        onClick: () => handlers.openSession(node.threadId),
        children: "打开会话"
      }) : null,
      retry ? (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        disabled: handlers.busy,
        onClick: () => handlers.retryNode(node.nodeId),
        children: node.status === "uncertain" ? "核对并继续" : "重试此步"
      }) : null
    ] }) : null
  ] });
}
function WorkflowView({
  dagSelectedRunId,
  selectedRunId,
  error,
  runs,
  workflows,
  dagRuns,
  startingIds,
  detail,
  detailError,
  actionError,
  actionBusy,
  selectedNode,
  handlers,
  titleOf,
  loadList,
  loadDetail,
  openRun,
  startWorkflow,
  runAction,
  setActionError,
  setSelectedNodeId
}) {
  return dagSelectedRunId ? null : !selectedRunId && error && !runs ? (0, react_jsx_runtime.jsxs)("div", { children: [
    (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }),
    (0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: () => void loadList(false, true), children: "重新读取" })
  ] }) : !runs && !selectedRunId ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取工作流…" }) : (0, react_jsx_runtime.jsxs)("div", { children: [
    error ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: error }) : null,
    !selectedRunId && !workflows?.length && !dagRuns?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "还没有工作流。" }) : null,
    !selectedRunId && workflows?.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
      (0, react_jsx_runtime.jsx)("div", { style: styles.sectionTitle, children: "已保存的工作流" }),
      workflows.map((w) => {
        const busy = Boolean(startingIds[w.id]);
        const activeRun = (runs || []).find((r2) => r2.workflowId === w.id && ACTIVE_RUN.has(r2.status)) || null;
        const active = Boolean(activeRun);
        return (0, react_jsx_runtime.jsxs)("div", {
          className: "cmc-wf-run-item cmc-wf-saved-item",
          style: styles.runItem,
          children: [
            (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-saved-main", style: { minWidth: "0" }, children: [
              (0, react_jsx_runtime.jsx)("strong", { style: { display: "block", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: w.title, children: w.title }),
              (0, react_jsx_runtime.jsx)("div", { style: { ...styles.rowMeta, display: "block", marginTop: "4px" }, children: w.projectPath || "无绑定项目" })
            ] }),
            (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, children: [
              (0, react_jsx_runtime.jsx)("button", {
                type: "button",
                style: styles.smallButton,
                disabled: busy,
                title: activeRun ? "打开正在执行的运行" : "启动这个工作流",
                onClick: () => {
                  if (activeRun) openRun(activeRun);
                  else void startWorkflow(w);
                },
                children: busy ? "启动中…" : activeRun ? "打开运行" : "启动"
              })
            ] }),
            w.nodes.length ? /* @__PURE__ */ (0, import_jsx_runtime25.jsx)(TemplatePreview, { workflow: w }) : null
          ]
        }, w.id);
      })
    ] }) : null,
    !selectedRunId && runs?.length ? /* @__PURE__ */ (0, import_jsx_runtime25.jsx)("div", { style: styles.sectionTitle, children: "运行记录" }) : null,
    selectedRunId ? null : runs?.length ? runs.map((run) => (0, react_jsx_runtime.jsxs)("button", {
      type: "button",
      className: "cmc-wf-run-item",
      style: { ...styles.row, ...styles.runItem, ...selectedRunId === run.id ? styles.runItemActive : {} },
      "aria-pressed": selectedRunId === run.id ? "true" : "false",
      onClick: () => openRun(run),
      children: [
        (0, react_jsx_runtime.jsx)("strong", { style: { display: "block", width: "100%", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: run.title, children: run.title }),
        (0, react_jsx_runtime.jsxs)("span", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
          run.workflowTitle && run.workflowTitle !== run.title ? (0, react_jsx_runtime.jsx)("span", { style: styles.badge, children: run.workflowTitle }) : null,
          statusIndicator(run.status),
          (0, react_jsx_runtime.jsx)("small", { style: styles.rowMeta, children: [
            run.progress && run.progress.total ? `${run.progress.done}/${run.progress.total} 步 · ` : "",
            timeText(run.createdAt),
            run.finishedAt ? " · 结束 " + timeText(run.finishedAt) : ""
          ] })
        ] })
      ]
    }, run.id)) : workflows?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "还没有运行记录。" }) : null,
    actionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: actionError }) : null,
    selectedRunId ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-run-detail", style: styles.detailBox, "aria-live": "polite", children: [
      detailError && !detail ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError }) : !detail ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取运行详情…" }) : (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }, children: [
          (0, react_jsx_runtime.jsx)("strong", { style: { fontWeight: 600, fontSize: "14px", lineHeight: "1.35", overflowWrap: "anywhere", minWidth: "0" }, children: detail.goal || "运行详情" }),
          statusIndicator(detail.status),
          (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: timeText(detail.createdAt) }),
          (0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
          (0, react_jsx_runtime.jsx)("button", {
            type: "button",
            style: styles.smallButton,
            onClick: () => openHuddleForRun(detail),
            children: "查看协作台"
          }),
          ACTIVE_RUN.has(detail.status) ? (0, react_jsx_runtime.jsx)("button", {
            type: "button",
            style: styles.smallButton,
            disabled: actionBusy,
            onClick: () => void runAction("runs/stop", { runId: detail.id }),
            children: "停止"
          }) : null
        ] }),
        progressBar(detail),
        detail.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: detail.error }) : null,
        detailError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: detailError }) : null,
        detail.approvals.map((approval) => (0, react_jsx_runtime.jsx)(ApprovalCard, {
          approval,
          runId: detail.id,
          onDone: () => void loadDetail(detail.id, true),
          onError: setActionError
        }, approval.id)),
        detail.nodes.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
          /* @__PURE__ */ (0, import_jsx_runtime25.jsx)(RunGraph, { run: detail, onSelect: setSelectedNodeId }, detail.id),
          nodeDetail(detail, selectedNode, handlers)
        ] }) : (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无步骤记录" }),
        detail.messages.length ? (0, react_jsx_runtime.jsxs)("details", { open: true, children: [
          (0, react_jsx_runtime.jsxs)("summary", { children: [
            "协作消息",
            (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: ` ${detail.messages.length} 条` })
          ] }),
          detail.messages.map((m, i) => (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-collab-item", style: { margin: "6px 0" }, children: [
            (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-msg-route", children: [
              (0, react_jsx_runtime.jsx)("b", { children: `${titleOf(m.from)} → ${titleOf(m.to)}` }),
              (0, react_jsx_runtime.jsx)("time", { style: styles.rowMeta, children: timeText(m.createdAt) })
            ] }),
            (0, react_jsx_runtime.jsx)("div", { className: "cmc-wf-collab-body", children: m.text })
          ] }, m.id || String(i)))
        ] }) : null
      ] })
    ] }) : null
  ] });
}

// plugins-src/@cmc/workflow-studio/src/dag.tsx
var import_jsx_runtime26 = require("react/jsx-runtime");
var DAG_ACTIVE_RUN = /* @__PURE__ */ new Set(["queued", "running"]);
var DAG_NODE_TYPES = ["agent", "diff", "condition", "barrier", "handoff", "build", "test", "verify"];
var DAG_COMMAND_TYPES = ["build", "test", "verify"];
var DAG_TYPE_LABELS = {
  agent: "代理",
  diff: "差异",
  condition: "条件",
  barrier: "汇合",
  handoff: "交接",
  build: "npm run build",
  test: "npm run test",
  verify: "npm run verify"
};
var DAG_CONTEXT_LABELS = { none: "不带上下文", handoff: "交接摘要", selective: "指定路径" };
var DAG_MODE_LABELS = { all_success: "全部成功", all_settled: "全部结束", any_success: "任一成功" };
var DAG_CONDITION_LABELS = { success: "成功", exitCode: "退出码", "diffStat.filesChanged": "变更文件数", status: "状态" };
var DAG_STATUS_VALUES = ["succeeded", "failed", "blocked", "skipped", "cancelled"];
var DAG_MODEL_TYPES = /* @__PURE__ */ new Set(["agent"]);
var DAG_TEXT_CAP = 2e5;
function DagRunInspector({ run }) {
  const [selected, select] = react.useState("");
  const node = run.nodes.find((n) => n.id === selected) || run.nodes.find((n) => ["running", "failed", "blocked"].includes(n.status)) || run.nodes[0];
  return /* @__PURE__ */ (0, import_jsx_runtime26.jsxs)(import_jsx_runtime26.Fragment, { children: [
    /* @__PURE__ */ (0, import_jsx_runtime26.jsx)(RunGraph, { dag: true, run, onSelect: select }),
    dagNodeDetail(run, node, { openDagBatch: openHuddleForDagBatch })
  ] });
}
function normalizeDagCatalog(payload) {
  const parents = (Array.isArray(payload?.parents) ? payload.parents : []).filter((p) => p && typeof p.id === "string" && p.id).map((p) => ({
    id: p.id,
    title: str2(p.title) || "主会话",
    projectPath: str2(p.projectPath),
    commandTypes: DAG_COMMAND_TYPES.filter((t) => Array.isArray(p.commandTypes) && p.commandTypes.includes(t))
  }));
  const models = (Array.isArray(payload?.models) ? payload.models : []).filter((m) => m && typeof m.model === "string" && m.model).map((m) => ({
    model: m.model,
    name: str2(m.name) || m.model,
    reasoningEfforts: [...new Set((Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : []).filter((e) => typeof e === "string" && e))]
  }));
  const offered = new Set((Array.isArray(payload?.types) ? payload.types : []).filter((t) => typeof t === "string"));
  return { parents, models, types: DAG_NODE_TYPES.filter((t) => offered.has(t)) };
}
function dagTypesForParent(catalog, parentId) {
  if (!catalog) return [];
  const offered = Array.isArray(catalog.types) && catalog.types.length ? new Set(catalog.types) : new Set(DAG_NODE_TYPES);
  const parent = (catalog.parents || []).find((p) => p.id === parentId);
  const commandTypes = parent && Array.isArray(parent.commandTypes) ? parent.commandTypes : [];
  return DAG_NODE_TYPES.filter((t) => offered.has(t) && (!DAG_COMMAND_TYPES.includes(t) || commandTypes.includes(t)));
}
function normalizeDagCondition(condition) {
  if (!condition || typeof condition !== "object") return null;
  const out = { field: str2(condition.field) };
  if (typeof condition.equals === "boolean" || typeof condition.equals === "number" || typeof condition.equals === "string" && condition.equals.length <= 256) out.equals = condition.equals;
  if (condition.gt !== void 0 && condition.gt !== null && condition.gt !== "") out.gt = Number(condition.gt);
  return out.field ? out : null;
}
function normalizeDagNode(node) {
  if (!node || typeof node !== "object") return null;
  const evidence = typeof node.evidence === "string" ? node.evidence : node.evidence ? JSON.stringify(node.evidence) : "";
  return {
    id: str2(node.id) || str2(node.nodeId),
    type: str2(node.type),
    dependsOn: (Array.isArray(node.dependsOn) ? node.dependsOn : []).filter((d) => typeof d === "string" && d),
    label: str2(node.label) || str2(node.title),
    model: str2(node.model),
    effort: str2(node.effort),
    text: str2(node.text),
    contextMode: str2(node.contextMode),
    mode: str2(node.mode),
    paths: (Array.isArray(node.paths) ? node.paths : []).filter((p) => typeof p === "string" && p),
    condition: normalizeDagCondition(node.condition),
    status: str2(node.status),
    taskId: str2(node.taskId),
    batchId: str2(node.batchId),
    summary: str2(node.summary),
    error: str2(node.error),
    evidence,
    waitingReason: str2(node.waitingReason),
    leasePaths: (Array.isArray(node.leasePaths) ? node.leasePaths : []).filter((p) => typeof p === "string" && p),
    ...node.autoAcceptance === true ? { autoAcceptance: true } : {}
  };
}
function normalizeDagRun(run) {
  if (!run || typeof run !== "object" || typeof run.id !== "string" || !run.id) return null;
  const nodes = (Array.isArray(run.nodes) ? run.nodes : []).map(normalizeDagNode).filter(Boolean).filter((n) => n.id);
  return {
    id: run.id,
    title: str2(run.title) || str2(run.goal) || "编排运行",
    parentId: str2(run.parentId),
    projectPath: str2(run.projectPath),
    wakeOn: str2(run.wakeOn),
    status: str2(run.status),
    batchId: str2(run.batchId),
    error: str2(run.error),
    createdAt: run.createdAt || "",
    updatedAt: run.updatedAt || "",
    finishedAt: run.finishedAt || "",
    nodes,
    ...typeof run.autoAccept === "boolean" ? { autoAccept: run.autoAccept } : {},
    progress: nodes.length ? { done: nodes.filter((n) => n.status === "succeeded").length, total: nodes.length } : null
  };
}
function normalizeDagRuns(payload) {
  return (Array.isArray(payload?.runs) ? payload.runs : []).map(normalizeDagRun).filter(Boolean);
}
function normalizeDagDetail(payload) {
  return normalizeDagRun(payload?.run && typeof payload.run === "object" ? payload.run : payload);
}
function dagPathsFromText(text) {
  return [...new Set(str2(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}
function createDagNode(key, type, defaultModel) {
  const nodeType = type || "agent";
  return {
    key,
    type: nodeType,
    label: "",
    text: "",
    summary: "",
    model: nodeType === "agent" ? defaultModel || "" : "",
    effort: "",
    contextMode: "none",
    pathsText: "",
    mode: "all_success",
    conditionField: "success",
    conditionEquals: "true",
    conditionGt: "0",
    dependsOn: []
  };
}
function createDagDraft(catalog) {
  return {
    title: "",
    wakeOn: "all",
    autoAccept: true,
    parentId: catalog?.parents?.[0]?.id || "",
    nodes: [createDagNode("n1", "agent", catalog?.models?.[0]?.model || "")]
  };
}
function draftFromDagRun(run, catalog) {
  const srcNodes = (Array.isArray(run?.nodes) ? run.nodes : []).filter((node) => node?.autoAcceptance !== true);
  const used = /* @__PURE__ */ new Set();
  let seq = 0;
  const keyFor = (node) => {
    let key = str2(node?.id);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(key) || used.has(key)) {
      do {
        seq += 1;
        key = "n" + seq;
      } while (used.has(key));
    } else {
      const match = /^n(\d+)$/.exec(key);
      if (match) seq = Math.max(seq, Number(match[1]));
    }
    used.add(key);
    return key;
  };
  const keys = srcNodes.map(keyFor);
  const keyByOldId = new Map(srcNodes.map((node, i) => [str2(node?.id), keys[i]]));
  const firstModel = catalog?.models?.[0]?.model || "";
  const nodes = srcNodes.map((node, i) => {
    const type = DAG_NODE_TYPES.includes(node?.type) ? node.type : "agent";
    const draft = createDagNode(keys[i], type, type === "agent" ? str2(node?.model) || firstModel : "");
    draft.label = str2(node?.label);
    draft.text = str2(node?.text);
    draft.summary = str2(node?.summary) || str2(node?.text);
    if (type === "agent") {
      draft.model = str2(node?.model) || firstModel;
      draft.effort = str2(node?.effort);
      draft.contextMode = ["none", "handoff", "selective"].includes(node?.contextMode) ? node.contextMode : "none";
    }
    draft.pathsText = (Array.isArray(node?.paths) ? node.paths : []).filter((p) => typeof p === "string").join("\n");
    if (type === "barrier") draft.mode = ["all_success", "all_settled", "any_success"].includes(node?.mode) ? node.mode : "all_success";
    if (type === "condition" && node?.condition) {
      const condition = node.condition;
      draft.conditionField = Object.keys(DAG_CONDITION_LABELS).includes(condition.field) ? condition.field : "success";
      if (condition.gt !== void 0 && condition.gt !== null && condition.gt !== "") draft.conditionGt = String(condition.gt);
      else if (draft.conditionField === "success") draft.conditionEquals = String(condition.equals === true);
      else if (draft.conditionField === "status") draft.conditionEquals = typeof condition.equals === "string" && condition.equals ? condition.equals : "succeeded";
      else if (typeof condition.equals === "number") draft.conditionGt = "";
    }
    draft.dependsOn = (Array.isArray(node?.dependsOn) ? node.dependsOn : []).map((dep) => keyByOldId.get(str2(dep))).filter(Boolean).filter((dep, position, all) => dep !== keys[i] && all.indexOf(dep) === position);
    return draft;
  });
  if (!nodes.length) nodes.push(createDagNode("n1", "agent", firstModel));
  return {
    title: str2(run?.title),
    wakeOn: ["each", "all"].includes(run?.wakeOn) ? run.wakeOn : "all",
    autoAccept: typeof run?.autoAccept === "boolean" ? run.autoAccept : true,
    parentId: str2(run?.parentId),
    nodes
  };
}
function findCycleKey(nodes) {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const state = /* @__PURE__ */ new Map();
  const visit = (key) => {
    if (state.get(key) === 1) return key;
    if (state.get(key) === 2) return null;
    state.set(key, 1);
    for (const dep of byKey.get(key)?.dependsOn || []) {
      if (byKey.has(dep)) {
        const hit = visit(dep);
        if (hit) return hit;
      }
    }
    state.set(key, 2);
    return null;
  };
  for (const n of nodes) {
    const hit = visit(n.key);
    if (hit) return hit;
  }
  return null;
}
function validateDagDraft(draft, catalog) {
  const errors = {};
  const add = (key, fieldId, message) => {
    if (!errors[key]) errors[key] = { fieldId, message };
  };
  const title = str2(draft?.title).trim();
  if (!title) add("title", "dag-title", "填写标题");
  else if (title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) add("title", "dag-title", "标题过长");
  const parentId = str2(draft?.parentId);
  if (!parentId) add("parentId", "dag-parent", "选择父会话");
  else if (catalog && Array.isArray(catalog.parents) && catalog.parents.length && !catalog.parents.some((p) => p.id === parentId)) add("parentId", "dag-parent", "父会话不可用");
  if (!["each", "all"].includes(draft?.wakeOn)) add("wakeOn", "dag-wake-all", "选择唤醒方式");
  const nodes = Array.isArray(draft?.nodes) ? draft.nodes : [];
  if (!nodes.length) add("nodes", "dag-add-node", "添加节点");
  else if (nodes.length > 64) add("nodes", "dag-add-node", "节点过多");
  const keys = /* @__PURE__ */ new Set();
  for (const node of nodes) {
    const prefix = "dag-node-" + node.key;
    if (keys.has(node.key)) add(prefix + "-type", prefix + "-type", "节点重复");
    keys.add(node.key);
    if (!DAG_NODE_TYPES.includes(node.type)) add(prefix + "-type", prefix + "-type", "选择类型");
    else if (catalog) {
      const allowed = dagTypesForParent(catalog, parentId);
      if (allowed.length && !allowed.includes(node.type)) add(prefix + "-type", prefix + "-type", "类型不可用");
    }
    if (str2(node.label).length > 120 || /[\u0000-\u001f\u007f]/.test(str2(node.label))) add(prefix + "-label", prefix + "-label", "名称过长");
    const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
    if (node.type === "condition" && deps.length !== 1) add(prefix + "-depends", prefix + "-depends-legend", "选择一个前置节点");
    if (node.type === "barrier" && !deps.length) add(prefix + "-depends", prefix + "-depends-legend", "选择至少一个前置节点");
    if (new Set(deps).size !== deps.length) add(prefix + "-depends", prefix + "-depends-legend", "前置重复");
    for (const dep of deps) {
      if (dep === node.key) add(prefix + "-depends", prefix + "-depends-legend", "不能依赖自身");
      else if (!nodes.some((n) => n.key === dep)) add(prefix + "-depends", prefix + "-depends-legend", "前置已删除");
    }
    if (["agent", "diff"].includes(node.type) && str2(node.text).length > DAG_TEXT_CAP) add(prefix + "-text", prefix + "-text", "任务过长");
    if (node.type === "agent" && !str2(node.text).trim()) add(prefix + "-text", prefix + "-text", "填写任务");
    else if (node.type === "agent" && /^\/goal\s/i.test(str2(node.text).trim())) add(prefix + "-text", prefix + "-text", "任务不能以 /goal 开头");
    if (node.type === "handoff") {
      if (!str2(node.summary).trim()) add(prefix + "-summary", prefix + "-summary", "填写摘要");
      else if (str2(node.summary).length > 8e3) add(prefix + "-summary", prefix + "-summary", "摘要过长");
      if (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024)) add(prefix + "-paths", prefix + "-paths", "路径过长");
    }
    if (DAG_MODEL_TYPES.has(node.type)) {
      const modelEntry = (catalog?.models || []).find((m) => m.model === node.model);
      if (!str2(node.model).trim()) add(prefix + "-model", prefix + "-model", "选择模型");
      else if (/\s/.test(str2(node.model))) add(prefix + "-model", prefix + "-model", "模型不可用");
      else if (catalog && Array.isArray(catalog.models) && catalog.models.length && !modelEntry) add(prefix + "-model", prefix + "-model", "模型不可用");
      if (node.effort && !node.model) add(prefix + "-effort", prefix + "-effort", "先选模型");
      else if (node.effort && modelEntry && !modelEntry.reasoningEfforts.includes(node.effort)) add(prefix + "-effort", prefix + "-effort", "强度不可用");
      if (!["none", "handoff", "selective"].includes(node.contextMode || "none")) add(prefix + "-context", prefix + "-context", "选择上下文");
      if (node.contextMode === "selective" && !dagPathsFromText(node.pathsText).length) add(prefix + "-paths", prefix + "-paths", "填写路径");
    }
    if (node.type === "diff" && (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024))) add(prefix + "-paths", prefix + "-paths", "路径过长");
    if (DAG_MODEL_TYPES.has(node.type) && node.contextMode === "selective" && (dagPathsFromText(node.pathsText).length > 32 || dagPathsFromText(node.pathsText).some((p) => p.length > 1024))) add(prefix + "-paths", prefix + "-paths", "路径过长");
    if (node.type === "barrier" && !["all_success", "all_settled", "any_success"].includes(node.mode || "all_success")) add(prefix + "-mode", prefix + "-mode", "选择汇合方式");
    if (node.type === "condition") {
      if (!Object.keys(DAG_CONDITION_LABELS).includes(node.conditionField)) add(prefix + "-condition", prefix + "-condition-field", "选择条件");
      else if (node.conditionField === "success" && !["true", "false"].includes(String(node.conditionEquals))) add(prefix + "-condition", prefix + "-condition-value", "选择结果");
      else if (node.conditionField === "status" && !DAG_STATUS_VALUES.includes(String(node.conditionEquals))) add(prefix + "-condition", prefix + "-condition-value", "选择状态");
      else if (node.conditionField !== "success" && node.conditionField !== "status" && (!/^\d+$/.test(str2(node.conditionGt).trim()) || Number(node.conditionGt) > 1e9)) add(prefix + "-condition", prefix + "-condition-value", "填写大于的整数");
    }
  }
  const cycleKey = nodes.length ? findCycleKey(nodes) : null;
  if (cycleKey) add("dag-node-" + cycleKey + "-depends", "dag-node-" + cycleKey + "-depends-legend", "依赖成环");
  return errors;
}
function buildDagStartBody(draft) {
  const nodes = (draft.nodes || []).map((node) => {
    const out = { id: node.key, type: node.type, dependsOn: [...new Set(node.dependsOn || [])] };
    const label = str2(node.label).trim();
    if (label) out.label = label;
    if (DAG_MODEL_TYPES.has(node.type)) {
      if (str2(node.model)) out.model = node.model;
      if (str2(node.model) && str2(node.effort)) out.effort = node.effort;
      const text = str2(node.text).trim();
      if (text) out.text = node.text;
      out.contextMode = node.contextMode || "none";
      const paths = dagPathsFromText(node.pathsText);
      if (out.contextMode === "selective" && paths.length) out.paths = paths;
    } else if (node.type === "diff") {
      if (str2(node.text).trim()) out.text = node.text;
      const paths = dagPathsFromText(node.pathsText);
      if (paths.length) out.paths = paths;
    } else if (node.type === "handoff") {
      if (str2(node.summary).trim()) out.summary = str2(node.summary).trim();
      const paths = dagPathsFromText(node.pathsText);
      if (paths.length) out.paths = paths;
    } else if (node.type === "barrier") {
      out.mode = node.mode || "all_success";
    } else if (node.type === "condition") {
      out.condition = node.conditionField === "success" ? { field: "success", equals: String(node.conditionEquals) === "true" } : node.conditionField === "status" ? { field: "status", equals: String(node.conditionEquals || "succeeded") } : { field: node.conditionField, gt: Number(node.conditionGt || 0) };
    }
    return out;
  });
  return { parentId: draft.parentId, title: str2(draft.title).trim(), wakeOn: draft.wakeOn || "all", ...typeof draft.autoAccept === "boolean" ? { autoAccept: draft.autoAccept } : {}, nodes };
}
function newDagRequestId() {
  let suffix = "";
  try {
    suffix = globalThis.crypto?.randomUUID?.() || "";
  } catch {
  }
  if (!suffix) suffix = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return ("dag-start-" + Date.now().toString(36) + "-" + suffix).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 160);
}
function dagBatchGroupId(batchId) {
  const id = str2(batchId);
  return id ? "batch:" + id : "";
}
function openHuddleForDagBatch(batchId, runId) {
  const groupId = dagBatchGroupId(batchId);
  if (!groupId) return false;
  const detail = { groupId, batchId: str2(batchId) };
  if (str2(runId)) detail.runId = str2(runId);
  window.dispatchEvent(new CustomEvent("cmc-huddle:open", { detail }));
  return true;
}
function openHuddleForDagRun(run) {
  return openHuddleForDagBatch(run?.batchId, run?.id || run?.runId);
}
function dagNodeDetail(run, node, handlers) {
  if (!node) return (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无节点记录" });
  const depLabels = node.dependsOn.map((id) => run.nodes.find((n) => n.id === id)?.label || id).filter(Boolean);
  const modelLine = [node.model, node.effort].filter(Boolean).join(" ");
  return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-node", "data-status": node.status, style: styles.nodeRow, children: [
    (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" }, children: [
      (0, react_jsx_runtime.jsx)("b", { children: node.label || node.id }),
      DAG_TYPE_LABELS[node.type] ? (0, react_jsx_runtime.jsx)("span", { children: DAG_TYPE_LABELS[node.type] }) : null,
      node.autoAcceptance ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: "自动验收" }) : null,
      statusIndicator(node.status),
      modelLine ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: modelLine }) : null
    ] }),
    depLabels.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "前置 " + depLabels.join("、") }) : null,
    node.condition?.field ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "条件 " + (DAG_CONDITION_LABELS[node.condition.field] || node.condition.field) + (node.condition.equals !== void 0 ? " 等于 " + String(node.condition.equals) : node.condition.gt !== void 0 ? " 大于 " + node.condition.gt : "") }) : null,
    node.waitingReason ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: node.waitingReason }) : null,
    node.leasePaths?.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "占用路径 " + node.leasePaths.join("、") }) : null,
    node.summary ? (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.summary }) : null,
    node.evidence ? (0, react_jsx_runtime.jsxs)("details", { children: [
      (0, react_jsx_runtime.jsx)("summary", { children: "结果" }),
      (0, react_jsx_runtime.jsx)("p", { style: styles.pre, children: node.evidence })
    ] }) : null,
    node.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: node.error }) : null,
    node.batchId ? (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
      (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        onClick: () => handlers.openDagBatch(node.batchId, run.id),
        children: "协作台"
      })
    ] }) : null
  ] });
}
function DagComposer({ catalog, catalogError, busy, onReload, onStart, initialDraft, heading }) {
  const [draft, setDraft] = react.useState(() => initialDraft ? JSON.parse(JSON.stringify(initialDraft)) : preservedState.dagDraft ? JSON.parse(JSON.stringify(preservedState.dagDraft)) : createDagDraft(catalog));
  const [touched, setTouched] = react.useState({});
  const [attempted, setAttempted] = react.useState(false);
  const seqRef = react.useRef(initialDraft ? initialDraft.nodes.reduce((max, n) => {
    const match = /^n(\d+)$/.exec(n.key || "");
    return match ? Math.max(max, Number(match[1])) : max;
  }, 1) : 1);
  react.useEffect(() => {
    if (!catalog) return;
    setDraft((prev) => {
      const parentId = !prev.parentId && catalog.parents?.length ? catalog.parents[0].id : prev.parentId;
      const firstModel = catalog.models?.[0]?.model || "";
      const nodes = firstModel ? prev.nodes.map((n) => n.type === "agent" && !n.model ? { ...n, model: firstModel } : n) : prev.nodes;
      return parentId !== prev.parentId || nodes !== prev.nodes ? { ...prev, parentId, nodes } : prev;
    });
  }, [catalog]);
  react.useEffect(() => {
    preservedState.dagDraft = JSON.parse(JSON.stringify(draft));
  }, [draft]);
  const errors = validateDagDraft(draft, catalog);
  const shown = (key) => Boolean((touched[key] || attempted) && errors[key]);
  const markTouched = (key) => setTouched((prev) => prev[key] ? prev : { ...prev, [key]: true });
  const invalidProps = (key) => ({
    "aria-invalid": shown(key) ? "true" : "false",
    ...shown(key) ? { "aria-describedby": errors[key].fieldId + "-error" } : {}
  });
  const fieldError = (key) => shown(key) ? (0, react_jsx_runtime.jsx)("p", { id: errors[key].fieldId + "-error", style: styles.fieldError, children: errors[key].message }) : null;
  const updateDraft = (patch) => setDraft((prev) => ({ ...prev, ...patch }));
  const updateNode = (key, patch) => setDraft((prev) => ({
    ...prev,
    nodes: prev.nodes.map((n) => n.key === key ? { ...n, ...patch } : n)
  }));
  const addNode = () => {
    seqRef.current += 1;
    const key = "n" + seqRef.current;
    setDraft((prev) => ({ ...prev, nodes: [...prev.nodes, createDagNode(key, "agent", catalog?.models?.[0]?.model || "")] }));
  };
  const removeNode = (key) => setDraft((prev) => ({
    ...prev,
    nodes: prev.nodes.filter((n) => n.key !== key).map((n) => ({ ...n, dependsOn: n.dependsOn.filter((d) => d !== key) }))
  }));
  const toggleDep = (key, dep, checked) => updateNode(key, {
    dependsOn: checked ? [.../* @__PURE__ */ new Set([...draft.nodes.find((n) => n.key === key)?.dependsOn || [], dep])] : (draft.nodes.find((n) => n.key === key)?.dependsOn || []).filter((d) => d !== dep)
  });
  const onSubmit = (event) => {
    event.preventDefault();
    if (busy) return;
    const errs = validateDagDraft(draft, catalog);
    if (Object.keys(errs).length) {
      setAttempted(true);
      const first = Object.values(errs)[0];
      try {
        globalThis.document?.getElementById(first.fieldId)?.focus();
      } catch {
      }
      return;
    }
    preservedState.dagDraft = null;
    onStart(buildDagStartBody(draft));
  };
  if (!catalog) {
    return (0, react_jsx_runtime.jsxs)("div", { style: styles.detailBox, children: [
      catalogError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: catalogError }) : null,
      (0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: onReload, children: "重新读取" })
    ] });
  }
  const nodeLabel = (node, index) => str2(node.label).trim() || "节点" + (index + 1);
  const allowedTypes = dagTypesForParent(catalog, draft.parentId);
  const agentCount = draft.nodes.filter((n) => n.type === "agent").length;
  const autoAcceptChecked = draft.autoAccept !== false;
  const presentTypes = new Set(draft.nodes.map((n) => n.type));
  const autoPresets = ["build", "test"].filter((t) => allowedTypes.includes(t) && !presentTypes.has(t));
  return (0, react_jsx_runtime.jsx)("form", {
    id: "dag-composer",
    "aria-label": heading || "新建编排",
    style: styles.detailBox,
    onSubmit,
    children: (0, react_jsx_runtime.jsxs)("div", { children: [
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-title", style: styles.fieldLabel, children: "标题 *" }),
        (0, react_jsx_runtime.jsx)("input", {
          id: "dag-title",
          name: "dagTitle",
          style: styles.input,
          required: true,
          autoComplete: "off",
          value: draft.title,
          ...invalidProps("title"),
          onChange: (e) => updateDraft({ title: e.target.value }),
          onBlur: () => markTouched("title")
        }),
        fieldError("title")
      ] }),
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-parent", style: styles.fieldLabel, children: "父会话 *" }),
        (0, react_jsx_runtime.jsx)("select", {
          id: "dag-parent",
          name: "dagParent",
          style: styles.input,
          required: true,
          value: draft.parentId,
          ...invalidProps("parentId"),
          onChange: (e) => updateDraft({ parentId: e.target.value }),
          onBlur: () => markTouched("parentId"),
          children: catalog.parents.map((p) => (0, react_jsx_runtime.jsx)("option", {
            value: p.id,
            children: p.projectPath ? p.title + "（" + p.projectPath + "）" : p.title
          }, p.id))
        }),
        fieldError("parentId")
      ] }),
      (0, react_jsx_runtime.jsxs)("fieldset", { style: { border: "0", margin: "8px 0", padding: "0" }, children: [
        (0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, children: "完成唤醒 *" }),
        (0, react_jsx_runtime.jsx)("span", { style: styles.checkRow, children: [
          (0, react_jsx_runtime.jsx)("input", {
            id: "dag-wake-each",
            name: "dagWakeOn",
            type: "radio",
            value: "each",
            required: true,
            checked: draft.wakeOn === "each",
            ...invalidProps("wakeOn"),
            onChange: () => updateDraft({ wakeOn: "each" }),
            onBlur: () => markTouched("wakeOn")
          }),
          (0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-wake-each", children: "逐个" })
        ] }),
        (0, react_jsx_runtime.jsx)("span", { style: styles.checkRow, children: [
          (0, react_jsx_runtime.jsx)("input", {
            id: "dag-wake-all",
            name: "dagWakeOn",
            type: "radio",
            value: "all",
            checked: draft.wakeOn === "all",
            ...invalidProps("wakeOn"),
            onChange: () => updateDraft({ wakeOn: "all" }),
            onBlur: () => markTouched("wakeOn")
          }),
          (0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-wake-all", children: "整批" })
        ] }),
        fieldError("wakeOn")
      ] }),
      agentCount >= 2 ? (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsxs)("span", { style: styles.checkRow, children: [
          (0, react_jsx_runtime.jsx)("input", {
            id: "dag-auto-accept",
            name: "dagAutoAccept",
            type: "checkbox",
            checked: autoAcceptChecked,
            onChange: (e) => updateDraft({ autoAccept: e.target.checked })
          }),
          (0, react_jsx_runtime.jsx)("label", { htmlFor: "dag-auto-accept", children: "自动验收" })
        ] }),
        autoAcceptChecked ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: autoPresets.length ? "将运行 " + autoPresets.map((t) => DAG_TYPE_LABELS[t]).join("、") + "，最后生成验收交接" : "无可用 npm 预设，仅追加差异与验收交接" }) : null
      ] }) : null,
      draft.nodes.length > 0 && !findCycleKey(draft.nodes) ? /* @__PURE__ */ (0, import_jsx_runtime26.jsx)(RunGraph, { dag: true, run: {
        id: "draft",
        status: "queued",
        nodes: draft.nodes.map((node, index) => ({
          ...node,
          id: node.key,
          label: nodeLabel(node, index),
          status: "queued"
        }))
      }, onSelect: (id) => document.getElementById("dag-node-" + id + "-type")?.focus() }) : null,
      draft.nodes.map((node, index) => {
        const prefix = "dag-node-" + node.key;
        const isModel = DAG_MODEL_TYPES.has(node.type);
        const modelEntry = (catalog.models || []).find((m) => m.model === node.model);
        const showText = ["agent", "diff"].includes(node.type);
        const showPaths = node.type === "diff" || node.type === "handoff" || isModel && node.contextMode === "selective";
        const depKey = prefix + "-depends";
        return (0, react_jsx_runtime.jsxs)("fieldset", {
          style: styles.nodeFieldset,
          onBlur: () => markTouched(depKey),
          children: [
            (0, react_jsx_runtime.jsx)("legend", { id: prefix + "-depends-legend", tabIndex: -1, children: nodeLabel(node, index) }),
            (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-type", style: styles.fieldLabel, children: "类型 *" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-type",
                name: "dag-type-" + node.key,
                style: styles.input,
                required: true,
                value: node.type,
                ...invalidProps(prefix + "-type"),
                onChange: (e) => {
                  const nextType = e.target.value;
                  updateNode(node.key, { type: nextType, ...nextType === "agent" && !node.model && catalog.models?.[0] ? { model: catalog.models[0].model, effort: "" } : {} });
                },
                onBlur: () => markTouched(prefix + "-type"),
                children: DAG_NODE_TYPES.filter((t) => allowedTypes.includes(t) || t === node.type).map((t) => {
                  const unavailable = !allowedTypes.includes(t);
                  return (0, react_jsx_runtime.jsx)("option", { value: t, disabled: unavailable || void 0, children: (DAG_TYPE_LABELS[t] || t) + (unavailable ? "（不可用）" : "") }, t);
                })
              }),
              fieldError(prefix + "-type")
            ] }),
            (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-label", style: styles.fieldLabel, children: "名称" }),
              (0, react_jsx_runtime.jsx)("input", {
                id: prefix + "-label",
                name: "dag-label-" + node.key,
                style: styles.input,
                autoComplete: "off",
                value: node.label,
                ...invalidProps(prefix + "-label"),
                onChange: (e) => updateNode(node.key, { label: e.target.value }),
                onBlur: () => markTouched(prefix + "-label")
              }),
              fieldError(prefix + "-label")
            ] }),
            showText ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-text", style: styles.fieldLabel, children: node.type === "agent" ? "任务 *" : "任务" }),
              (0, react_jsx_runtime.jsx)("textarea", {
                id: prefix + "-text",
                name: "dag-text-" + node.key,
                style: styles.input,
                rows: 3,
                required: node.type === "agent",
                value: node.text,
                ...invalidProps(prefix + "-text"),
                onChange: (e) => updateNode(node.key, { text: e.target.value }),
                onBlur: () => markTouched(prefix + "-text")
              }),
              fieldError(prefix + "-text")
            ] }) : null,
            node.type === "handoff" ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-summary", style: styles.fieldLabel, children: "摘要 *" }),
              (0, react_jsx_runtime.jsx)("textarea", {
                id: prefix + "-summary",
                name: "dag-summary-" + node.key,
                style: styles.input,
                rows: 3,
                required: true,
                value: node.summary,
                ...invalidProps(prefix + "-summary"),
                onChange: (e) => updateNode(node.key, { summary: e.target.value }),
                onBlur: () => markTouched(prefix + "-summary")
              }),
              fieldError(prefix + "-summary")
            ] }) : null,
            isModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-model", style: styles.fieldLabel, children: "模型 *" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-model",
                name: "dag-model-" + node.key,
                style: styles.input,
                required: true,
                value: node.model,
                ...invalidProps(prefix + "-model"),
                onChange: (e) => updateNode(node.key, { model: e.target.value, effort: "" }),
                onBlur: () => markTouched(prefix + "-model"),
                children: catalog.models.map((m) => (0, react_jsx_runtime.jsx)("option", { value: m.model, children: m.name }, m.model))
              }),
              fieldError(prefix + "-model")
            ] }) : null,
            isModel && modelEntry?.reasoningEfforts?.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-effort", style: styles.fieldLabel, children: "强度" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-effort",
                name: "dag-effort-" + node.key,
                style: styles.input,
                value: node.effort,
                ...invalidProps(prefix + "-effort"),
                onChange: (e) => updateNode(node.key, { effort: e.target.value }),
                onBlur: () => markTouched(prefix + "-effort"),
                children: [
                  (0, react_jsx_runtime.jsx)("option", { value: "", children: "默认强度" }),
                  ...modelEntry.reasoningEfforts.map((effort) => (0, react_jsx_runtime.jsx)("option", { value: effort, children: effort }, effort))
                ]
              }),
              fieldError(prefix + "-effort")
            ] }) : null,
            isModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-context", style: styles.fieldLabel, children: "上下文" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-context",
                name: "dag-context-" + node.key,
                style: styles.input,
                value: node.contextMode,
                ...invalidProps(prefix + "-context"),
                onChange: (e) => updateNode(node.key, { contextMode: e.target.value }),
                onBlur: () => markTouched(prefix + "-context"),
                children: Object.entries(DAG_CONTEXT_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value))
              }),
              fieldError(prefix + "-context")
            ] }) : null,
            showPaths ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-paths", style: styles.fieldLabel, children: "路径（一行一个）" }),
              (0, react_jsx_runtime.jsx)("textarea", {
                id: prefix + "-paths",
                name: "dag-paths-" + node.key,
                style: styles.input,
                rows: 2,
                value: node.pathsText,
                ...invalidProps(prefix + "-paths"),
                onChange: (e) => updateNode(node.key, { pathsText: e.target.value }),
                onBlur: () => markTouched(prefix + "-paths")
              }),
              fieldError(prefix + "-paths")
            ] }) : null,
            node.type === "barrier" ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-mode", style: styles.fieldLabel, children: "汇合方式" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-mode",
                name: "dag-mode-" + node.key,
                style: styles.input,
                value: node.mode,
                ...invalidProps(prefix + "-mode"),
                onChange: (e) => updateNode(node.key, { mode: e.target.value }),
                onBlur: () => markTouched(prefix + "-mode"),
                children: Object.entries(DAG_MODE_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value))
              }),
              fieldError(prefix + "-mode")
            ] }) : null,
            node.type === "condition" ? (0, react_jsx_runtime.jsxs)("div", { children: [
              (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-field", style: styles.fieldLabel, children: "条件 *" }),
              (0, react_jsx_runtime.jsx)("select", {
                id: prefix + "-condition-field",
                name: "dag-condition-field-" + node.key,
                style: styles.input,
                required: true,
                value: node.conditionField,
                ...invalidProps(prefix + "-condition"),
                onChange: (e) => updateNode(node.key, { conditionField: e.target.value }),
                onBlur: () => markTouched(prefix + "-condition"),
                children: Object.entries(DAG_CONDITION_LABELS).map(([value, text]) => (0, react_jsx_runtime.jsx)("option", { value, children: text }, value))
              }),
              node.conditionField === "success" || node.conditionField === "status" ? (0, react_jsx_runtime.jsxs)("div", { children: [
                (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-value", style: styles.fieldLabel, children: node.conditionField === "success" ? "结果 *" : "状态 *" }),
                (0, react_jsx_runtime.jsx)("select", {
                  id: prefix + "-condition-value",
                  name: "dag-condition-value-" + node.key,
                  style: styles.input,
                  required: true,
                  value: String(node.conditionEquals),
                  ...invalidProps(prefix + "-condition"),
                  onChange: (e) => updateNode(node.key, { conditionEquals: e.target.value }),
                  onBlur: () => markTouched(prefix + "-condition"),
                  children: node.conditionField === "success" ? [
                    (0, react_jsx_runtime.jsx)("option", { value: "true", children: "成立" }),
                    (0, react_jsx_runtime.jsx)("option", { value: "false", children: "不成立" })
                  ] : DAG_STATUS_VALUES.map((value) => (0, react_jsx_runtime.jsx)("option", { value, children: statusLabel(value) }, value))
                })
              ] }) : (0, react_jsx_runtime.jsxs)("div", { children: [
                (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-condition-value", style: styles.fieldLabel, children: "大于 *" }),
                (0, react_jsx_runtime.jsx)("input", {
                  id: prefix + "-condition-value",
                  name: "dag-condition-gt-" + node.key,
                  style: styles.input,
                  type: "text",
                  inputMode: "numeric",
                  pattern: "[0-9]+",
                  required: true,
                  autoComplete: "off",
                  value: node.conditionGt,
                  ...invalidProps(prefix + "-condition"),
                  onChange: (e) => updateNode(node.key, { conditionGt: e.target.value.replace(/[^0-9]/g, "") }),
                  onBlur: () => markTouched(prefix + "-condition")
                })
              ] }),
              fieldError(prefix + "-condition")
            ] }) : null,
            draft.nodes.length > 1 ? (0, react_jsx_runtime.jsxs)("fieldset", {
              style: { border: "0", margin: "8px 0", padding: "0" },
              children: [
                (0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, children: "前置节点" }),
                draft.nodes.map((other, otherIndex) => other.key === node.key ? null : (0, react_jsx_runtime.jsxs)("span", {
                  style: styles.checkRow,
                  children: [
                    (0, react_jsx_runtime.jsx)("input", {
                      id: prefix + "-depends-" + other.key,
                      name: "dag-depends-" + node.key,
                      type: "checkbox",
                      value: other.key,
                      checked: node.dependsOn.includes(other.key),
                      onChange: (e) => toggleDep(node.key, other.key, e.target.checked)
                    }),
                    (0, react_jsx_runtime.jsx)("label", { htmlFor: prefix + "-depends-" + other.key, children: nodeLabel(other, otherIndex) })
                  ]
                }, other.key)),
                fieldError(depKey)
              ]
            }) : null,
            draft.nodes.length === 1 ? fieldError(depKey) : null,
            (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              "aria-label": "删除节点 " + nodeLabel(node, index),
              onClick: () => removeNode(node.key),
              children: "删除节点"
            })
          ]
        }, node.key);
      }),
      (0, react_jsx_runtime.jsx)("button", {
        id: "dag-add-node",
        type: "button",
        style: styles.smallButton,
        onClick: () => {
          addNode();
          markTouched("nodes");
        },
        children: "添加节点"
      }),
      fieldError("nodes"),
      (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", marginTop: "8px" }, children: [
        (0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: busy ? "运行中…" : "运行编排" }),
        (0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: onReload, children: "重新读取" })
      ] })
    ] })
  });
}
function DagRunsView({
  selectedRunId,
  dagRunningCount,
  dagComposerOpen,
  dagActionError,
  dagRunsError,
  dagSelectedRunId,
  dagRuns,
  dagDetailError,
  dagDetail,
  dagBusy,
  loadDagRuns,
  loadDagDetail,
  openDagRun,
  reuseDagRun,
  stopDagRun
}) {
  return selectedRunId ? null : (0, react_jsx_runtime.jsxs)("div", { style: styles.detailBox, children: [
    (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline" }, children: [
      (0, react_jsx_runtime.jsx)("span", { style: styles.sectionTitle, children: "编排运行" }),
      dagRunningCount ? (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: dagRunningCount + " 个在跑" }) : null,
      (0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
      (0, react_jsx_runtime.jsx)("button", {
        type: "button",
        style: styles.smallButton,
        onClick: () => {
          void loadDagRuns(true);
          if (dagSelectedRunId) void loadDagDetail(dagSelectedRunId, true);
        },
        children: "刷新编排"
      })
    ] }),
    !dagComposerOpen && dagActionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagActionError }) : null,
    dagRunsError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagRunsError }) : null,
    dagSelectedRunId ? null : !dagRuns ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取编排运行…" }) : !dagRuns.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无编排运行。" }) : dagRuns.map((run) => (0, react_jsx_runtime.jsxs)("button", {
      type: "button",
      className: "cmc-wf-run-item",
      style: { ...styles.row, ...styles.runItem, ...dagSelectedRunId === run.id ? styles.runItemActive : {} },
      "aria-pressed": dagSelectedRunId === run.id ? "true" : "false",
      onClick: () => openDagRun(run),
      children: [
        (0, react_jsx_runtime.jsx)("strong", { style: { display: "block", width: "100%", margin: "0", fontSize: "14px", fontWeight: 600, lineHeight: "1.35", overflowWrap: "anywhere" }, title: run.title, children: run.title }),
        (0, react_jsx_runtime.jsxs)("span", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
          run.title !== "编排" ? (0, react_jsx_runtime.jsx)("span", { style: styles.badge, children: "编排" }) : null,
          statusIndicator(run.status),
          (0, react_jsx_runtime.jsx)("small", { style: styles.rowMeta, children: [
            run.progress ? run.progress.done + "/" + run.progress.total + " 个节点 " : "",
            timeText(run.updatedAt || run.createdAt)
          ] })
        ] })
      ]
    }, run.id)),
    dagSelectedRunId ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-run-detail", style: styles.detailBox, children: [
      dagDetailError && !dagDetail ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagDetailError }) : !dagDetail ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取运行详情…" }) : (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" }, children: [
          (0, react_jsx_runtime.jsx)("strong", { style: { fontWeight: 600, fontSize: "14px", lineHeight: "1.35", overflowWrap: "anywhere", minWidth: "0" }, children: dagDetail.title || "运行详情" }),
          statusIndicator(dagDetail.status),
          (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, children: timeText(dagDetail.updatedAt || dagDetail.createdAt) }),
          (0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
          (0, react_jsx_runtime.jsx)("button", {
            type: "button",
            style: styles.smallButton,
            onClick: () => reuseDagRun(dagDetail),
            children: "再用此编排"
          }),
          dagDetail.batchId ? (0, react_jsx_runtime.jsx)("button", {
            type: "button",
            style: styles.smallButton,
            onClick: () => openHuddleForDagRun(dagDetail),
            children: "查看协作台"
          }) : null,
          DAG_ACTIVE_RUN.has(dagDetail.status) ? (0, react_jsx_runtime.jsx)("button", {
            type: "button",
            style: styles.smallButton,
            disabled: dagBusy,
            onClick: () => void stopDagRun(dagDetail.id),
            children: "停止"
          }) : null
        ] }),
        dagDetail.projectPath ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: dagDetail.projectPath }) : null,
        progressBar(dagDetail),
        dagDetail.error ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: dagDetail.error }) : null,
        dagDetailError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagDetailError }) : null,
        dagDetail.nodes.length ? /* @__PURE__ */ (0, import_jsx_runtime26.jsx)(DagRunInspector, { run: dagDetail }, dagDetail.id) : (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "暂无节点记录" })
      ] })
    ] }) : null
  ] });
}

// plugins-src/@cmc/workflow-studio/src/automation.tsx
var AUTO_FREQUENCIES = ["ONCE", "MINUTELY", "HOURLY", "DAILY", "WEEKLY"];
var AUTO_FREQ_LABELS = { ONCE: "一次性", MINUTELY: "每分钟", HOURLY: "每小时", DAILY: "每天", WEEKLY: "每周" };
var AUTO_WEEKDAYS = [
  { code: "MO", label: "周一" },
  { code: "TU", label: "周二" },
  { code: "WE", label: "周三" },
  { code: "TH", label: "周四" },
  { code: "FR", label: "周五" },
  { code: "SA", label: "周六" },
  { code: "SU", label: "周日" }
];
var AUTO_DAY_ORDER = AUTO_WEEKDAYS.map((d) => d.code);
function orderedAutoDays(days) {
  const set = new Set((Array.isArray(days) ? days : []).filter((d) => AUTO_DAY_ORDER.includes(d)));
  return AUTO_DAY_ORDER.filter((d) => set.has(d));
}
function normalizeAutomationSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") return null;
  const frequency = str2(schedule.frequency);
  if (!AUTO_FREQUENCIES.includes(frequency)) return null;
  const interval = Number(schedule.interval);
  if (frequency === "ONCE") {
    const at = Number(schedule.at);
    if (interval !== 1 || !Number.isFinite(at) || at <= 0) return null;
    if (schedule.hour !== void 0 || schedule.minute !== void 0 || schedule.days !== void 0) return null;
    return { frequency, interval: 1, at };
  }
  if (!Number.isInteger(interval) || interval < 1 || interval > 10080) return null;
  if (schedule.at !== void 0) return null;
  const hasHour = schedule.hour !== void 0 && schedule.hour !== null;
  const hasMinute = schedule.minute !== void 0 && schedule.minute !== null;
  if (hasHour !== hasMinute) return null;
  const calendar = frequency === "DAILY" || frequency === "WEEKLY";
  if (!calendar && (hasHour || schedule.days !== void 0)) return null;
  if (schedule.days !== void 0 && frequency !== "WEEKLY") return null;
  const out = { frequency, interval };
  if (hasHour) {
    const hour = Number(schedule.hour), minute = Number(schedule.minute);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    out.hour = hour;
    out.minute = minute;
  }
  if (frequency === "WEEKLY") {
    const days = orderedAutoDays(schedule.days);
    if (hasHour && !days.length) return null;
    if (days.length) out.days = days;
  }
  return out;
}
function parseAutomationRrule(rrule) {
  const raw = str2(rrule).trim().replace(/^RRULE:/i, "");
  if (!raw) return null;
  const once = /^ONCE=(.+)$/i.exec(raw);
  if (once) {
    const at = Date.parse(once[1].trim());
    return Number.isFinite(at) && at > 0 ? { frequency: "ONCE", interval: 1, at } : null;
  }
  const parts = {};
  for (const segment of raw.split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) return null;
    const key = segment.slice(0, eq).trim().toUpperCase();
    const value = segment.slice(eq + 1).trim();
    if (!["FREQ", "INTERVAL", "BYDAY", "BYHOUR", "BYMINUTE", "BYSECOND"].includes(key) || parts[key] !== void 0 || !value) return null;
    parts[key] = value;
  }
  if (!AUTO_FREQUENCIES.includes(parts.FREQ) || parts.FREQ === "ONCE") return null;
  if (parts.BYSECOND !== void 0 && parts.BYSECOND !== "0") return null;
  const singleInt = (value, min, max) => {
    if (!/^\d+$/.test(value)) return null;
    const n = Number(value);
    return n >= min && n <= max ? n : null;
  };
  const hour = parts.BYHOUR !== void 0 ? singleInt(parts.BYHOUR, 0, 23) : void 0;
  const minute = parts.BYMINUTE !== void 0 ? singleInt(parts.BYMINUTE, 0, 59) : void 0;
  if (parts.BYHOUR !== void 0 && hour === null || parts.BYMINUTE !== void 0 && minute === null) return null;
  if (hour === void 0 !== (minute === void 0)) return null;
  let days;
  if (parts.BYDAY !== void 0) {
    const codes = parts.BYDAY.split(",").map((d) => d.trim().toUpperCase());
    if (!codes.length || codes.some((d) => !AUTO_DAY_ORDER.includes(d))) return null;
    days = orderedAutoDays(codes);
  }
  if (["MINUTELY", "HOURLY"].includes(parts.FREQ) && (hour !== void 0 || days)) return null;
  if (parts.FREQ === "DAILY" && days) return null;
  if (parts.FREQ === "WEEKLY" && hour !== void 0 && !days?.length) return null;
  return normalizeAutomationSchedule({
    frequency: parts.FREQ,
    interval: parts.INTERVAL !== void 0 ? Number(parts.INTERVAL) : 1,
    ...hour !== void 0 ? { hour, minute } : {},
    ...days ? { days } : {}
  });
}
function automationTimeText(schedule) {
  if (!schedule) return "";
  if (schedule.hour === void 0) return "";
  return String(schedule.hour).padStart(2, "0") + ":" + String(schedule.minute).padStart(2, "0");
}
function scheduleTextFor(task) {
  const schedule = task?.schedule;
  if (!schedule) return str2(task?.rrule) || "调度未知";
  if (schedule.frequency === "ONCE") return "一次性 " + (timeText(schedule.at) || "");
  if (schedule.frequency === "MINUTELY") return schedule.interval === 1 ? "每分钟" : `每 ${schedule.interval} 分钟`;
  if (schedule.frequency === "HOURLY") return schedule.interval === 1 ? "每小时" : `每 ${schedule.interval} 小时`;
  const time = automationTimeText(schedule);
  if (schedule.frequency === "DAILY") return (schedule.interval === 1 ? "每天" : `每 ${schedule.interval} 天`) + (time ? " " + time : "");
  const dayLabels = orderedAutoDays(schedule.days).map((code) => AUTO_WEEKDAYS.find((d) => d.code === code)?.label || code).join("、");
  return `${schedule.interval === 1 ? "每周" : `每 ${schedule.interval} 周`}${dayLabels ? " " + dayLabels : ""}${time ? " " + time : ""}`;
}
function localInputValue(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function scheduleFromFields(fields) {
  if (!fields) return null;
  const frequency = str2(fields.frequency);
  if (frequency === "ONCE") {
    const at = fields.atLocal ? new Date(str2(fields.atLocal)).getTime() : NaN;
    return Number.isFinite(at) && at > 0 ? { frequency, interval: 1, at } : null;
  }
  const interval = Number(fields.interval);
  if (!["MINUTELY", "HOURLY", "DAILY", "WEEKLY"].includes(frequency) || !Number.isInteger(interval) || interval < 1 || interval > 10080) return null;
  if (frequency === "MINUTELY" || frequency === "HOURLY") return { frequency, interval };
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(str2(fields.time).trim());
  if (!match) return null;
  const out = { frequency, interval, hour: Number(match[1]), minute: Number(match[2]) };
  if (frequency === "WEEKLY") {
    const days = orderedAutoDays(fields.days);
    if (!days.length) return null;
    out.days = days;
  }
  return out;
}
function scheduleFieldsOf(schedule) {
  const base = { frequency: "DAILY", interval: "1", atLocal: "", time: "09:00", days: ["MO"] };
  if (!schedule) return base;
  return {
    frequency: schedule.frequency,
    interval: String(schedule.interval ?? 1),
    atLocal: schedule.frequency === "ONCE" ? localInputValue(schedule.at) : "",
    time: automationTimeText(schedule) || "09:00",
    days: orderedAutoDays(schedule.days).length ? orderedAutoDays(schedule.days) : ["MO"]
  };
}
function automationMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(str2(value));
  return Number.isFinite(parsed) ? parsed : null;
}
function normalizeAutomations(payload) {
  return (Array.isArray(payload?.automations) ? payload.automations : []).filter((a) => a && typeof a.id === "string" && a.id).map((a) => {
    const id = a.id;
    const harness = str2(a.harness) || (id.startsWith("zcode:") ? "zcode" : id.startsWith("deepseek:") ? "deepseek" : "codex");
    const status = str2(a.status) || "PAUSED";
    return {
      id,
      name: str2(a.name) || "定时任务",
      prompt: str2(a.prompt),
      status,
      ended: a.ended === true || status === "COMPLETED",
      kind: str2(a.kind),
      threadId: str2(a.threadId),
      threadTitle: str2(a.threadTitle),
      threadPath: str2(a.threadPath),
      rrule: str2(a.rrule),
      schedule: normalizeAutomationSchedule(a.schedule) || parseAutomationRrule(a.rrule),
      nextRunAt: automationMs(a.nextRunAt),
      lastRunAt: automationMs(a.lastRunAt),
      updatedAt: automationMs(a.updatedAt) ?? 0,
      model: str2(a.model),
      effort: str2(a.effort),
      harness,
      scheduler: str2(a.scheduler),
      canPause: a.canPause !== false,
      lastError: str2(a.lastError)
    };
  });
}
function normalizeAutomationSourceErrors(payload) {
  return (Array.isArray(payload?.errors) ? payload.errors : []).filter((e) => e && typeof e.message === "string" && e.message).map((e) => ({ harness: str2(e.harness) || "gateway", message: e.message.slice(0, 200) }));
}
function normalizeAutomationModels(payload) {
  return (Array.isArray(payload?.models) ? payload.models : []).filter((m) => m && typeof m.model === "string" && m.model).map((m) => ({
    model: m.model,
    displayName: str2(m.displayName) || str2(m.name) || m.model,
    harness: str2(m.harness) || "zcode",
    supportedReasoningEfforts: [...new Set((Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map((e) => typeof e === "string" ? e : str2(e?.reasoningEffort)).filter(Boolean))]
  }));
}
function normalizeAutomationTargets(payload) {
  return (Array.isArray(payload?.threads) ? payload.threads : []).filter((t) => t && typeof t.id === "string" && t.id).map((t) => ({
    id: t.id,
    title: str2(t.title) || "未命名会话",
    projectPath: str2(t.projectPath),
    harness: str2(t.harness)
  }));
}
function filterAutomations(list, filter) {
  if (filter === "ACTIVE") return (list || []).filter((a) => !a.ended && a.status === "ACTIVE");
  if (filter === "PAUSED") return (list || []).filter((a) => !a.ended && a.status !== "ACTIVE");
  if (filter === "ENDED") return (list || []).filter((a) => a.ended);
  return list || [];
}
function automationStatusLabel(task) {
  if (!task) return "已暂停";
  if (task.ended) return "已结束";
  return task.status === "ACTIVE" ? "已启用" : "已暂停";
}
function automationDraftFromTask(task) {
  if (!task) {
    return {
      name: "",
      prompt: "",
      threadId: "",
      status: "ACTIVE",
      ...scheduleFieldsOf(null),
      model: "",
      effort: "",
      targetLocked: false,
      preserveSchedule: false
    };
  }
  const nativePrefixed = task.id.startsWith("zcode:") || task.id.startsWith("deepseek:");
  return {
    name: task.name || "",
    prompt: task.prompt || "",
    threadId: task.threadId || "",
    status: task.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
    ...scheduleFieldsOf(task.schedule),
    model: task.model || "",
    effort: task.effort || "",
    targetLocked: nativePrefixed,
    preserveSchedule: !task.schedule
  };
}
function validateAutomationDraft(draft) {
  const errors = {};
  const add = (key, message) => {
    if (!errors[key]) errors[key] = message;
  };
  if (!str2(draft?.name).trim()) add("name", "填写名称");
  else if (str2(draft.name).length > 200) add("name", "名称过长");
  if (!str2(draft?.prompt).trim()) add("prompt", "填写任务内容");
  else if (str2(draft.prompt).length > 2e5) add("prompt", "任务内容过长");
  if (!draft?.targetLocked && !str2(draft?.threadId)) add("threadId", "选择目标会话");
  if (draft?.effort && !str2(draft?.model).trim()) add("effort", "先选模型");
  if (!draft?.preserveSchedule) {
    const frequency = str2(draft?.frequency);
    if (!AUTO_FREQUENCIES.includes(frequency)) add("frequency", "选择频率");
    else if (frequency === "ONCE") {
      if (!scheduleFromFields(draft)) add("atLocal", "选择日期和时间");
    } else {
      const intervalText = str2(draft?.interval).trim();
      if (!/^\d+$/.test(intervalText) || Number(intervalText) < 1 || Number(intervalText) > 10080) add("interval", "填写 1–10080 的间隔");
      if (["DAILY", "WEEKLY"].includes(frequency) && !scheduleFromFields(draft)) {
        if (frequency === "WEEKLY" && /^\d+$/.test(intervalText) && Number(intervalText) >= 1 && /^([01]?\d|2[0-3]):([0-5]\d)$/.test(str2(draft?.time).trim()) && !orderedAutoDays(draft?.days).length) add("days", "选择运行星期");
        else add("time", "填写运行时间");
      }
    }
  }
  return errors;
}
function buildAutomationSaveBody(task, draft) {
  const schedule = draft?.preserveSchedule ? null : scheduleFromFields(draft);
  if (!task) {
    const body2 = {
      name: str2(draft?.name).trim(),
      prompt: str2(draft?.prompt),
      threadId: str2(draft?.threadId),
      status: draft?.status === "PAUSED" ? "PAUSED" : "ACTIVE",
      schedule
    };
    if (str2(draft?.model)) {
      body2.model = draft.model;
      if (str2(draft?.effort)) body2.effort = draft.effort;
    }
    return body2;
  }
  const body = {};
  if (str2(draft?.name).trim() !== task.name) body.name = str2(draft?.name).trim();
  if (str2(draft?.prompt) !== task.prompt) body.prompt = str2(draft?.prompt);
  const nativePrefixed = task.id.startsWith("zcode:") || task.id.startsWith("deepseek:");
  if (!nativePrefixed && str2(draft?.threadId) && draft.threadId !== task.threadId) body.threadId = draft.threadId;
  if (task.canPause !== false && !task.ended && draft?.status && draft.status !== task.status) body.status = draft.status;
  if (schedule && JSON.stringify(schedule) !== JSON.stringify(task.schedule)) body.schedule = schedule;
  if (task.harness === "zcode" && str2(draft?.model) && (draft.model !== task.model || str2(draft?.effort) && draft.effort !== task.effort)) {
    body.model = draft.model;
    if (str2(draft?.effort)) body.effort = draft.effort;
  }
  return body;
}
function newUuid() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string" && uuid) return uuid;
  } catch {
  }
  const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}
function runNowBodyFor(task, requestId) {
  return { requestId, expectedUpdatedAt: num(task?.updatedAt) };
}
function AutomationComposer({ targets, targetsError, models, initialTask, busy, onCancel, onSubmit, onSearchTargets, onNeedModels }) {
  const draftPreserveKey = initialTask ? "edit:" + initialTask.id : "new";
  const [draft, setDraft] = react.useState(() => preservedState.automationDraftKey === draftPreserveKey && preservedState.automationDraft ? JSON.parse(JSON.stringify(preservedState.automationDraft)) : automationDraftFromTask(initialTask));
  const [touched, setTouched] = react.useState({});
  const [attempted, setAttempted] = react.useState(false);
  const [search, setSearch] = react.useState("");
  const update = (patch) => setDraft((prev) => ({ ...prev, ...patch }));
  const errors = validateAutomationDraft(draft);
  const shown = (key) => Boolean((touched[key] || attempted) && errors[key]);
  const markTouched = (key) => setTouched((prev) => prev[key] ? prev : { ...prev, [key]: true });
  const fieldError = (key) => shown(key) ? (0, react_jsx_runtime.jsx)("p", { id: "auto-" + key + "-error", style: styles.fieldError, children: errors[key] }) : null;
  const invalidProps = (key) => ({
    "aria-invalid": shown(key) ? "true" : "false",
    ...shown(key) ? { "aria-describedby": "auto-" + key + "-error" } : {}
  });
  const targetLocked = Boolean(draft.targetLocked);
  const selectedTarget = (targets || []).find((t) => t.id === draft.threadId) || null;
  const effectiveHarness = initialTask ? initialTask.harness : selectedTarget?.harness || "";
  const showModel = effectiveHarness === "zcode";
  const modelEntry = (models || []).find((m) => m.model === draft.model) || null;
  const effortOptions = modelEntry?.supportedReasoningEfforts?.length ? modelEntry.supportedReasoningEfforts : draft.effort ? [draft.effort] : [];
  const canPause = !initialTask || initialTask.canPause !== false && !initialTask.ended;
  const toggleDay = (code, checked) => update({
    days: checked ? orderedAutoDays([...draft.days || [], code]) : orderedAutoDays((draft.days || []).filter((d) => d !== code))
  });
  const submit = (event) => {
    event.preventDefault();
    if (busy) return;
    const errs = validateAutomationDraft(draft);
    if (Object.keys(errs).length) {
      setAttempted(true);
      try {
        globalThis.document?.getElementById("auto-" + Object.keys(errs)[0])?.focus();
      } catch {
      }
      return;
    }
    preservedState.automationDraftKey = null;
    preservedState.automationDraft = null;
    onSubmit(buildAutomationSaveBody(initialTask, draft));
  };
  react.useEffect(() => {
    if (showModel && onNeedModels) onNeedModels();
  }, [showModel, onNeedModels]);
  react.useEffect(() => {
    preservedState.automationDraftKey = draftPreserveKey;
    preservedState.automationDraft = JSON.parse(JSON.stringify(draft));
  }, [draft, draftPreserveKey]);
  return (0, react_jsx_runtime.jsx)("form", {
    id: "automation-composer",
    "aria-label": initialTask ? "编辑定时任务" : "新建定时任务",
    style: styles.detailBox,
    onSubmit: submit,
    children: (0, react_jsx_runtime.jsxs)("div", { children: [
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-name", style: styles.fieldLabel, children: "名称 *" }),
        (0, react_jsx_runtime.jsx)("input", {
          id: "auto-name",
          name: "autoName",
          style: styles.input,
          required: true,
          autoComplete: "off",
          maxLength: 200,
          value: draft.name,
          ...invalidProps("name"),
          onChange: (e) => update({ name: e.target.value }),
          onBlur: () => markTouched("name")
        }),
        fieldError("name")
      ] }),
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-prompt", style: styles.fieldLabel, children: "任务内容 *" }),
        (0, react_jsx_runtime.jsx)("textarea", {
          id: "auto-prompt",
          name: "autoPrompt",
          style: styles.input,
          rows: 4,
          required: true,
          value: draft.prompt,
          ...invalidProps("prompt"),
          onChange: (e) => update({ prompt: e.target.value }),
          onBlur: () => markTouched("prompt")
        }),
        fieldError("prompt")
      ] }),
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-target", style: styles.fieldLabel, children: "目标会话 *" }),
        targetLocked ? (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsx)("select", {
            id: "auto-target",
            name: "autoTarget",
            style: styles.input,
            disabled: true,
            value: draft.threadId,
            children: (0, react_jsx_runtime.jsx)("option", { value: draft.threadId, children: [initialTask?.threadTitle || initialTask?.threadPath || draft.threadId || "无绑定会话", initialTask?.threadPath && initialTask.threadTitle ? "（" + initialTask.threadPath + "）" : ""].join("") })
          }),
          (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "原生任务不能改绑会话" })
        ] }) : (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px" }, children: [
            (0, react_jsx_runtime.jsx)("input", {
              id: "auto-target-search",
              name: "autoTargetSearch",
              style: { ...styles.input, flex: "1", marginBottom: "0" },
              placeholder: "按标题或项目搜索",
              autoComplete: "off",
              value: search,
              onChange: (e) => setSearch(e.target.value)
            }),
            (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              onClick: () => onSearchTargets && onSearchTargets(search),
              children: "搜索会话"
            })
          ] }),
          (0, react_jsx_runtime.jsx)("select", {
            id: "auto-target",
            name: "autoTarget",
            style: styles.input,
            required: true,
            value: draft.threadId,
            ...invalidProps("threadId"),
            onChange: (e) => update({ threadId: e.target.value }),
            onBlur: () => markTouched("threadId"),
            children: [
              (0, react_jsx_runtime.jsx)("option", { value: "", children: targets ? "请选择会话" : "正在读取会话…" }),
              ...(targets || []).map((t) => (0, react_jsx_runtime.jsx)("option", {
                value: t.id,
                children: t.projectPath ? t.title + "（" + t.projectPath + "）" : t.title
              }, t.id)),
              initialTask && draft.threadId && !selectedTarget ? (0, react_jsx_runtime.jsx)("option", { value: draft.threadId, children: initialTask.threadTitle || draft.threadId }, draft.threadId) : null
            ]
          }),
          targetsError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: targetsError }) : null
        ] }),
        fieldError("threadId")
      ] }),
      canPause ? (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-status", style: styles.fieldLabel, children: "状态" }),
        (0, react_jsx_runtime.jsx)("select", {
          id: "auto-status",
          name: "autoStatus",
          style: styles.input,
          value: draft.status,
          onChange: (e) => update({ status: e.target.value }),
          children: [
            (0, react_jsx_runtime.jsx)("option", { value: "ACTIVE", children: "已启用" }),
            (0, react_jsx_runtime.jsx)("option", { value: "PAUSED", children: "已暂停" })
          ]
        })
      ] }) : null,
      (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-frequency", style: styles.fieldLabel, children: "调度 *" }),
        (0, react_jsx_runtime.jsx)("select", {
          id: "auto-frequency",
          name: "autoFrequency",
          style: styles.input,
          required: true,
          disabled: draft.preserveSchedule || void 0,
          value: draft.frequency,
          ...invalidProps("frequency"),
          onChange: (e) => update({ frequency: e.target.value }),
          onBlur: () => markTouched("frequency"),
          children: AUTO_FREQUENCIES.map((f) => (0, react_jsx_runtime.jsx)("option", { value: f, children: AUTO_FREQ_LABELS[f] }, f))
        }),
        fieldError("frequency"),
        draft.preserveSchedule ? (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "当前调度：" + (initialTask?.rrule || "复杂调度") }),
          (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, children: "复杂调度保持不变，仅保存名称、任务内容与状态" })
        ] }) : draft.frequency === "ONCE" ? (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-at", style: styles.fieldLabel, children: "运行时间 *" }),
          (0, react_jsx_runtime.jsx)("input", {
            id: "auto-at",
            name: "autoAt",
            type: "datetime-local",
            style: styles.input,
            required: true,
            value: draft.atLocal,
            ...invalidProps("atLocal"),
            onChange: (e) => update({ atLocal: e.target.value }),
            onBlur: () => markTouched("atLocal")
          }),
          fieldError("atLocal")
        ] }) : (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsxs)("div", { children: [
            (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-interval", style: styles.fieldLabel, children: "间隔 *" }),
            (0, react_jsx_runtime.jsx)("input", {
              id: "auto-interval",
              name: "autoInterval",
              type: "text",
              inputMode: "numeric",
              pattern: "[0-9]+",
              style: styles.input,
              required: true,
              autoComplete: "off",
              value: draft.interval,
              ...invalidProps("interval"),
              onChange: (e) => update({ interval: e.target.value.replace(/[^0-9]/g, "") }),
              onBlur: () => markTouched("interval")
            }),
            fieldError("interval")
          ] }),
          ["DAILY", "WEEKLY"].includes(draft.frequency) ? (0, react_jsx_runtime.jsxs)("div", { children: [
            (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-time", style: styles.fieldLabel, children: "运行时间 *" }),
            (0, react_jsx_runtime.jsx)("input", {
              id: "auto-time",
              name: "autoTime",
              type: "time",
              style: styles.input,
              required: true,
              value: draft.time,
              ...invalidProps("time"),
              onChange: (e) => update({ time: e.target.value }),
              onBlur: () => markTouched("time")
            }),
            fieldError("time")
          ] }) : null,
          draft.frequency === "WEEKLY" ? (0, react_jsx_runtime.jsxs)("fieldset", {
            style: { border: "0", margin: "8px 0", padding: "0" },
            children: [
              (0, react_jsx_runtime.jsx)("legend", { style: styles.fieldLabel, id: "auto-days-legend", tabIndex: -1, children: "运行星期 *" }),
              AUTO_WEEKDAYS.map((d) => (0, react_jsx_runtime.jsxs)("span", {
                style: styles.checkRow,
                children: [
                  (0, react_jsx_runtime.jsx)("input", {
                    id: "auto-day-" + d.code,
                    name: "autoDay",
                    type: "checkbox",
                    value: d.code,
                    checked: (draft.days || []).includes(d.code),
                    onChange: (e) => toggleDay(d.code, e.target.checked)
                  }),
                  (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-day-" + d.code, children: d.label })
                ]
              }, d.code)),
              fieldError("days")
            ]
          }) : null
        ] })
      ] }),
      showModel ? (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-model", style: styles.fieldLabel, children: "模型" }),
        (0, react_jsx_runtime.jsx)("select", {
          id: "auto-model",
          name: "autoModel",
          style: styles.input,
          value: draft.model,
          onChange: (e) => update({ model: e.target.value, effort: "" }),
          children: [
            (0, react_jsx_runtime.jsx)("option", { value: "", children: initialTask ? "保持当前模型" : "会话当前模型" }),
            ...(models || []).map((m) => (0, react_jsx_runtime.jsx)("option", { value: m.model, children: m.displayName }, m.model)),
            draft.model && !modelEntry ? (0, react_jsx_runtime.jsx)("option", { value: draft.model, children: draft.model }, draft.model) : null
          ]
        }),
        effortOptions.length ? (0, react_jsx_runtime.jsxs)("div", { children: [
          (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-effort", style: styles.fieldLabel, children: "强度" }),
          (0, react_jsx_runtime.jsx)("select", {
            id: "auto-effort",
            name: "autoEffort",
            style: styles.input,
            value: draft.effort,
            ...invalidProps("effort"),
            onChange: (e) => update({ effort: e.target.value }),
            onBlur: () => markTouched("effort"),
            children: [
              (0, react_jsx_runtime.jsx)("option", { value: "", children: "默认强度" }),
              ...effortOptions.map((effort) => (0, react_jsx_runtime.jsx)("option", { value: effort, children: effort }, effort))
            ]
          }),
          fieldError("effort")
        ] }) : null
      ] }) : null,
      (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: "6px", marginTop: "8px" }, children: [
        (0, react_jsx_runtime.jsx)("button", { type: "submit", style: styles.smallButton, disabled: busy, children: busy ? "保存中…" : initialTask ? "保存修改" : "新建任务" }),
        (0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, disabled: busy, onClick: () => {
          preservedState.automationDraftKey = null;
          preservedState.automationDraft = null;
          onCancel();
        }, children: "取消" })
      ] })
    ] })
  });
}
function AutomationList(props) {
  const {
    tasks,
    loadingError,
    sourceErrors,
    filter,
    onFilterChange,
    busyIds,
    confirmDeleteId,
    actionError,
    notice,
    onRefresh,
    onCreate,
    onToggle,
    onEdit,
    onRun,
    onAskDelete,
    onCancelDelete,
    onConfirmDelete,
    composerMounted,
    composerOpen,
    composerTask,
    composerNonce,
    targets,
    targetsError,
    models,
    composerBusy,
    onSearchTargets,
    onNeedModels,
    onComposerSubmit,
    onComposerCancel
  } = props;
  const visible = filterAutomations(tasks, filter);
  return (0, react_jsx_runtime.jsxs)("div", { style: styles.contentPad, children: [
    composerMounted ? (0, react_jsx_runtime.jsxs)("div", { hidden: !composerOpen, children: [
      (0, react_jsx_runtime.jsx)(AutomationComposer, {
        targets,
        targetsError,
        models,
        initialTask: composerTask,
        busy: composerBusy,
        onCancel: onComposerCancel,
        onSubmit: onComposerSubmit,
        onSearchTargets,
        onNeedModels
      }, composerNonce)
    ] }) : null,
    // 编辑/新建表单按需单独进入（25818 工作室视图隔离形态）：表单打开时列表区隐藏，不与表单堆叠；组件仍挂载，草稿保留。
    (0, react_jsx_runtime.jsxs)("div", { hidden: composerOpen, children: [
      (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-toolbar", style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" }, children: [
        (0, react_jsx_runtime.jsx)("button", {
          type: "button",
          style: styles.smallButton,
          "aria-expanded": composerOpen ? "true" : "false",
          "aria-controls": "automation-composer",
          onClick: onCreate,
          children: "新建"
        }),
        (0, react_jsx_runtime.jsxs)("span", { style: { flex: "1" } }),
        (0, react_jsx_runtime.jsx)("label", { htmlFor: "auto-filter", style: { ...styles.rowMeta, margin: "0" }, children: "状态筛选" }),
        (0, react_jsx_runtime.jsx)("select", {
          id: "auto-filter",
          name: "autoFilter",
          style: { ...styles.input, width: "auto", margin: "0" },
          value: filter,
          onChange: (e) => onFilterChange(e.target.value),
          children: [
            (0, react_jsx_runtime.jsx)("option", { value: "all", children: "全部状态" }),
            (0, react_jsx_runtime.jsx)("option", { value: "ACTIVE", children: "已启用" }),
            (0, react_jsx_runtime.jsx)("option", { value: "PAUSED", children: "已暂停" }),
            (0, react_jsx_runtime.jsx)("option", { value: "ENDED", children: "已结束" })
          ]
        })
      ] }),
      notice ? (0, react_jsx_runtime.jsx)("p", { style: styles.rowMeta, role: "status", children: notice }) : null,
      actionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: actionError }) : null,
      sourceErrors?.length ? sourceErrors.map((e, i) => (0, react_jsx_runtime.jsx)("p", {
        style: styles.rowMeta,
        children: `${e.harness}：${e.message}`
      }, e.harness + "-" + i)) : null,
      loadingError && !tasks ? (0, react_jsx_runtime.jsxs)("div", { children: [
        (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: loadingError }),
        (0, react_jsx_runtime.jsx)("button", { type: "button", style: styles.smallButton, onClick: onRefresh, children: "重新读取" })
      ] }) : !tasks ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: "正在读取定时任务…" }) : !visible.length ? (0, react_jsx_runtime.jsx)("p", { style: styles.note, children: tasks.length ? "该状态下没有定时任务。" : "还没有定时任务，点击新建创建第一个。" }) : visible.map((task) => {
        const busy = Boolean(busyIds?.[task.id]);
        const confirming = confirmDeleteId === task.id;
        const meta = [
          scheduleTextFor(task),
          task.threadPath || task.threadTitle || "未绑定会话",
          "下次运行 " + (task.nextRunAt ? timeText(task.nextRunAt) || "—" : "—"),
          task.lastRunAt ? "上次运行 " + timeText(task.lastRunAt) : ""
        ].filter(Boolean).join(" · ");
        return (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task", style: styles.taskCard, children: [
          (0, react_jsx_runtime.jsxs)("div", { style: { minWidth: "0" }, children: [
            (0, react_jsx_runtime.jsx)("strong", {
              style: { display: "block", margin: "0", overflowWrap: "anywhere", fontSize: "14px", fontWeight: 600, lineHeight: "1.35" },
              title: task.name,
              children: task.name
            }),
            (0, react_jsx_runtime.jsxs)("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 10px", marginTop: "6px", minWidth: "0" }, children: [
              statusIndicator(task.status, automationStatusLabel(task)),
              (0, react_jsx_runtime.jsx)("span", { style: styles.rowMeta, title: meta, children: meta })
            ] }),
            task.lastError ? (0, react_jsx_runtime.jsx)("p", { style: { ...styles.pre, margin: "2px 0 0", color: "var(--dsw-alias-state-error-primary, #d1242f)" }, role: "alert", children: task.lastError }) : null
          ] }),
          confirming ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, role: "group", "aria-label": "确认删除定时任务", children: [
            (0, react_jsx_runtime.jsx)("span", { children: "删除这个任务？" }),
            (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              onClick: () => onConfirmDelete(task),
              children: "确认删除"
            }),
            (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              onClick: onCancelDelete,
              children: "取消"
            })
          ] }) : (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-task-actions", style: styles.actionRow, children: [
            !task.ended && task.canPause !== false ? (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              onClick: () => onToggle(task),
              children: task.status === "ACTIVE" ? "暂停" : "启用"
            }) : null,
            !task.ended ? (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              "aria-expanded": composerOpen && composerTask?.id === task.id ? "true" : "false",
              onClick: () => onEdit(task),
              children: "编辑"
            }) : null,
            !task.ended ? (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              onClick: () => onRun(task),
              children: "立即运行"
            }) : null,
            (0, react_jsx_runtime.jsx)("button", {
              type: "button",
              style: styles.smallButton,
              disabled: busy,
              onClick: () => onAskDelete(task),
              children: "删除"
            })
          ] })
        ] }, task.id);
      })
    ] })
  ] });
}

// plugins-src/@cmc/workflow-studio/src/panel.tsx
var import_jsx_runtime27 = require("react/jsx-runtime");
function WorkflowStudioPanel(props) {
  const active = props?.active !== false;
  const [workflows, setWorkflows] = react.useState(null);
  const [runs, setRuns] = react.useState(null);
  const [error, setError] = react.useState("");
  const [selectedRunId, setSelectedRunId] = react.useState(preservedState.selectedRunId);
  const [detail, setDetail] = react.useState(null);
  const [detailError, setDetailError] = react.useState("");
  const [selectedNodeId, setSelectedNodeId] = react.useState("");
  const [actionBusy, setActionBusy] = react.useState(false);
  const [actionError, setActionError] = react.useState("");
  const [startingIds, setStartingIds] = react.useState({});
  const listTicketRef = react.useRef(0);
  const listFlightRef = react.useRef(0);
  const detailTicketRef = react.useRef(0);
  const startRequestIdsRef = react.useRef(null);
  const [dagComposerOpen, setDagComposerOpen] = react.useState(preservedState.dagComposerOpen);
  const [dagComposerMounted, setDagComposerMounted] = react.useState(preservedState.dagComposerMounted);
  const [dagSeed, setDagSeed] = react.useState(preservedState.dagSeed);
  const [dagSeedNonce, setDagSeedNonce] = react.useState(preservedState.dagSeedNonce);
  const [dagCatalog, setDagCatalog] = react.useState(null);
  const [dagCatalogError, setDagCatalogError] = react.useState("");
  const [dagRuns, setDagRuns] = react.useState(null);
  const [dagRunsError, setDagRunsError] = react.useState("");
  const [dagSelectedRunId, setDagSelectedRunId] = react.useState(preservedState.dagSelectedRunId);
  const [dagDetail, setDagDetail] = react.useState(null);
  const [dagDetailError, setDagDetailError] = react.useState("");
  const [dagBusy, setDagBusy] = react.useState(false);
  const [dagActionError, setDagActionError] = react.useState("");
  const dagCatalogTicketRef = react.useRef(0);
  const dagRunsTicketRef = react.useRef(0);
  const dagDetailTicketRef = react.useRef(0);
  const dagRequestRef = react.useRef(null);
  const [tab, setTab] = react.useState(preservedState.tab);
  const [automations, setAutomations] = react.useState(null);
  const [automationsError, setAutomationsError] = react.useState("");
  const [automationSourceErrors, setAutomationSourceErrors] = react.useState([]);
  const [automationFilter, setAutomationFilter] = react.useState(preservedState.automationFilter);
  const [automationBusyIds, setAutomationBusyIds] = react.useState({});
  const [automationBusy, setAutomationBusy] = react.useState(false);
  const [automationActionError, setAutomationActionError] = react.useState("");
  const [automationNotice, setAutomationNotice] = react.useState("");
  const [automationConfirmDeleteId, setAutomationConfirmDeleteId] = react.useState("");
  const [autoComposerOpen, setAutoComposerOpen] = react.useState(preservedState.autoComposerOpen);
  const [autoComposerMounted, setAutoComposerMounted] = react.useState(preservedState.autoComposerMounted);
  const [autoSeedTask, setAutoSeedTask] = react.useState(preservedState.autoSeedTask);
  const [autoSeedNonce, setAutoSeedNonce] = react.useState(preservedState.autoSeedNonce);
  const [autoTargets, setAutoTargets] = react.useState(null);
  const [autoTargetsError, setAutoTargetsError] = react.useState("");
  const [autoModels, setAutoModels] = react.useState([]);
  const autoListTicketRef = react.useRef(0);
  const autoTargetsTicketRef = react.useRef(0);
  const autoTargetsFlightRef = react.useRef(false);
  const autoModelsLoadedRef = react.useRef(false);
  const autoRunRequestIdsRef = react.useRef(null);
  const loadDetail = react.useCallback(async (runId, keep) => {
    const ticket = ++detailTicketRef.current;
    try {
      const payload = await withTimeout(studioApi("GET", "runs/detail?runId=" + encodeURIComponent(runId)), REQUEST_TIMEOUT_MS);
      if (ticket !== detailTicketRef.current) return;
      const normalized = normalizeRunDetail(payload);
      if (!normalized) throw new Error("运行不存在");
      setDetail(normalized);
      setDetailError("");
      setSelectedNodeId((prev) => {
        if (prev && normalized.nodes.some((n) => n.nodeId === prev)) return prev;
        const preferred = activeNodes(normalized)[0] || normalized.nodes.find((n) => n.status === "failed") || normalized.nodes[0];
        return preferred ? preferred.nodeId : "";
      });
    } catch (e) {
      if (ticket !== detailTicketRef.current) return;
      if (!keep) setDetail(null);
      setDetailError(errorText(e));
    }
  }, []);
  const loadList = react.useCallback(async (keep, force) => {
    if (listFlightRef.current && !force) return;
    const ticket = ++listTicketRef.current;
    listFlightRef.current = ticket;
    try {
      const payload = await withTimeout(studioApi("GET", "workflows"), REQUEST_TIMEOUT_MS);
      if (ticket !== listTicketRef.current) return;
      const list = normalizeWorkflows(payload);
      setWorkflows(list);
      setError("");
      const perWorkflow = await mapWithConcurrency(list, RUNS_CONCURRENCY, async (w) => {
        try {
          const data = await withTimeout(studioApi("GET", "runs?workflowId=" + encodeURIComponent(w.id) + "&limit=" + RUNS_PER_WORKFLOW), REQUEST_TIMEOUT_MS);
          return normalizeRuns(data, w.title);
        } catch {
          return [];
        }
      });
      if (ticket !== listTicketRef.current) return;
      const all = perWorkflow.flat().sort((a, b) => {
        const activeTier = (run) => ACTIVE_RUN.has(run.status) ? 0 : 1;
        const ta = Date.parse(a.updatedAt || a.createdAt || "") || 0;
        const tb = Date.parse(b.updatedAt || b.createdAt || "") || 0;
        return activeTier(a) - activeTier(b) || tb - ta;
      });
      setRuns(all);
    } catch (e) {
      if (ticket !== listTicketRef.current) return;
      setError(errorText(e));
      if (!keep) {
        setWorkflows(null);
        setRuns(null);
      }
    } finally {
      if (listFlightRef.current === ticket) listFlightRef.current = 0;
    }
  }, []);
  const loadDagCatalog = react.useCallback(async () => {
    const ticket = ++dagCatalogTicketRef.current;
    try {
      const payload = await withTimeout(studioApi("GET", "dag/catalog"), REQUEST_TIMEOUT_MS);
      if (ticket !== dagCatalogTicketRef.current) return;
      setDagCatalog(normalizeDagCatalog(payload));
      setDagCatalogError("");
    } catch (e) {
      if (ticket !== dagCatalogTicketRef.current) return;
      setDagCatalogError(errorText(e));
    }
  }, []);
  const loadDagRuns = react.useCallback(async (keep) => {
    const ticket = ++dagRunsTicketRef.current;
    try {
      const payload = await withTimeout(studioApi("GET", "dag/runs"), REQUEST_TIMEOUT_MS);
      if (ticket !== dagRunsTicketRef.current) return;
      const list = normalizeDagRuns(payload);
      list.sort((a, b) => {
        const activeA = DAG_ACTIVE_RUN.has(a.status) ? 0 : 1;
        const activeB = DAG_ACTIVE_RUN.has(b.status) ? 0 : 1;
        return activeA - activeB || (Date.parse(b.updatedAt || b.createdAt || "") || 0) - (Date.parse(a.updatedAt || a.createdAt || "") || 0);
      });
      setDagRuns(list);
      setDagRunsError("");
    } catch (e) {
      if (ticket !== dagRunsTicketRef.current) return;
      setDagRunsError(errorText(e));
      if (!keep) setDagRuns(null);
    }
  }, []);
  const loadDagDetail = react.useCallback(async (runId, keep) => {
    const ticket = ++dagDetailTicketRef.current;
    try {
      const payload = await withTimeout(studioApi("GET", "dag/detail?runId=" + encodeURIComponent(runId)), REQUEST_TIMEOUT_MS);
      if (ticket !== dagDetailTicketRef.current) return;
      const normalized = normalizeDagDetail(payload);
      if (!normalized) throw new Error("运行不存在");
      setDagDetail(normalized);
      setDagDetailError("");
    } catch (e) {
      if (ticket !== dagDetailTicketRef.current) return;
      if (!keep) setDagDetail(null);
      setDagDetailError(errorText(e));
    }
  }, []);
  const loadAutomations = react.useCallback(async (keep) => {
    const ticket = ++autoListTicketRef.current;
    try {
      const payload = await withTimeout(automationApi("GET", ""), REQUEST_TIMEOUT_MS);
      if (ticket !== autoListTicketRef.current) return;
      setAutomations(normalizeAutomations(payload));
      setAutomationSourceErrors(normalizeAutomationSourceErrors(payload));
      setAutomationsError("");
    } catch (e) {
      if (ticket !== autoListTicketRef.current) return;
      setAutomationsError(errorText(e));
      if (!keep) setAutomations(null);
    }
  }, []);
  const loadAutomationTargets = react.useCallback(async (query) => {
    if (autoTargetsFlightRef.current) return;
    autoTargetsFlightRef.current = true;
    const ticket = ++autoTargetsTicketRef.current;
    try {
      const q = str2(query).trim();
      const path = "/targets?limit=60" + (q ? "&q=" + encodeURIComponent(q) : "");
      const payload = await withTimeout(automationApi("GET", path), REQUEST_TIMEOUT_MS);
      if (ticket !== autoTargetsTicketRef.current) return;
      setAutoTargets(normalizeAutomationTargets(payload));
      setAutoTargetsError("");
    } catch (e) {
      if (ticket === autoTargetsTicketRef.current) setAutoTargetsError(errorText(e));
    } finally {
      autoTargetsFlightRef.current = false;
    }
  }, []);
  const loadAutomationModels = react.useCallback(async () => {
    if (autoModelsLoadedRef.current) return;
    try {
      const payload = await withTimeout(automationApi("GET", "?harness=zcode"), REQUEST_TIMEOUT_MS);
      const models = normalizeAutomationModels(payload);
      if (models.length) {
        setAutoModels(models);
        autoModelsLoadedRef.current = true;
      }
    } catch {
    }
  }, []);
  const setAutomationTaskBusy = (id, busy) => setAutomationBusyIds((prev) => {
    const nextState = { ...prev };
    if (busy) nextState[id] = true;
    else delete nextState[id];
    return nextState;
  });
  react.useEffect(() => {
    const onOpenPanel = (event) => {
      if (event.detail?.kind !== "workflows") return;
      consumePreservedOpenTarget();
      setTab(tabForOpenDetail(event.detail));
      const target = normalizeWorkflowOpenDetail(event.detail);
      if (target.runId) {
        setDagSelectedRunId("");
        setSelectedRunId(target.runId);
        setDetail(null);
        setDetailError("");
        setActionError("");
        setSelectedNodeId("");
        void loadDetail(target.runId, false);
      }
    };
    return hostBus().onPanel(["workflows"], onOpenPanel);
  }, [loadDetail]);
  react.useEffect(() => {
    preservedState.tab = tab;
    preservedState.selectedRunId = selectedRunId;
    preservedState.dagSelectedRunId = dagSelectedRunId;
    preservedState.dagComposerOpen = dagComposerOpen;
    preservedState.dagComposerMounted = dagComposerMounted;
    preservedState.dagSeed = dagSeed;
    preservedState.dagSeedNonce = dagSeedNonce;
    preservedState.autoComposerOpen = autoComposerOpen;
    preservedState.autoComposerMounted = autoComposerMounted;
    preservedState.autoSeedTask = autoSeedTask;
    preservedState.autoSeedNonce = autoSeedNonce;
    preservedState.automationFilter = automationFilter;
  }, [tab, selectedRunId, dagSelectedRunId, dagComposerOpen, dagComposerMounted, dagSeed, dagSeedNonce, autoComposerOpen, autoComposerMounted, autoSeedTask, autoSeedNonce, automationFilter]);
  react.useEffect(() => {
    const onOpenRight = (event) => {
      const targetTab = event.detail?.tab;
      if (targetTab === "automations" || targetTab === "workflows") {
        consumePreservedOpenTarget();
        setTab(targetTab);
      }
    };
    window.addEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
    return () => window.removeEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
  }, []);
  react.useEffect(() => {
    if (!active) return;
    const pending = consumePreservedOpenTarget();
    if (!pending) return;
    setTab("workflows");
    if (pending.runId) {
      setDagSelectedRunId("");
      setSelectedRunId(pending.runId);
      setDetail(null);
      setDetailError("");
      setActionError("");
      setSelectedNodeId("");
      void loadDetail(pending.runId, false);
    }
  }, [active, loadDetail]);
  react.useEffect(() => {
    if (!active) return;
    const loadCurrent = (force) => {
      if (tab === "automations") {
        void loadAutomations(true);
        void loadAutomationTargets("");
      } else {
        void loadList(true, force);
        void loadDagRuns(true);
      }
    };
    loadCurrent(true);
    const timer = setInterval(() => {
      if (!document.hidden) loadCurrent(false);
    }, LIST_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) loadCurrent(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, tab, loadList, loadDagRuns, loadAutomations, loadAutomationTargets]);
  react.useEffect(() => {
    if (active && dagComposerMounted && dagComposerOpen && !dagCatalog) void loadDagCatalog();
  }, [active, dagComposerMounted, dagComposerOpen, dagCatalog, loadDagCatalog]);
  react.useEffect(() => {
    if (!active || tab !== "workflows" || !dagSelectedRunId || !dagDetail || !DAG_ACTIVE_RUN.has(dagDetail.status)) return;
    const timer = setInterval(() => {
      if (!document.hidden) void loadDagDetail(dagSelectedRunId, true);
    }, DETAIL_POLL_MS);
    return () => clearInterval(timer);
  }, [active, tab, dagSelectedRunId, dagDetail?.status, loadDagDetail]);
  react.useEffect(() => {
    if (!active || tab !== "workflows" || !selectedRunId || !detail || !ACTIVE_RUN.has(detail.status)) return;
    const timer = setInterval(() => {
      if (!document.hidden) void loadDetail(selectedRunId, true);
    }, DETAIL_POLL_MS);
    return () => clearInterval(timer);
  }, [active, tab, selectedRunId, detail, loadDetail]);
  const openSession = (sessionId) => {
    hostBus().emit("cmc:open-session", { sessionId });
  };
  const openDagRun = (run) => {
    listScroll.current = scrollPaneRef.current?.scrollTop || 0;
    setDagSelectedRunId(run.id);
    setDagDetail(null);
    setDagDetailError("");
    setDagActionError("");
    setSelectedRunId("");
    void loadDagDetail(run.id, false);
  };
  const toggleDagComposer = () => {
    const next = !dagComposerOpen;
    setDagComposerOpen(next);
    if (next) setDagComposerMounted(true);
  };
  const reuseDagRun = (run) => {
    if (!run) return;
    setDagSeed(draftFromDagRun(run, dagCatalog));
    setDagSeedNonce((prev) => prev + 1);
    setDagComposerMounted(true);
    setDagComposerOpen(true);
    setDagActionError("");
  };
  const startDagComposer = async (bodyCore) => {
    if (dagBusy) return;
    const fingerprint = JSON.stringify(bodyCore);
    if (!dagRequestRef.current || dagRequestRef.current.fingerprint !== fingerprint) {
      dagRequestRef.current = { fingerprint, requestId: newDagRequestId() };
    }
    const { requestId } = dagRequestRef.current;
    setDagBusy(true);
    setDagActionError("");
    try {
      const payload = await withTimeout(studioApi("POST", "dag/start", {
        parentId: bodyCore.parentId,
        requestId,
        title: bodyCore.title,
        wakeOn: bodyCore.wakeOn,
        nodes: bodyCore.nodes
      }), REQUEST_TIMEOUT_MS);
      dagRequestRef.current = null;
      const normalized = normalizeDagDetail(payload);
      const runId = normalized?.id || str2(payload?.run?.id) || str2(payload?.id);
      setDagComposerOpen(false);
      if (runId) {
        setDagSelectedRunId(runId);
        setSelectedRunId("");
        setDagDetailError("");
        if (normalized) setDagDetail(normalized);
        else {
          setDagDetail(null);
          void loadDagDetail(runId, false);
        }
      }
      void loadDagRuns(true);
    } catch (e) {
      setDagActionError(errorText(e));
    } finally {
      setDagBusy(false);
    }
  };
  const stopDagRun = async (runId) => {
    if (dagBusy || !runId) return;
    setDagBusy(true);
    setDagActionError("");
    try {
      const payload = await withTimeout(studioApi("POST", "dag/stop", { runId }), REQUEST_TIMEOUT_MS);
      const normalized = normalizeDagDetail(payload);
      if (normalized && normalized.id === dagSelectedRunId) setDagDetail(normalized);
      else if (dagSelectedRunId) await loadDagDetail(dagSelectedRunId, true);
      void loadDagRuns(true);
    } catch (e) {
      setDagActionError(errorText(e));
    } finally {
      setDagBusy(false);
    }
  };
  const openRun = (run) => {
    listScroll.current = scrollPaneRef.current?.scrollTop || 0;
    setDagSelectedRunId("");
    setSelectedRunId(run.id);
    setDetail(null);
    setDetailError("");
    setActionError("");
    setSelectedNodeId("");
    void loadDetail(run.id, false);
  };
  const runAction = async (path, body) => {
    setActionBusy(true);
    setActionError("");
    try {
      const payload = await withTimeout(studioApi("POST", path, body), REQUEST_TIMEOUT_MS);
      const normalized = normalizeRunDetail(payload);
      if (normalized && normalized.id === selectedRunId) {
        setDetail(normalized);
        setSelectedNodeId((prev) => prev && normalized.nodes.some((n) => n.nodeId === prev) ? prev : activeNodes(normalized)[0]?.nodeId || prev);
      } else if (selectedRunId) {
        await loadDetail(selectedRunId, true);
      }
      void loadList(true, true);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setActionBusy(false);
    }
  };
  const startWorkflow = async (workflow) => {
    if (!workflow?.id || startingIds[workflow.id]) return;
    if (!startRequestIdsRef.current) startRequestIdsRef.current = {};
    const requestIds = startRequestIdsRef.current;
    if (!requestIds[workflow.id]) requestIds[workflow.id] = newStartRequestId();
    const requestId = requestIds[workflow.id];
    setStartingIds((prev) => ({ ...prev, [workflow.id]: true }));
    setActionError("");
    try {
      const payload = await withTimeout(studioApi("POST", "runs/start", startBodyFor(workflow, requestId)), REQUEST_TIMEOUT_MS);
      delete requestIds[workflow.id];
      const normalized = normalizeRunDetail(payload);
      const runId = normalized?.id || (typeof payload?.id === "string" ? payload.id : "");
      if (runId) {
        setDagSelectedRunId("");
        setSelectedRunId(runId);
        setDetailError("");
        if (normalized) {
          setDetail(normalized);
          setSelectedNodeId(activeNodes(normalized)[0]?.nodeId || normalized.nodes[0]?.nodeId || "");
        } else {
          setDetail(null);
          void loadDetail(runId, false);
        }
      }
      void loadList(true, true);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setStartingIds((prev) => {
        const nextState = { ...prev };
        delete nextState[workflow.id];
        return nextState;
      });
    }
  };
  const openAutomationComposer = (task) => {
    setAutoSeedTask(task || null);
    setAutoSeedNonce((prev) => prev + 1);
    setAutoComposerMounted(true);
    setAutoComposerOpen(true);
    setAutomationActionError("");
    setAutomationNotice("");
    void loadAutomationTargets("");
    if (task?.harness === "zcode") void loadAutomationModels();
  };
  const submitAutomation = async (body) => {
    if (automationBusy) return;
    const editing = autoSeedTask;
    if (editing && !Object.keys(body).length) {
      setAutoComposerOpen(false);
      return;
    }
    setAutomationBusy(true);
    setAutomationActionError("");
    setAutomationNotice("");
    try {
      if (editing) {
        await withTimeout(automationApi("PATCH", "/" + encodeURIComponent(editing.id), body), REQUEST_TIMEOUT_MS);
      } else {
        await withTimeout(automationApi("POST", "", body), REQUEST_TIMEOUT_MS);
      }
      setAutoComposerOpen(false);
      void loadAutomations(true);
    } catch (e) {
      setAutomationActionError(errorText(e));
    } finally {
      setAutomationBusy(false);
    }
  };
  const toggleAutomation = async (task) => {
    if (!task?.id || automationBusyIds[task.id]) return;
    const nextStatus = task.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
    setAutomationTaskBusy(task.id, true);
    setAutomationActionError("");
    setAutomationNotice("");
    try {
      await withTimeout(automationApi("PATCH", "/" + encodeURIComponent(task.id), { status: nextStatus }), REQUEST_TIMEOUT_MS);
      void loadAutomations(true);
    } catch (e) {
      setAutomationActionError(errorText(e));
    } finally {
      setAutomationTaskBusy(task.id, false);
    }
  };
  const runAutomationNow = async (task) => {
    if (!task?.id || automationBusyIds[task.id]) return;
    if (!autoRunRequestIdsRef.current) autoRunRequestIdsRef.current = {};
    const requestIds = autoRunRequestIdsRef.current;
    if (!requestIds[task.id]) requestIds[task.id] = newUuid();
    const requestId = requestIds[task.id];
    setAutomationTaskBusy(task.id, true);
    setAutomationActionError("");
    setAutomationNotice("");
    try {
      const payload = await withTimeout(
        automationApi("POST", "/" + encodeURIComponent(task.id) + "/run", runNowBodyFor(task, requestId)),
        REQUEST_TIMEOUT_MS
      );
      delete requestIds[task.id];
      setAutomationNotice(str2(payload?.message) || "已发送到执行会话");
      void loadAutomations(true);
    } catch (e) {
      setAutomationActionError(errorText(e));
      void loadAutomations(true);
    } finally {
      setAutomationTaskBusy(task.id, false);
    }
  };
  const deleteAutomationTask = async (task) => {
    if (!task?.id || automationBusyIds[task.id]) return;
    setAutomationTaskBusy(task.id, true);
    setAutomationActionError("");
    setAutomationNotice("");
    try {
      await withTimeout(automationApi("DELETE", "/" + encodeURIComponent(task.id)), REQUEST_TIMEOUT_MS);
      setAutomationConfirmDeleteId("");
      setAutomationNotice("定时任务已删除");
      void loadAutomations(true);
    } catch (e) {
      setAutomationActionError(errorText(e));
    } finally {
      setAutomationTaskBusy(task.id, false);
    }
  };
  const handlers = {
    openSession,
    busy: actionBusy,
    retryNode: (nodeId) => {
      if (detail) void runAction("runs/retry", { runId: detail.id, nodeId });
    }
  };
  const titleOf = (id) => detail?.nodes.find((n) => n.nodeId === id)?.title || id || "未知步骤";
  const dagRunningCount = (dagRuns || []).filter((r2) => DAG_ACTIVE_RUN.has(r2.status)).length;
  const selectedNode = detail?.nodes.find((n) => n.nodeId === selectedNodeId) || activeNodes(detail)[0] || detail?.nodes.find((n) => n.status === "failed") || detail?.nodes[0] || null;
  const scrollPaneRef = react.useRef(null);
  react.useEffect(() => {
    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = preservedState.scrollTop;
  }, []);
  const runKey = selectedRunId || dagSelectedRunId;
  const listScroll = react.useRef(0);
  const previousRun = react.useRef(runKey);
  react.useEffect(() => {
    if (previousRun.current === runKey) return;
    previousRun.current = runKey;
    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = runKey ? 0 : listScroll.current;
  }, [runKey]);
  const backToList = () => {
    setSelectedRunId("");
    setDagSelectedRunId("");
    setActionError("");
    setDagActionError("");
  };
  const titleSummary = tab === "automations" ? automations ? automations.length + " 个定时任务" : "" : workflows ? workflows.length + " 个工作流" : "";
  const refreshTitle = () => {
    if (tab === "automations") {
      void loadAutomations(true);
      void loadAutomationTargets("");
    } else {
      void loadList(false, true);
      void loadDagRuns(true);
      if (selectedRunId) void loadDetail(selectedRunId, true);
      if (dagSelectedRunId) void loadDagDetail(dagSelectedRunId, true);
    }
  };
  return (0, react_jsx_runtime.jsxs)("div", {
    className: "cmc-wf-panel",
    style: styles.panelRoot,
    children: [
      (0, react_jsx_runtime.jsxs)("header", { style: styles.topBar, children: [
        (0, react_jsx_runtime.jsx)("span", { style: styles.headTitle, children: "自动化" }),
        titleSummary ? (0, react_jsx_runtime.jsx)("span", { className: "cmc-wf-title-summary", style: { ...styles.rowMeta, flex: "none", whiteSpace: "nowrap" }, children: titleSummary }) : null,
        (0, react_jsx_runtime.jsx)("span", { style: { flex: "1", minWidth: "0" } }),
        (0, react_jsx_runtime.jsx)("button", {
          type: "button",
          className: "cmc-wf-icon-btn",
          style: styles.iconButton,
          "aria-label": "刷新自动化",
          title: "刷新自动化",
          onClick: refreshTitle,
          children: (0, react_jsx_runtime.jsx)(WfRefreshIcon, {})
        })
      ] }),
      (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-tabs", style: styles.tabRow, role: "tablist", "aria-label": "自动化分类", children: [
        (0, react_jsx_runtime.jsx)("button", {
          type: "button",
          role: "tab",
          style: tab === "automations" ? { ...styles.tabButton, ...styles.tabButtonActive } : styles.tabButton,
          "aria-selected": tab === "automations" ? "true" : "false",
          onClick: () => setTab("automations"),
          children: "定时任务"
        }),
        (0, react_jsx_runtime.jsx)("button", {
          type: "button",
          role: "tab",
          style: tab === "workflows" ? { ...styles.tabButton, ...styles.tabButtonActive } : styles.tabButton,
          "aria-selected": tab === "workflows" ? "true" : "false",
          onClick: () => setTab("workflows"),
          children: "工作流"
        })
      ] }),
      (0, react_jsx_runtime.jsxs)("div", {
        ref: scrollPaneRef,
        style: styles.scrollPane,
        onScroll: (e) => {
          preservedState.scrollTop = e?.currentTarget?.scrollTop ?? preservedState.scrollTop;
        },
        children: [
          tab === "workflows" ? (0, react_jsx_runtime.jsxs)("div", { className: "cmc-wf-toolbar", style: { ...styles.contentPad, paddingBottom: "0px" }, children: [
            (0, react_jsx_runtime.jsx)("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" }, children: [
              runKey && !dagComposerOpen ? /* @__PURE__ */ (0, import_jsx_runtime27.jsx)("button", { type: "button", style: styles.smallButton, onClick: backToList, children: "‹ 返回工作流" }) : null,
              (0, react_jsx_runtime.jsx)("span", { style: { flex: "1" } }),
              (0, react_jsx_runtime.jsx)("button", {
                type: "button",
                style: styles.smallButton,
                "aria-expanded": dagComposerOpen ? "true" : "false",
                "aria-controls": "dag-composer",
                onClick: toggleDagComposer,
                children: dagComposerOpen ? "收起编排" : "新建编排"
              })
            ] })
          ] }) : null,
          dagComposerMounted ? (0, react_jsx_runtime.jsxs)("div", { hidden: !dagComposerOpen, style: styles.contentPad, children: [
            dagCatalogError && dagCatalog ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagCatalogError }) : null,
            dagActionError ? (0, react_jsx_runtime.jsx)("p", { style: styles.error, role: "alert", children: dagActionError }) : null,
            (0, react_jsx_runtime.jsx)(DagComposer, {
              catalog: dagCatalog,
              catalogError: dagCatalogError,
              busy: dagBusy,
              initialDraft: dagSeed,
              heading: dagSeed ? "编辑编排" : "新建编排",
              onReload: () => void loadDagCatalog(),
              onStart: (body) => void startDagComposer(body)
            }, dagSeedNonce)
          ] }) : null,
          tab === "workflows" ? (0, react_jsx_runtime.jsxs)("div", { hidden: dagComposerOpen, style: styles.contentPad, children: [
            (0, react_jsx_runtime.jsx)(WorkflowView, {
              dagSelectedRunId,
              selectedRunId,
              error,
              runs,
              workflows,
              dagRuns,
              startingIds,
              detail,
              detailError,
              actionError,
              actionBusy,
              selectedNode,
              handlers,
              titleOf,
              loadList,
              loadDetail,
              openRun,
              startWorkflow,
              runAction,
              setActionError,
              setSelectedNodeId
            }),
            (0, react_jsx_runtime.jsx)(DagRunsView, {
              selectedRunId,
              dagRunningCount,
              dagComposerOpen,
              dagActionError,
              dagRunsError,
              dagSelectedRunId,
              dagRuns,
              dagDetailError,
              dagDetail,
              dagBusy,
              loadDagRuns,
              loadDagDetail,
              openDagRun,
              reuseDagRun,
              stopDagRun
            })
          ] }) : (0, react_jsx_runtime.jsx)(AutomationList, {
            tasks: automations,
            loadingError: automationsError,
            sourceErrors: automationSourceErrors,
            filter: automationFilter,
            onFilterChange: setAutomationFilter,
            busyIds: automationBusyIds,
            confirmDeleteId: automationConfirmDeleteId,
            actionError: automationActionError,
            notice: automationNotice,
            onRefresh: () => {
              void loadAutomations(true);
              void loadAutomationTargets("");
            },
            onCreate: () => openAutomationComposer(null),
            onToggle: (task) => void toggleAutomation(task),
            onEdit: (task) => openAutomationComposer(task),
            onRun: (task) => void runAutomationNow(task),
            onAskDelete: (task) => setAutomationConfirmDeleteId(task.id),
            onCancelDelete: () => setAutomationConfirmDeleteId(""),
            onConfirmDelete: (task) => void deleteAutomationTask(task),
            composerMounted: autoComposerMounted,
            composerOpen: autoComposerOpen,
            composerTask: autoSeedTask,
            composerNonce: autoSeedNonce,
            targets: autoTargets,
            targetsError: autoTargetsError,
            models: autoModels,
            composerBusy: automationBusy,
            onSearchTargets: (q) => void loadAutomationTargets(q),
            onNeedModels: () => void loadAutomationModels(),
            onComposerSubmit: (body) => void submitAutomation(body),
            onComposerCancel: () => setAutoComposerOpen(false)
          })
        ]
      }),
      (0, react_jsx_runtime.jsx)("style", { children: AUTOMATION_PANEL_CSS + '\n/* ZCode 官方工作流样式（wf-*），源自上游 82a618d43999f50b22115cfba5d602ec2c6b9e8b\n * packages/ui/src/styles.css，Apache-2.0。原文照录，仅截取工作流段。\n * 下方 :root 回退变量是本地控制台主题映射，不改官方规则本身。 */\n/* 工作流图·行进边（docs/dynamic-workflow/presentation.md「Rails and arcs」）：控制流进入正在运行的站所走的\n * 那条边**亮着、不动**——它说的是过去（控制流走了这条边），动作属于正在运行的灯（下面的 wf-beat）。\n * 光是灯的颜色，在灯那一头最亮、朝控制流来的方向淡去，像灯照亮了自己来的路。之前是一条沿边滚动的\n * 警示色虚线，读起来像「还在从上一站往这一站赶路」。\n * 平轨道是一条 border，光叠在 ::after 上：1.5px、圆头，从远端的全透明到 80% 处的满色，右端越过轨道\n * 末端 4px 好贴到光晕上。SVG 里的边（弧、分叉与汇合曲线、脊线的曲线）由 WorkflowMarchLight.tsx 画一条\n * .wf-lit 路径，描边是沿路径首尾铺的渐变。全是静止的墨，reduced-motion 下无需改动。 */\n.wf-rail-march::after {\n  content: "";\n  position: absolute;\n  left: 0;\n  right: -4px;\n  top: -1.25px;\n  height: 1.5px;\n  border-radius: 9999px;\n  background: linear-gradient(90deg, transparent, var(--color-warning) 80%);\n}\n.wf-lit {\n  fill: none;\n  stroke-width: 1.5;\n  stroke-linecap: round;\n}\n\n/* 流轨（docs/dynamic-workflow/presentation.md「Stream rails」）：站头行上的流轨把 border 变透明，线改由\n * ::before 画，正中留出 22px 的缺口给三枚 chevron（WorkflowStreamChevrons.tsx）。线本身不动、不亮；\n * 正在流的 chevron 沿流向依次亮起（wf-stream-flow，每枚相隔 0.15s）——这是边上唯一允许的动作，因为\n * 它说的正是「东西此刻正从上一站往下一站走」。reduced-motion 下停在满色。 */\n.wf-rail-stream {\n  border-top-color: transparent;\n}\n.wf-rail-stream::before {\n  content: "";\n  position: absolute;\n  left: 0;\n  right: 0;\n  top: -1px;\n  height: 1px;\n  border-radius: 9999px;\n  background: linear-gradient(\n    90deg,\n    var(--color-foreground-subtlest) calc(50% - 11px),\n    transparent calc(50% - 11px) calc(50% + 11px),\n    var(--color-foreground-subtlest) calc(50% + 11px)\n  );\n}\n@keyframes wf-stream-flow {\n  0%,\n  100% {\n    opacity: 0.3;\n  }\n  40% {\n    opacity: 1;\n  }\n}\n@media (prefers-reduced-motion: no-preference) {\n  .wf-stream-flow {\n    animation: wf-stream-flow 1.2s var(--wf-ease, ease-in-out) infinite;\n  }\n}\n\n/* 侧栏脊线（docs/dynamic-workflow/presentation.md「The spine」）：行进段是两截 1.5px 的竖条，按\n * data-rail-position 选渐变——上一节的下半截从透明淡入到七成，运行那一节的上半截从七成涨到满、一直亮进\n * 灯里，整节穿过的 full 是平的七成。脊线的灯与卡上的灯同一个类（wf-lamp-running），一起搏动。 */\n.wf-spine-march[data-rail-position="below"] {\n  background: linear-gradient(\n    180deg,\n    transparent,\n    color-mix(in oklab, var(--color-warning) 70%, transparent)\n  );\n}\n.wf-spine-march[data-rail-position="above"] {\n  background: linear-gradient(\n    180deg,\n    color-mix(in oklab, var(--color-warning) 70%, transparent),\n    var(--color-warning)\n  );\n}\n.wf-spine-march[data-rail-position="full"] {\n  background: color-mix(in oklab, var(--color-warning) 70%, transparent);\n}\n\n/* 工作流时间线·运动词汇（docs/dynamic-workflow/presentation.md「The pill」）：四个时长\n * 一条曲线，卡片、确认窗与侧栏清单共用。到场 / 弹入 / 展开 / 换词只动 opacity 与 transform，\n * 灯与墨迹只动颜色；从不动布局属性。reduced-motion 下全部归零，循环停在静止帧。 */\n.wf-motion {\n  --wf-t-fast: 120ms;\n  --wf-t-base: 160ms;\n  --wf-t-enter: 200ms;\n  --wf-t-ink: 320ms;\n  --wf-ease: cubic-bezier(0.22, 0.61, 0.36, 1);\n  /* 正在运行的灯的心跳周期；脊线与卡共用。 */\n  --wf-beat: 1.6s;\n}\n.wf-pill {\n  box-shadow: inset 0 0 0 1px transparent;\n  transition:\n    background-color var(--wf-t-base) var(--wf-ease),\n    box-shadow var(--wf-t-base) var(--wf-ease),\n    transform var(--wf-t-fast) var(--wf-ease);\n}\n.wf-pill-avatar {\n  transition:\n    transform var(--wf-t-base) var(--wf-ease),\n    background-color var(--wf-t-base) var(--wf-ease);\n}\n.wf-pill-name {\n  transition: color var(--wf-t-base) var(--wf-ease);\n}\n.wf-pill-go {\n  opacity: 0;\n  transform: scale(0.6);\n  transition:\n    opacity var(--wf-t-base) var(--wf-ease),\n    transform var(--wf-t-base) var(--wf-ease),\n    color var(--wf-t-base) var(--wf-ease);\n}\n.wf-pill-open:hover,\n.wf-pill-open:focus-visible {\n  background-color: var(--color-surface-hover);\n  box-shadow: inset 0 0 0 1px\n    color-mix(in oklab, var(--wf-avatar, var(--color-border-hover)) 35%, transparent);\n}\n/* 代理胶囊仅用底色反馈悬停，避免彩色描边抢占状态层级。 */\n.wf-agent-pill:hover {\n  box-shadow: none;\n}\n.wf-pill-open:hover .wf-pill-avatar,\n.wf-pill-open:focus-visible .wf-pill-avatar {\n  transform: scale(1.08);\n  background-color: color-mix(\n    in oklab,\n    var(--wf-avatar, var(--color-border-hover)) 30%,\n    transparent\n  );\n}\n.wf-pill-open:hover .wf-pill-name,\n.wf-pill-open:focus-visible .wf-pill-name {\n  color: var(--color-foreground);\n}\n.wf-pill-open:hover .wf-pill-go,\n.wf-pill-open:focus-visible .wf-pill-go {\n  opacity: 1;\n  transform: none;\n  color: var(--color-foreground-subtle);\n}\n/* 产物药丸的方形瓦片（追记「产物药丸」）：墨灰，悬停时抬到 hover 色、字形转前景色；不像头像那样\n * 放大——形状说「什么」，不抢颜色说「谁」的戏。 */\n.wf-pill-tile {\n  transition:\n    background-color var(--wf-t-base) var(--wf-ease),\n    color var(--wf-t-base) var(--wf-ease);\n}\n.wf-pill-open:hover .wf-pill-tile,\n.wf-pill-open:focus-visible .wf-pill-tile {\n  background-color: var(--color-hover);\n  color: var(--color-foreground);\n}\n/* 尾槽里 ↗ 顶替状态标记：标记缩出、箭头缩入，同一格、同一拍。 */\n.wf-pill-open:hover .wf-mark,\n.wf-pill-open:focus-visible .wf-mark {\n  opacity: 0;\n  transform: scale(0.6);\n}\n.wf-pill-open:active {\n  transform: scale(0.985);\n}\n/* 「还有 n 个」那一行（追记「五枚药丸与一扇门」）：三张脸叠成一叠、各带一圈底色描边好分开，悬停时\n * 扇开两格。它是一扇门不是状态，所以 ↗ 不等悬停就在（没有状态标记可让位，空尾槽读作「没东西」）。 */\n.wf-more-face {\n  border-radius: 35%;\n  box-shadow: 0 0 0 1.5px var(--color-background);\n  transition: margin-left var(--wf-t-base) var(--wf-ease);\n}\n.wf-more-deck > * + * {\n  margin-left: -5px;\n}\n.wf-more-row:hover .wf-more-deck > * + *,\n.wf-more-row:focus-visible .wf-more-deck > * + * {\n  margin-left: -2px;\n}\n.wf-pill-go-rest {\n  opacity: 1;\n  transform: none;\n}\n/* 迷你量条（追记「阶段名册」）的段宽随计数过渡，读作「又结算了几个」。 */\n.wf-meter-seg {\n  transition: flex-grow var(--wf-t-ink) var(--wf-ease);\n}\n/* 完成卡的产物瓦片（docs/dynamic-workflow/transcript-and-notifications.md「Artifact tiles」）：悬停时预览框的边\n * 抬到 hover 色、说明行的 kind 瓦片与名字转前景、尾槽里 ↗ 顶替版本号——与药丸同一套语法，\n * 只是「抬起」落在预览框上而不是整块底色上。\n * 结构（WorkflowArtifactTile 文件头的 Bug 原因）：预览框是按钮的**兄弟**，按钮用 ::after 铺满整张瓦片\n * 接住点击；所以框的悬停态从瓦片容器上用 :has() 读按钮的状态，焦点环也画在容器上。 */\n.wf-tile-hit::after {\n  content: "";\n  position: absolute;\n  inset: 0;\n  border-radius: 0.5rem;\n}\n.wf-tile:has(.wf-tile-hit:focus-visible) {\n  outline: 2px solid color-mix(in oklab, var(--color-ring) 40%, transparent);\n  outline-offset: 2px;\n  border-radius: 0.5rem;\n}\n.wf-tile-frame {\n  transition:\n    border-color var(--wf-t-base) var(--wf-ease),\n    transform var(--wf-t-fast) var(--wf-ease);\n}\n.wf-tile:has(.wf-tile-open:hover) .wf-tile-frame,\n.wf-tile:has(.wf-tile-open:focus-visible) .wf-tile-frame {\n  border-color: var(--color-border-hover);\n}\n.wf-tile-open:hover .wf-pill-tile,\n.wf-tile-open:focus-visible .wf-pill-tile {\n  background-color: var(--color-hover);\n  color: var(--color-foreground);\n}\n.wf-tile-open:hover .wf-pill-go,\n.wf-tile-open:focus-visible .wf-pill-go {\n  opacity: 1;\n  transform: none;\n  color: var(--color-foreground-subtle);\n}\n.wf-tile-open:hover .wf-mark,\n.wf-tile-open:focus-visible .wf-mark {\n  opacity: 0;\n  transform: scale(0.6);\n}\n.wf-tile:has(.wf-tile-open:active) .wf-tile-frame {\n  transform: scale(0.99);\n}\n/* 产物索引的行（docs/dynamic-workflow/transcript-and-notifications.md「The index」）：交付物行之后的其余产物是一行行\n * 文字，不是框。悬停 / 聚焦时整行填 surface-hover（像侧栏行），kind 图标转前景，尾槽里 ↗ 顶替版本号——\n * 与药丸同一套语法，只是没有底色也没有描边：一行文字的抬起只需要一层填色。「还有 N 个」那一行是\n * 一扇门，↗ 不等悬停就在（wf-pill-go-rest）。 */\n.wf-line {\n  transition: background-color var(--wf-t-base) var(--wf-ease);\n}\n.wf-line-icon {\n  transition: color var(--wf-t-base) var(--wf-ease);\n}\n.wf-line-open:hover,\n.wf-line-open:focus-visible {\n  background-color: var(--color-surface-hover);\n}\n.wf-line-open:hover .wf-line-icon,\n.wf-line-open:focus-visible .wf-line-icon {\n  color: var(--color-foreground);\n}\n.wf-line-open:hover .wf-pill-go,\n.wf-line-open:focus-visible .wf-pill-go {\n  opacity: 1;\n  transform: none;\n  color: var(--color-foreground-subtle);\n}\n.wf-line-open:hover .wf-mark,\n.wf-line-open:focus-visible .wf-mark {\n  opacity: 0;\n  transform: scale(0.6);\n}\n/* 预览区里的文档缩略：按 2× 排版再缩到一半——是内容的缩略，不是把界面字号调小。\n * 盒子的宽**和高**都按倍数放大再缩回框内：只放宽不放高，缩后的盒子只盖住框的上半截，下半截空白。 */\n.wf-preview-doc {\n  position: absolute;\n  top: 0;\n  left: 0;\n  width: 200%;\n  height: 200%;\n  transform: scale(0.5);\n  transform-origin: top left;\n  padding: 22px 26px;\n  overflow: hidden;\n  animation: wf-arrive var(--wf-t-ink, 320ms) var(--wf-ease, ease);\n}\n.wf-station {\n  transition: color var(--wf-t-base) var(--wf-ease);\n}\n.wf-lamp {\n  transition:\n    background-color var(--wf-t-ink) var(--wf-ease),\n    border-color var(--wf-t-ink) var(--wf-ease),\n    box-shadow var(--wf-t-base) var(--wf-ease);\n}\n/* 正在运行的灯（presentation.md「Lamps」）：常亮的 3px 光晕，加每 1.6s 一下心跳（wf-beat）——灯鼓到 1.12 倍\n * 再落回，同时从光晕边缘放出一圈环，涨到灯外 8px 时淡尽。环是第二层 box-shadow，静止时透明；灯是页面上\n * 唯一在走时钟的东西。reduced-motion 下只剩常亮的光晕。 */\n.wf-lamp-running {\n  box-shadow:\n    0 0 0 3px color-mix(in oklab, var(--color-warning) 20%, transparent),\n    0 0 0 3px transparent;\n}\n/* 留白（docs/dynamic-workflow/presentation.md「Holes on the timeline」）：等待中的虚线灯带 3px **常亮**的\n * 警示色光晕——不搏动，那里没有东西在跑，run 在等主代理写代码。尾巴留白的残段向右淡出：脚本的结尾\n * 还没写下。补全行草稿线上的邻站 40% 墨：它们只是上下文。 */\n.wf-lamp-hole-waiting {\n  box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-warning) 20%, transparent);\n}\n.wf-tail-stub {\n  -webkit-mask-image: linear-gradient(90deg, #000, transparent);\n  mask-image: linear-gradient(90deg, #000, transparent);\n}\n.wf-ghost {\n  opacity: 0.4;\n}\n/* 补全的框（docs/dynamic-workflow/presentation.md「Filled with phases」「The stroke」）：一根 1px、轨道同墨的线，\n * 路径 pathLength = 1。静止时透明、虚线偏移 1；指针或键盘焦点落在头上（data-fill-on）时偏移 420ms 走到 0——\n * 一笔从名字的右端画出、收在笔上；离开时整根线 160ms 淡出，淡完才把偏移、颜色与线宽拨回去（不倒着擦掉）。\n * 新鲜的两秒是动画而不是过渡：框在那一帧刚挂载，已经是亮的，没有「之前」可过渡。 */\n.wf-fill-frame {\n  fill: none;\n  stroke: var(--color-workflow-trace);\n  stroke-width: 1;\n  stroke-linecap: round;\n  stroke-linejoin: round;\n  stroke-dasharray: 1;\n  stroke-dashoffset: 1;\n  opacity: 0;\n  transition:\n    opacity 160ms var(--wf-ease),\n    stroke-dashoffset 0s linear 160ms,\n    stroke 0s linear 160ms,\n    stroke-width 0s linear 160ms;\n}\n.wf-fill-frame[data-fill-on="true"] {\n  opacity: 1;\n  stroke-dashoffset: 0;\n  transition:\n    stroke-dashoffset 420ms var(--wf-ease),\n    opacity 0s;\n}\n.wf-fill-frame-fresh {\n  stroke: var(--color-warning);\n  stroke-width: 1.5;\n  animation: wf-fill-stroke 420ms var(--wf-ease);\n}\n@keyframes wf-fill-stroke {\n  from {\n    stroke-dashoffset: 1;\n  }\n  to {\n    stroke-dashoffset: 0;\n  }\n}\n.wf-fill-head {\n  transition: color var(--wf-t-base) var(--wf-ease);\n}\n.wf-station-open:hover .wf-lamp[data-lamp="pending"] {\n  box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-foreground) 10%, transparent);\n}\n.wf-station-open:hover .wf-lamp[data-lamp="done"] {\n  box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-success) 18%, transparent);\n}\n.wf-station-open:hover .wf-lamp[data-lamp="failed"] {\n  box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-destructive) 18%, transparent);\n}\n.wf-ink {\n  transition:\n    stroke var(--wf-t-ink) var(--wf-ease),\n    fill var(--wf-t-ink) var(--wf-ease),\n    border-color var(--wf-t-ink) var(--wf-ease);\n}\n/* 入场动画不带 fill：只声明 from 帧，播完即交还给悬停过渡（标记让位、按下缩放）。 */\n.wf-arrive {\n  animation: wf-arrive var(--wf-t-enter) var(--wf-ease);\n}\n.wf-mark {\n  transform-origin: center;\n  animation: wf-mark 180ms var(--wf-ease);\n  transition:\n    opacity var(--wf-t-base) var(--wf-ease),\n    transform var(--wf-t-base) var(--wf-ease);\n}\n.wf-unfold {\n  animation: wf-unfold var(--wf-t-enter) var(--wf-ease);\n}\n.wf-swap {\n  display: inline-block;\n  animation: wf-swap var(--wf-t-enter) var(--wf-ease);\n}\n.wf-draw {\n  stroke-dasharray: 1;\n  stroke-dashoffset: 1;\n  animation: wf-draw 420ms var(--wf-ease) forwards;\n}\n.wf-caret {\n  animation: wf-caret 1s step-end infinite;\n}\n/* 草稿的笔（追记「书写效果」）：轨道段从左伸出、灯落地，然后名字逐字写出。 */\n.wf-rail-grow {\n  transform-origin: left center;\n  animation: wf-rail-grow var(--wf-t-base) var(--wf-ease);\n}\n.wf-land {\n  animation: wf-land var(--wf-t-enter) var(--wf-ease);\n}\n/* 补全的生长（docs/dynamic-workflow/presentation.md「Holes on the timeline」的「Growth」）：插入列右侧的站\n * 从 −插入宽度（`--wf-slide`）滑到布局位置，320ms；播完即是布局位置，无需再提交。 */\n.wf-slide {\n  animation: wf-slide 320ms var(--wf-ease);\n}\n/* 轮尾摘要（追记「轮尾摘要」）：展开 / 收起时外框高度在两个值之间过渡；展开时药丸挂载、依次\n * 落地（wf-arrive + 30 ms 错位），收起时只收高度。 */\n.wf-digest-plot {\n  transition: height var(--wf-t-ink) var(--wf-ease);\n}\n/* 边檐（docs/dynamic-workflow/presentation.md「Overflow: the ledge」）：时间线自由滚动，原生滚动条隐藏；\n * 折到檐上的站在内容里淡出（160 ms 后 visibility 才切，淡出期间不可点也不可聚焦）；檐上的灯悬停\n * 放大 1.25；底部 2px 滚动条静止时隐形，指针在时间线上或正在滚 / 拖时露出，悬停轨道加粗到 4px。 */\n.wf-scroller {\n  scrollbar-width: none;\n}\n.wf-scroller::-webkit-scrollbar {\n  display: none;\n}\n.wf-foldable {\n  transition:\n    opacity var(--wf-t-base) var(--wf-ease),\n    visibility 0s linear 0s;\n}\n.wf-folded {\n  opacity: 0;\n  visibility: hidden;\n  transition:\n    opacity var(--wf-t-base) var(--wf-ease),\n    visibility 0s linear var(--wf-t-base);\n}\n.wf-ledge-lamp {\n  transition: transform var(--wf-t-base) var(--wf-ease);\n}\n.wf-ledge-lamp:hover,\n.wf-ledge-lamp:focus-visible {\n  transform: scale(1.25);\n}\n.wf-sb {\n  opacity: 0;\n  transition:\n    opacity var(--wf-t-base) var(--wf-ease),\n    height var(--wf-t-fast) var(--wf-ease);\n}\n.wf-timeline:hover .wf-sb,\n.wf-sb[data-scrolling="true"],\n.wf-sb[data-dragging="true"] {\n  opacity: 1;\n}\n.wf-sb:hover,\n.wf-sb[data-dragging="true"] {\n  height: 4px;\n}\n@media (prefers-reduced-motion: no-preference) {\n  .wf-lamp-running {\n    animation: wf-beat var(--wf-beat, 1.6s) var(--wf-ease, ease-in-out) infinite;\n  }\n}\n/* 工作区 transcript（docs/dynamic-workflow/presentation.md「The pill」视觉修订）：\n * 条目依次到场（wf-arrive + 每张错 24 ms，封顶 360 ms）；章头的横线从左长出；命令输出的尾巴\n * 与展开面板从上方落下；落点那个条目到位后底色亮一下再退回（一次，不是常驻的焦点带）；\n * 运行中的动词扫光；状态词换值时旧词退场新词进场（wf-swap）。全部只动 opacity / transform /\n * background-color；reduced-motion 下到场、落点与扫光都归零。 */\n.wf-ws-entry {\n  transition: background-color var(--wf-t-base) var(--wf-ease);\n}\n.wf-ws-landed {\n  animation: wf-ws-land 1.4s var(--wf-ease) 1;\n}\n/* 详情页的落点（追记「五枚药丸与一扇门」）：节头到位后底色持 400 ms 再用 800 ms 退回，一次。 */\n.wf-landed {\n  animation: wf-land 1.2s var(--wf-ease) 1;\n}\n@keyframes wf-land {\n  0%,\n  33% {\n    background-color: var(--color-surface-hover);\n  }\n  100% {\n    background-color: transparent;\n  }\n}\n@media (prefers-reduced-motion: reduce) {\n  .wf-landed {\n    animation: none;\n  }\n}\n.wf-ws-body {\n  animation: wf-unfold var(--wf-t-enter) var(--wf-ease);\n}\n.wf-ws-peek {\n  animation: wf-unfold var(--wf-t-enter) var(--wf-ease);\n  -webkit-mask-image:\n    linear-gradient(180deg, rgba(0, 0, 0, 0.35), #000 40%),\n    linear-gradient(90deg, #000 82%, transparent);\n  -webkit-mask-composite: source-in;\n  mask-image:\n    linear-gradient(180deg, rgba(0, 0, 0, 0.35), #000 40%),\n    linear-gradient(90deg, #000 82%, transparent);\n  mask-composite: intersect;\n}\n.wf-ws-rule {\n  transform-origin: left center;\n  animation: wf-rail-grow var(--wf-t-ink) var(--wf-ease);\n}\n.wf-ws-shine {\n  color: transparent;\n  background: linear-gradient(\n    90deg,\n    var(--color-foreground-subtle) 0%,\n    var(--color-foreground) 40%,\n    var(--color-foreground-subtle) 80%\n  );\n  background-size: 200% 100%;\n  -webkit-background-clip: text;\n  background-clip: text;\n  animation: wf-ws-shine 2.4s linear infinite;\n}\n@keyframes wf-ws-land {\n  0% {\n    background-color: transparent;\n  }\n  20% {\n    background-color: var(--color-surface-hover);\n  }\n  100% {\n    background-color: transparent;\n  }\n}\n@keyframes wf-ws-shine {\n  to {\n    background-position: 200% 0;\n  }\n}\n@media (prefers-reduced-motion: reduce) {\n  .wf-ws-landed,\n  .wf-ws-body,\n  .wf-ws-peek,\n  .wf-ws-rule {\n    animation: none;\n  }\n  .wf-ws-shine {\n    animation: none;\n    color: var(--color-foreground-subtle);\n    background: none;\n  }\n}\n/* 瓦片脸：身份色不随表情改变，动作只作用于眼睛，机身始终静止。 */\n.wf-face {\n  min-width: 20px;\n  min-height: 20px;\n  flex-shrink: 0;\n  --wf-face-body: #54b9a6;\n  --wf-face-eye: #ffffff;\n  --wf-face-x: 0px;\n  --wf-face-y: 0px;\n}\n.wf-face-eyes {\n  transform: translate(var(--wf-face-x), var(--wf-face-y));\n  transition: transform 360ms ease-in-out;\n}\n.wf-face-lids {\n  transform-box: fill-box;\n  transform-origin: center;\n}\n.wf-face [data-eye-expression] {\n  display: none;\n}\n.wf-face[data-expression="dots"] [data-eye-expression="dots"],\n.wf-face[data-expression="pill"] [data-eye-expression="pill"] {\n  display: inline;\n}\n.wf-face[data-expression="happy"] [data-eye-expression="happy"] {\n  display: inline;\n}\n.wf-face[data-expression="sleepy"] [data-eye-expression="sleepy"] {\n  display: inline;\n}\n.wf-face[data-expression="focused"] [data-eye-expression="focused"] {\n  display: inline;\n}\n.wf-face[data-expression="sad"] [data-eye-expression="sad"] {\n  display: inline;\n}\n.wf-face[data-expression="confused"] [data-eye-expression="confused"] {\n  display: inline;\n}\n\n.wf-face[data-motion="blink"] .wf-face-lids {\n  animation: wf-face-blink var(--wf-face-blink-time, 230ms) ease-in-out var(--wf-face-blinks, 2);\n}\n.wf-face[data-motion="morph"] .wf-face-lids {\n  animation: wf-face-morph 180ms ease-in-out;\n}\n.wf-face[data-motion="hop"] .wf-face-bounce {\n  animation: wf-face-hop 240ms ease-in-out var(--wf-face-hops, 2);\n}\n.wf-face-closed {\n  opacity: 0;\n}\n.wf-face[data-motion="blink"] .wf-face-closed {\n  animation: wf-face-closed-blink var(--wf-face-blink-time, 230ms) ease-in-out\n    var(--wf-face-blinks, 2);\n}\n.wf-face[data-motion="morph"] .wf-face-closed {\n  animation: wf-face-closed-morph 180ms ease-in-out;\n}\n@keyframes wf-face-blink {\n  0%,\n  70%,\n  100% {\n    transform: scaleY(1);\n    opacity: 1;\n  }\n  35% {\n    transform: scaleY(0.333333);\n    opacity: 0;\n  }\n}\n@keyframes wf-face-closed-blink {\n  0%,\n  70%,\n  100% {\n    opacity: 0;\n  }\n  35% {\n    opacity: 1;\n  }\n}\n@keyframes wf-face-morph {\n  0%,\n  100% {\n    transform: scaleY(1);\n    opacity: 1;\n  }\n  40%,\n  50% {\n    transform: scaleY(0.333333);\n    opacity: 0;\n  }\n}\n@keyframes wf-face-closed-morph {\n  0%,\n  100% {\n    opacity: 0;\n  }\n  40%,\n  50% {\n    opacity: 1;\n  }\n}\n.wf-face[data-motion="float"] .wf-face-bounce {\n  animation: wf-face-float 600ms ease-in-out var(--wf-face-floats, 1);\n}\n.wf-face[data-motion="shake"] .wf-face-bounce {\n  animation: wf-face-shake 90ms linear var(--wf-face-shakes, 3);\n}\n@keyframes wf-face-float {\n  0%,\n  100% {\n    transform: translateY(0);\n  }\n  30% {\n    transform: translateY(-0.5px);\n  }\n  70% {\n    transform: translateY(0.5px);\n  }\n}\n@keyframes wf-face-shake {\n  0%,\n  100% {\n    transform: translate(0, 0);\n  }\n  25% {\n    transform: translate(-0.9px, -0.35px);\n  }\n  75% {\n    transform: translate(0.9px, 0.35px);\n  }\n}\n.wf-face[data-motion="dots-wave"] [data-eye-expression="dots"] circle {\n  animation: wf-face-dot-float 500ms ease-in-out both;\n}\n.wf-face[data-motion="dots-wave"] [data-eye-expression="dots"] circle:nth-child(2) {\n  animation-delay: 200ms;\n}\n.wf-face[data-motion="dots-wave"] [data-eye-expression="dots"] circle:nth-child(3) {\n  animation-delay: 400ms;\n}\n@keyframes wf-face-dot-float {\n  0%,\n  100% {\n    transform: translateY(0);\n  }\n  50% {\n    transform: translateY(-1.5px);\n  }\n}\n@keyframes wf-face-hop {\n  0%,\n  100% {\n    transform: translateY(0);\n  }\n  35% {\n    transform: translateY(-1px);\n  }\n  70% {\n    transform: translateY(0.7px);\n  }\n}\n@keyframes wf-arrive {\n  from {\n    opacity: 0;\n    transform: translateY(4px);\n  }\n}\n@keyframes wf-mark {\n  from {\n    opacity: 0;\n    transform: scale(0.6);\n  }\n}\n@keyframes wf-unfold {\n  from {\n    opacity: 0;\n    transform: translateY(-3px);\n  }\n}\n@keyframes wf-swap {\n  from {\n    opacity: 0;\n    transform: translateY(3px);\n  }\n}\n@keyframes wf-draw {\n  to {\n    stroke-dashoffset: 0;\n  }\n}\n@keyframes wf-caret {\n  50% {\n    opacity: 0;\n  }\n}\n@keyframes wf-rail-grow {\n  from {\n    transform: scaleX(0);\n  }\n}\n@keyframes wf-land {\n  from {\n    opacity: 0;\n    transform: scale(0.6);\n  }\n}\n@keyframes wf-slide {\n  from {\n    transform: translateX(var(--wf-slide, 0px));\n  }\n}\n@keyframes wf-beat {\n  0% {\n    transform: scale(1);\n    box-shadow:\n      0 0 0 3px color-mix(in oklab, var(--color-warning) 20%, transparent),\n      0 0 0 3px color-mix(in oklab, var(--color-warning) 35%, transparent);\n  }\n  12% {\n    transform: scale(1.12);\n  }\n  40% {\n    transform: scale(1);\n  }\n  70%,\n  100% {\n    box-shadow:\n      0 0 0 3px color-mix(in oklab, var(--color-warning) 20%, transparent),\n      0 0 0 8px color-mix(in oklab, var(--color-warning) 0%, transparent);\n  }\n}\n@media (prefers-reduced-motion: reduce) {\n  .wf-arrive,\n  .wf-mark,\n  .wf-unfold,\n  .wf-swap,\n  .wf-draw,\n  .wf-caret,\n  .wf-rail-grow,\n  .wf-land,\n  .wf-slide,\n  .wf-fill-frame-fresh {\n    animation: none;\n  }\n  .wf-draw {\n    stroke-dashoffset: 0;\n  }\n  .wf-pill,\n  .wf-pill-avatar,\n  .wf-pill-tile,\n  .wf-pill-name,\n  .wf-pill-go,\n  .wf-mark,\n  .wf-station,\n  .wf-lamp,\n  .wf-ink,\n  .wf-tile-frame,\n  .wf-line,\n  .wf-line-icon,\n  .wf-meter-seg,\n  .wf-digest-plot,\n  .wf-foldable,\n  .wf-folded,\n  .wf-ledge-lamp,\n  .wf-fill-frame,\n  .wf-fill-head,\n  .wf-sb {\n    transition: none;\n  }\n  /* 框的亮态选择器更具体，得单独关掉：reduced-motion 下框整根出现、整根消失，不画笔。 */\n  .wf-fill-frame[data-fill-on="true"] {\n    transition: none;\n  }\n  .wf-preview-doc {\n    animation: none;\n  }\n  /* 瓦片脸：动作归零、不跟随指针；表情本身仍按状态显示——它是信息不是装饰。 */\n  .wf-face [data-eye-expression="dots"] circle,\n  .wf-face-body,\n  .wf-face-lids,\n  .wf-face-closed,\n  .wf-face-eyes,\n  .wf-face-bounce {\n    animation: none;\n    transition: none;\n  }\n}\n\n/* 本地主题回退：官方规则引用的设计变量在控制台里映射到现有色板。 */\n.workflow-studio .wf-motion, .cwf-dialog .wf-motion {\n  --color-warning: #b07d17;\n  --color-foreground: #1c2a23;\n  --color-foreground-subtle: #4d6156;\n  --color-foreground-subtlest: #64776b;\n  --color-surface: #ffffff;\n  --color-destructive: #9a3b31;\n  --color-ring: #275a44;\n}\n' })
    ]
  });
}
function AutomationRightBody(props) {
  const tabInfo = typeof props?.useTabInfo === "function" ? props.useTabInfo() : void 0;
  const tabActive = tabInfo?.tab?.visible !== false;
  const shellRef = react.useRef(null);
  react.useEffect(() => {
    if (shellRef.current) shellRef.current.scrollTop = preservedState.scrollTop;
  }, []);
  return (0, react_jsx_runtime.jsx)("div", {
    ref: shellRef,
    className: "cmc-workflow-studio-right",
    style: styles.rightShell,
    onScroll: (e) => {
      preservedState.scrollTop = e?.currentTarget?.scrollTop ?? preservedState.scrollTop;
    },
    children: (0, react_jsx_runtime.jsx)(WorkflowStudioPanel, {
      active: tabActive
    })
  });
}
function AutomationRightTabTitle() {
  return (0, react_jsx_runtime.jsx)("span", { children: AUTOMATION_TAB_TITLE });
}
function WorkflowStudioTrigger() {
  return (0, react_jsx_runtime.jsx)("button", {
    type: "button",
    style: styles.trigger,
    title: "自动化，定时任务与工作流",
    "aria-label": "自动化",
    onClick: () => {
      preservedState.tab = "automations";
      preservedState.openTarget = null;
      openAutomationRightPanel({ tab: "automations" });
    },
    children: (0, react_jsx_runtime.jsx)("span", { children: "自动化" })
  });
}

// plugins-src/@cmc/workflow-studio/src/client.tsx
function apply(ctx) {
  try {
    ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
      name: "sidebar.footer.action",
      id: "cmc-workflow-studio",
      order: 50,
      inject: () => ({})
    }, WorkflowStudioTrigger));
  } catch (error) {
    console.error("[cmc-workflow-studio] 注册页脚入口失败：", error);
  }
  try {
    const registerTabType = () => ctx.sidebarRightTabs?.register(automationTabDefinition());
    if (typeof ctx.effect === "function") ctx.effect(registerTabType, "workflow-studio: right tab type");
    else registerTabType();
  } catch (error) {
    console.error("[cmc-workflow-studio] 右侧页签类型注册失败：", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
      name: "sidebar.right.pane.tab",
      key: AUTOMATION_TAB_ID
    }, AutomationRightBody));
  } catch (error) {
    console.error("[cmc-workflow-studio] 右侧面板正文注册失败：", error);
  }
  try {
    ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
      name: "sidebar.right.pane.tab.title",
      key: AUTOMATION_TAB_ID
    }, AutomationRightTabTitle));
  } catch (error) {
    console.error("[cmc-workflow-studio] 右侧面板标题注册失败：", error);
  }
  try {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onOpenRight = (event) => {
        const targetTab = event.detail?.tab;
        if (targetTab === "automations") {
          preservedState.tab = "automations";
          preservedState.openTarget = null;
        } else if (targetTab === "workflows") {
          preservedState.tab = "workflows";
        }
        openAutomationRightTab(ctx);
      };
      const onOpenPanel = (event) => {
        const raw = event.detail;
        if (!raw || raw.kind !== "workflows") return;
        rememberAutomationOpenDetail(raw);
        openAutomationRightPanel();
      };
      const relay = () => {
        window.addEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
        const offPanel = hostBus().onPanel(["workflows"], onOpenPanel);
        return () => {
          window.removeEventListener(AUTOMATION_OPEN_RIGHT_EVENT, onOpenRight);
          offPanel();
        };
      };
      if (typeof ctx.effect === "function") ctx.effect(relay, "workflow-studio: open relay");
      else relay();
    }
  } catch (error) {
    console.error("[cmc-workflow-studio] 右侧面板入口注册失败：", error);
  }
}
var inject = ["slots", "sidebarRight", "sidebarRightTabs"];
var __cmcWorkflowStudio = {
  studioApi,
  normalizeWorkflows,
  normalizeRuns,
  normalizeRunDetail,
  parseApprovalQuestions,
  canRetryNode,
  activeNodes,
  statusLabel,
  normalizeWorkflowOpenDetail,
  openHuddleForRun,
  errorText,
  WorkflowStudioPanel,
  ApprovalCard,
  DagComposer,
  dagNodeDetail,
  mapWithConcurrency,
  startBodyFor,
  newStartRequestId,
  RUNS_CONCURRENCY,
  normalizeDagCatalog,
  normalizeDagRuns,
  normalizeDagDetail,
  normalizeDagRun,
  validateDagDraft,
  buildDagStartBody,
  createDagDraft,
  createDagNode,
  dagPathsFromText,
  draftFromDagRun,
  DAG_ACTIVE_RUN,
  dagTypesForParent,
  DAG_COMMAND_TYPES,
  openHuddleForDagRun,
  openHuddleForDagBatch,
  dagBatchGroupId,
  newDagRequestId,
  automationApi,
  gatewayApi,
  AutomationComposer,
  AutomationList,
  WorkflowStudioTrigger,
  AutomationRightBody,
  AutomationRightTabTitle,
  automationTabDefinition,
  openAutomationRightTab,
  openAutomationRightPanel,
  AUTOMATION_PANEL_CSS,
  styles,
  statusDotColor,
  statusIndicator,
  WfRefreshIcon,
  rememberAutomationOpenDetail,
  consumePreservedOpenTarget,
  preservedAutomationTab,
  AUTOMATION_TAB_ID,
  AUTOMATION_TAB_KIND,
  AUTOMATION_TAB_TITLE,
  AUTOMATION_OPEN_RIGHT_EVENT,
  normalizeAutomations,
  normalizeAutomationSourceErrors,
  normalizeAutomationModels,
  normalizeAutomationTargets,
  normalizeAutomationSchedule,
  parseAutomationRrule,
  scheduleFromFields,
  scheduleFieldsOf,
  scheduleTextFor,
  automationDraftFromTask,
  validateAutomationDraft,
  buildAutomationSaveBody,
  filterAutomations,
  automationStatusLabel,
  newUuid,
  runNowBodyFor,
  tabForOpenDetail
};
/*! Bundled license information:

lucide-react/dist/esm/shared/src/utils.js:
lucide-react/dist/esm/defaultAttributes.js:
lucide-react/dist/esm/Icon.js:
lucide-react/dist/esm/createLucideIcon.js:
lucide-react/dist/esm/icons/arrow-up-right.js:
lucide-react/dist/esm/icons/chevron-down.js:
lucide-react/dist/esm/icons/chevron-right.js:
lucide-react/dist/esm/icons/circle-check.js:
lucide-react/dist/esm/icons/circle-question-mark.js:
lucide-react/dist/esm/icons/circle-x.js:
lucide-react/dist/esm/icons/loader-circle.js:
lucide-react/dist/esm/icons/message-circle-question-mark.js:
lucide-react/dist/esm/icons/pen.js:
lucide-react/dist/esm/icons/repeat-2.js:
lucide-react/dist/esm/icons/terminal.js:
lucide-react/dist/esm/lucide-react.js:
  (**
   * @license lucide-react v0.545.0 - ISC
   *
   * This source code is licensed under the ISC license.
   * See the LICENSE file in the root directory of this source tree.
   *)
*/

		return module.exports;
	}
});
