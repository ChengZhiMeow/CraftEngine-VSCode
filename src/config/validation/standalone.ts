import { posix as posixPath } from "node:path";

import { configFileFieldsForContext } from "../schema/configFile.js";
import type { ParsedYamlFile } from "../model.js";
import { NON_NETWORK_ITEM_PROCESSORS } from "../item/parser.js";
import {
  compactConfigPath,
  normalizeConfigPath,
} from "../../util/configPath.js";
import {
  COMMANDS_CONFIG_VERSION,
  LEGACY_CONFIG_VERSION,
  LEGACY_LANG_VERSION,
  LEGACY_TRANSLATION_VERSION_KEY,
  SUPPORTED_CONFIG_VERSIONS,
  SUPPORTED_LANG_VERSIONS,
  TRANSLATION_LANG_VERSION,
  TRANSLATION_VERSION_KEY,
  TRANSLATION_VERSION_KEY_RENAMED_IN,
  standaloneFileInfo,
  standaloneSchemaForContext,
  type StandaloneValueKind,
} from "../files/standalone.js";
import type { SchemaContext, SchemaField } from "../schema/types.js";
import { CURRENT_CONFIG_VERSION } from "../registry/legacyKeys.js";
import type { CoreIssue, TextRange } from "../../diagnostics/model.js";
import { appendPath as at } from "../../util/paths.js";
import { isRecord, isUnknownArray } from "../../util/records.js";
import {
  finiteSchemaNumber,
  isSchemaBoolean,
  validateSchema,
  type SchemaConstraintProblem,
  type SchemaConstraintResult,
  type SchemaValueValidationContext,
} from "./schema.js";
import {
  customIssue,
  dynamicKey,
  dynamicValidationField,
  exactFieldForName,
  exactFields,
  isScalar,
  issueCodes,
  obviouslyInvalidRegex,
  oneProblem,
  originalSemantic,
  problem,
  valueAt,
  type RootTree,
} from "./shared.js";

import { Messages } from "../../messages.js";
import { craftEngineBoolean } from "../parsing/packMetadata.js";
import { evaluateExpression } from "../expression/evaluator.js";
interface StandaloneTree extends RootTree {
  readonly text: string;
}

function standaloneRoot(parsed: ParsedYamlFile): StandaloneTree {
  const value: Record<string, unknown> = {};
  const keys = new Map<string, TextRange>();
  const values = new Map<string, TextRange>();
  for (const section of parsed.sections) {
    value[section.key] = section.value;
    keys.set(section.key, section.keyRange);
    values.set(section.key, section.valueRange);
    for (const [path, range] of section.ranges.keys)
      keys.set(at(section.key, path), range);
    for (const [path, range] of section.ranges.values)
      values.set(at(section.key, path), range);
  }
  const fullRange = { start: 0, end: Math.max(parsed.text.length, 1) };
  return {
    value,
    text: parsed.text,
    source: {
      uri: parsed.uri,
      idRange: parsed.sections[0]?.keyRange ?? fullRange,
      entryRange: fullRange,
      fieldKeyRanges: keys,
      fieldValueRanges: values,
    },
  };
}

function configDynamicFields(
  root: unknown,
  context: SchemaContext,
): readonly SchemaField[] {
  if (insideGlobalNetworkData(context.path)) return [];
  const base = configFileFieldsForContext(context);
  const placeholders = base.filter((field) => /^<[^>]+>$/u.test(field.label));
  if (placeholders.length === 0) return exactFields(base);
  const fixed = base.filter((field) => !/^<[^>]+>$/u.test(field.label));
  const node = valueAt(root, context.path, 0);
  if (!isRecord(node)) return exactFields(fixed);
  const placeholder = placeholders[0];
  if (!placeholder) return exactFields(fixed);
  return [
    ...exactFields(fixed),
    ...Object.keys(node)
      .filter((key) => !exactFieldForName(key, fixed))
      .map((key) => dynamicValidationField(placeholder, key)),
  ];
}

function configTypeValue(field: SchemaField, value: string): string {
  if ((field.values ?? []).includes(value)) return value;
  if (!value.startsWith("!"))
    return value.startsWith("craftengine:")
      ? value.slice("craftengine:".length)
      : value;
  const body = value.slice(1);
  return `!${body.startsWith("craftengine:") ? body.slice("craftengine:".length) : body}`;
}

function inferredConfigShape(
  field: SchemaField,
  fieldPath: string,
): "mapping" | "list" | undefined {
  if (fieldPath.endsWith(".timeout")) return undefined;
  if (/^[^\n]+:\n\s+-/u.test(field.snippet)) return "list";
  if (/^[^\n]+:\n\s+/u.test(field.snippet)) return "mapping";
  return undefined;
}

function sparrowConfigBoolean(value: unknown): boolean {
  try {
    craftEngineBoolean(value);
    return true;
  } catch {
    return false;
  }
}

function sparrowConfigNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const normalized = value.trim().replaceAll("_", "");
  if (normalized === "NaN") return Number.NaN;
  const parsed = Number(normalized);
  if (!Number.isNaN(parsed)) return parsed;
  try {
    const evaluated = evaluateExpression(value);
    return typeof evaluated === "number" ? evaluated : undefined;
  } catch {
    return undefined;
  }
}

interface ConfigNumberRange {
  readonly min?: number;
  readonly max?: number;
  // getInt 读取时会把小数截断成整数
  readonly integer?: boolean;
  // BedrockEntityDye: -1 或 >= 1
  readonly dyeLayers?: boolean;
  readonly code?: string;
  readonly message?: string;
}

// 键为 compactConfigPath 的结果 (`-` 归一成 `_`, 去掉列表下标)。
// 来源: CE 26.11 Config.java 的 getInt(path, fb, min, max) / getClampedInt / getClampedDouble,
// 以及 BedrockEntityDye.java:15-18、BedrockSidebarConfig.java:66-67 的下限
const CONFIG_NUMBER_RANGES = new Map<string, ConfigNumberRange>([
  [
    "chunk_system.compression_method",
    {
      min: 1,
      max: 5,
      integer: true,
      code: "invalid-config-compression-method",
      message: Messages.src.config.validation.standalone.text0009,
    },
  ],
  ["block.serverside_blocks", { min: 0, max: 1_000_000, integer: true }],
  ["resource_pack.delivery.proxy.port", { min: 0, max: 65_535, integer: true }],
  ["resource_pack.optimization.cache_size", { min: 0, integer: true }],
  [
    "resource_pack.protection.obfuscation.atlas.images_per_canvas",
    { min: 0, integer: true },
  ],
  ["block.predict_breaking.interval", { min: 1, integer: true }],
  ["block.predict_breaking.extended_interaction_range", { min: 0 }],
  [
    "network.mod_channel.creative_tab_max_items_per_packet",
    { min: 1, integer: true },
  ],
  [
    "network.mod_channel.visual_block_states_max_per_packet",
    { min: 1, integer: true },
  ],
  ["bedrock.item.icon_size", { min: 1, integer: true }],
  ["bedrock.scoreboard.profiles.elements.width", { min: 1, integer: true }],
  ["bedrock.scoreboard.profiles.elements.height", { min: 1, integer: true }],
  ["bedrock.custom_entity.dye_max_layers", { dyeLayers: true }],
  ["bedrock.custom_entity.overrides.dye_max_layers", { dyeLayers: true }],
  ["bedrock.display_entity.dye_max_layers", { dyeLayers: true }],
  ["bedrock.display_entity.overrides.dye_max_layers", { dyeLayers: true }],
]);

function configNumberRangeProblem(
  context: SchemaValueValidationContext,
  value: number,
): SchemaConstraintProblem | undefined {
  const range = CONFIG_NUMBER_RANGES.get(
    compactConfigPath(context.path).join("."),
  );
  if (range === undefined || Number.isNaN(value)) return undefined;
  const number = range.integer || range.dyeLayers ? Math.trunc(value) : value;
  if (range.dyeLayers) {
    return number === -1 || number >= 1
      ? undefined
      : problem(
          "invalid-config-range",
          `${context.fieldPath} 必须是 -1 (禁用动态染色) 或不小于 1 的整数`,
        );
  }
  if (
    (range.min === undefined || number >= range.min) &&
    (range.max === undefined || number <= range.max)
  )
    return undefined;
  if (range.message !== undefined)
    return problem(range.code ?? "invalid-config-range", range.message);
  const bound =
    range.max === undefined
      ? `不能小于 ${range.min}`
      : range.min === undefined
        ? `不能大于 ${range.max}`
        : `必须在 ${range.min} 到 ${range.max} 之间`;
  return problem(
    range.code ?? "invalid-config-range",
    `${context.fieldPath} ${bound}`,
  );
}

function scalarText(value: unknown): string | undefined {
  return isScalar(value) ? String(value) : undefined;
}

type EntryCheck = (
  text: string,
  entryPath: string,
) => SchemaConstraintProblem | undefined;

// CollectingConfigReader.getList: 必须是 YAML 列表, 元素逐个解析
function strictScalarListProblems(
  context: SchemaValueValidationContext,
  check?: EntryCheck,
): SchemaConstraintResult {
  if (!isUnknownArray(context.value))
    return oneProblem(
      problem(
        "invalid-config-list",
        Messages.src.config.validation.standalone.text0013(context.fieldPath),
      ),
      true,
    );
  const problems: SchemaConstraintProblem[] = [];
  context.value.forEach((entry, index) => {
    const entryPath = at(context.fieldPath, index);
    const text = scalarText(entry);
    if (text === undefined) {
      problems.push({
        ...problem(
          "invalid-config-scalar",
          Messages.src.config.validation.standalone.text0017(entryPath),
        ),
        fieldPath: entryPath,
      });
      return;
    }
    const found = check?.(text, entryPath);
    if (found) problems.push({ ...found, fieldPath: entryPath });
  });
  return { replaceBuiltIn: true, problems };
}

// ConfigSection.getStringList / ConfigValue.getAsValueList: 单个标量也按一个元素处理
function scalarOrListProblems(
  context: SchemaValueValidationContext,
  options: {
    readonly nonEmpty?: boolean;
    readonly check?: EntryCheck;
    readonly entry?: (
      value: unknown,
      entryPath: string,
    ) => SchemaConstraintProblem | undefined;
  } = {},
): SchemaConstraintResult {
  if (!isUnknownArray(context.value) && !isScalar(context.value))
    return oneProblem(
      problem(
        "invalid-config-list",
        `${context.fieldPath} 必须是单个值或值列表`,
      ),
      true,
    );
  const entries = isUnknownArray(context.value)
    ? context.value.map((entry, index) => ({
        entry,
        entryPath: at(context.fieldPath, index),
      }))
    : [{ entry: context.value, entryPath: context.fieldPath }];
  if (options.nonEmpty && entries.length === 0)
    return oneProblem(
      problem("invalid-config-list", `${context.fieldPath} 不能是空列表`),
      true,
    );
  const problems: SchemaConstraintProblem[] = [];
  for (const { entry, entryPath } of entries) {
    if (options.entry) {
      const custom = options.entry(entry, entryPath);
      if (custom) problems.push({ ...custom, fieldPath: entryPath });
      continue;
    }
    const text = scalarText(entry);
    if (text === undefined) {
      problems.push({
        ...problem(
          "invalid-config-scalar",
          Messages.src.config.validation.standalone.text0017(entryPath),
        ),
        fieldPath: entryPath,
      });
      continue;
    }
    const found = options.check?.(text, entryPath);
    if (found) problems.push({ ...found, fieldPath: entryPath });
  }
  return { replaceBuiltIn: true, problems };
}

function regexProblem(
  text: string,
  entryPath: string,
): SchemaConstraintProblem | undefined {
  return obviouslyInvalidRegex(text)
    ? problem(
        "invalid-config-regex",
        Messages.src.config.validation.standalone.text0011(entryPath),
      )
    : undefined;
}

// Color.fromHex: 可选 #, 3/4/6/8 位十六进制
function hexColorProblem(
  text: string,
  entryPath: string,
): SchemaConstraintProblem | undefined {
  return /^#?(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(text)
    ? undefined
    : problem(
        "invalid-config-color",
        `${entryPath} 必须是 3、4、6 或 8 位十六进制颜色, 例如 "#FF8080"`,
      );
}

const GLYPH_HEX = /^(?:U\+|0x)[0-9a-f]{1,6}$/iu;
const GLYPH_ESCAPES = /^(?:\\u[0-9a-f]{4}){1,2}$/iu;

function glyphScalar(code: number): boolean {
  return (
    Number.isInteger(code) &&
    code >= 0 &&
    code <= 0x10ffff &&
    !(code >= 0xd800 && code <= 0xdfff)
  );
}

// GuiGlyphSelector.codepoint
function glyphCodepoint(text: string): number | undefined {
  const first = text.codePointAt(0);
  if (first !== undefined && String.fromCodePoint(first).length === text.length)
    return first;
  if (GLYPH_HEX.test(text)) return Number.parseInt(text.slice(2), 16);
  if (GLYPH_ESCAPES.test(text)) {
    const decoded = text
      .split("\\u")
      .filter((part) => part.length > 0)
      .map((part) => String.fromCharCode(Number.parseInt(part, 16)))
      .join("");
    const code = decoded.codePointAt(0);
    return code !== undefined &&
      String.fromCodePoint(code).length === decoded.length
      ? code
      : undefined;
  }
  return /^[+-]?\d+$/u.test(text) ? Number.parseInt(text, 10) : undefined;
}

// GuiGlyphSelector.parse: 整数码点、单个字符、U+XXXX、0xXXXX、\uXXXX 或闭区间 "A..B"
function glyphSelectorProblem(
  value: unknown,
  entryPath: string,
): SchemaConstraintProblem | undefined {
  const invalid = problem(
    "invalid-config-glyph",
    `${entryPath} 必须是整数码点、单个字符、U+XXXX、0xXXXX、\\uXXXX 或闭区间 "A..B"`,
  );
  if (typeof value === "number")
    return glyphScalar(value) ? undefined : invalid;
  if (!isScalar(value)) return invalid;
  const text = String(value);
  const separator = text.indexOf("..");
  if (separator < 0) {
    const code = glyphCodepoint(text);
    return code !== undefined && glyphScalar(code) ? undefined : invalid;
  }
  const first = glyphCodepoint(text.slice(0, separator).trim());
  const last = glyphCodepoint(text.slice(separator + 2).trim());
  if (
    first === undefined ||
    last === undefined ||
    !glyphScalar(first) ||
    !glyphScalar(last)
  )
    return invalid;
  return first > last
    ? problem("invalid-config-glyph", `${entryPath} 的区间起点大于终点`)
    : undefined;
}

function localItemProcessorName(key: string): string | undefined {
  const name = key.replace(/#.*$/u, "").toLowerCase();
  const separator = name.indexOf(":");
  if (separator >= 0 && name.slice(0, separator) !== "craftengine")
    return undefined;
  return name.slice(separator + 1).replaceAll("-", "_");
}

// ItemProcessors.collectNetworkProcessors: 非 NetworkItemProcessor 的处理器直接报
// resource.item.processor.not_network, conditional 递归检查它的 data
function nonNetworkProcessorProblems(
  data: Readonly<Record<string, unknown>>,
  dataPath: string,
  problems: SchemaConstraintProblem[],
): void {
  for (const [key, value] of Object.entries(data)) {
    const local = localItemProcessorName(key);
    if (local === undefined) continue;
    const entryPath = at(dataPath, key);
    if (NON_NETWORK_ITEM_PROCESSORS.has(local)) {
      problems.push({
        ...problem(
          "item-processor-not-network",
          `物品处理器 ${key} 不是网络处理器, 不能用于 item.global-network-processors`,
          "key",
        ),
        fieldPath: entryPath,
      });
      continue;
    }
    if (
      (local === "conditional" || local === "condition") &&
      isRecord(value) &&
      isRecord(value.data)
    )
      nonNetworkProcessorProblems(value.data, at(entryPath, "data"), problems);
  }
}

// 两个路径都相对插件数据目录解析, 只比较规范化后的写法
function normalizedWorkflowPath(text: string): string {
  return posixPath
    .normalize(text.trim().replaceAll("\\", "/"))
    .replace(/^(?:\.\/)+/u, "");
}

// 元素是映射的列表 (CollectingConfigReader.getList + getAsSection)
function mappingListProblems(
  context: SchemaValueValidationContext,
  compact: string,
): SchemaConstraintResult {
  if (!isUnknownArray(context.value))
    return oneProblem(
      problem(
        "invalid-config-list",
        Messages.src.config.validation.standalone.text0013(context.fieldPath),
      ),
      true,
    );
  const problems: SchemaConstraintProblem[] = [];
  const elementIds = new Set<string>();
  context.value.forEach((entry, index) => {
    const entryPath = at(context.fieldPath, index);
    if (!isRecord(entry)) {
      problems.push({
        ...problem(
          "invalid-config-mapping",
          Messages.src.config.validation.standalone.text0012(entryPath),
        ),
        fieldPath: entryPath,
      });
      return;
    }
    if (compact === "bedrock.scoreboard.profiles") {
      // BedrockSidebarConfig.java:40-44: objective-id 与 title-contains 至少一个非空
      const matched = ["objective_id", "title_contains"].some((name) =>
        Object.entries(entry).some(
          ([key, value]) =>
            key.replaceAll("-", "_") === name &&
            (scalarText(value) ?? "") !== "",
        ),
      );
      if (!matched)
        problems.push({
          ...problem(
            "missing-config-field",
            `${entryPath} 至少需要非空的 objective-id 或 title-contains 之一`,
          ),
          fieldPath: entryPath,
        });
    }
    if (compact === "bedrock.scoreboard.profiles.elements") {
      // BedrockSidebarConfig.java:48-51: 同一配置内元素 ID 不能重复
      const id = scalarText(entry.id);
      if (id !== undefined && id !== "") {
        if (elementIds.has(id))
          problems.push({
            ...problem(
              "duplicate-config-id",
              `侧边栏元素 ID ${id} 在同一配置中重复`,
            ),
            fieldPath: at(entryPath, "id"),
          });
        elementIds.add(id);
      }
    }
  });
  return { replaceBuiltIn: true, problems };
}

function stepType(context: SchemaValueValidationContext): string | undefined {
  const rawType = context.siblingValues.get("type");
  return rawType?.startsWith("craftengine:")
    ? rawType.slice("craftengine:".length)
    : rawType;
}

// config.yml 中按路径识别的列表/映射/路径约束 (主要是 CE 26.11 新增的键)
function configSpecialConstraint(
  context: SchemaValueValidationContext,
): SchemaConstraintResult | undefined {
  const path = normalizeConfigPath(context.path);

  // resource-pack.packs.<id>.dependencies / conflicts: getStringList, 单个字符串也接受
  if (
    path.length === 4 &&
    path[0] === "resource_pack" &&
    path[1] === "packs" &&
    (path[3] === "dependencies" || path[3] === "conflicts")
  ) {
    return context.value === null
      ? { replaceBuiltIn: true }
      : scalarOrListProblems(context);
  }

  // resource-pack.workflows.<name>.steps[i].input / output (PackWorkflowValidation.java:59-68)
  if (
    path.length === 6 &&
    path[0] === "resource_pack" &&
    path[1] === "workflows" &&
    path[3] === "steps" &&
    (path[5] === "input" || path[5] === "output") &&
    stepType(context) === "generate_bedrock_pack"
  ) {
    const text = scalarText(context.value);
    if (text === undefined || text.trim() === "")
      return oneProblem(
        problem(
          "invalid-config-string",
          `generate_bedrock_pack 步骤的 ${path[5]} 必须是非空路径`,
        ),
        true,
      );
    if (path[5] === "input") return { replaceBuiltIn: true };
    const problems: SchemaConstraintProblem[] = [];
    if (!text.trim().endsWith(".cedata"))
      problems.push(
        problem(
          "invalid-config-path",
          "generate_bedrock_pack 步骤的 output 必须是以 .cedata 结尾的文件路径",
        ),
      );
    const input = context.siblingValues.get("input");
    if (
      input !== undefined &&
      normalizedWorkflowPath(input) === normalizedWorkflowPath(text)
    )
      problems.push(
        problem(
          "invalid-config-path",
          "generate_bedrock_pack 步骤的 output 不能与 input 指向同一个文件",
        ),
      );
    return { replaceBuiltIn: true, problems };
  }

  // bedrock.font.gui-only-glyphs.<font>: 单个选择器或选择器列表
  if (
    path.length === 4 &&
    path[0] === "bedrock" &&
    path[1] === "font" &&
    path[2] === "gui_only_glyphs"
  )
    return scalarOrListProblems(context, { entry: glyphSelectorProblem });

  const compact = compactConfigPath(context.path).join(".");
  switch (compact) {
    case "resource_pack.exclude_files":
    case "bedrock.font.exclude":
      return strictScalarListProblems(context, regexProblem);
    case "bedrock.display_entity.vanilla_items":
    case "bedrock.display_entity.vanilla_blocks":
      return strictScalarListProblems(context);
    case "bedrock.custom_entity.prebaked_colors":
    case "bedrock.custom_entity.overrides.prebaked_colors":
      return scalarOrListProblems(context, { check: hexColorProblem });
    case "bedrock.custom_entity.overrides.model":
      return scalarOrListProblems(context, { nonEmpty: true });
    case "bedrock.custom_entity.overrides":
      // getSectionList 也接受单个映射
      return isRecord(context.value)
        ? { replaceBuiltIn: true }
        : mappingListProblems(context, compact);
    case "item.global_network_processors":
    case "bedrock.item.external":
    case "bedrock.display_entity.overrides":
    case "bedrock.scoreboard.profiles":
    case "bedrock.scoreboard.profiles.elements":
      return mappingListProblems(context, compact);
    case "item.global_network_processors.data": {
      if (!isRecord(context.value))
        return oneProblem(
          problem(
            "invalid-config-mapping",
            Messages.src.config.validation.standalone.text0012(
              context.fieldPath,
            ),
          ),
          true,
        );
      const problems: SchemaConstraintProblem[] = [];
      nonNetworkProcessorProblems(context.value, context.fieldPath, problems);
      return { replaceBuiltIn: true, problems };
    }
    case "bedrock.scoreboard.profiles.elements.id": {
      const text = scalarText(context.value);
      return text !== undefined && /^[A-Za-z0-9_-]+$/u.test(text)
        ? { replaceBuiltIn: true }
        : oneProblem(
            problem(
              "invalid-config-id",
              `${context.fieldPath} 只能使用 ASCII 字母、数字、下划线和连字符且不能为空`,
            ),
            true,
          );
    }
  }
  return undefined;
}

// item.global-network-processors[].data 的内容交给上面的网络处理器检查, 不按 config.yml 字段逐层校验
function insideGlobalNetworkData(path: readonly string[]): boolean {
  const normalized = normalizeConfigPath(path);
  return (
    normalized.length >= 4 &&
    normalized[0] === "item" &&
    normalized[1] === "global_network_processors" &&
    /^\d+$/u.test(normalized[2] ?? "") &&
    normalized[3] === "data"
  );
}

function stringListOf(value: unknown): readonly string[] {
  if (isUnknownArray(value))
    return value.flatMap((entry) => {
      const text = scalarText(entry);
      return text === undefined ? [] : [text];
    });
  const text = scalarText(value);
  return text === undefined ? [] : [text];
}

// PackSelection.java: dependencies/conflicts 的引用必须存在, 依赖不能成环,
// 依赖闭包里不能同时出现互斥的资源包; 任一处出错整组选择规则都不会加载
function packSelectionIssues(tree: StandaloneTree): readonly CoreIssue[] {
  const root = tree.value;
  if (!isRecord(root)) return [];
  const resourcePack = root["resource-pack"];
  if (!isRecord(resourcePack)) return [];
  const packs = resourcePack.packs;
  if (!isRecord(packs)) return [];
  const ids = Object.keys(packs);
  const known = new Set(ids);
  const dependencies = new Map<string, readonly string[]>();
  const conflicts = new Map<string, Set<string>>(
    ids.map((id) => [id, new Set<string>()]),
  );
  const issues: CoreIssue[] = [];
  const base = "resource-pack.packs";
  for (const id of ids) {
    const section = packs[id];
    if (!isRecord(section)) continue;
    for (const key of ["dependencies", "conflicts"] as const) {
      const references = stringListOf(section[key]);
      for (const reference of references) {
        if (known.has(reference)) continue;
        issues.push(
          customIssue(
            tree.source,
            "unknown-pack-reference",
            `资源包 ${id} 的 ${key} 引用了不存在的资源包 ${reference}`,
            "error",
            at(at(base, id), key),
          ),
        );
      }
      const resolved = references.filter((reference) => known.has(reference));
      if (key === "dependencies") dependencies.set(id, resolved);
      else
        for (const reference of resolved) {
          conflicts.get(id)?.add(reference);
          conflicts.get(reference)?.add(id);
        }
    }
  }

  const closures = new Map<string, ReadonlySet<string>>();
  const reportedCycles = new Set<string>();
  const closureOf = (id: string, visiting: readonly string[]): Set<string> => {
    const cached = closures.get(id);
    if (cached) return new Set(cached);
    const result = new Set<string>();
    for (const dependency of dependencies.get(id) ?? []) {
      const loop =
        dependency === id ? visiting.length : visiting.indexOf(dependency);
      if (loop >= 0) {
        const members = [...visiting.slice(loop), id];
        const signature = [...new Set(members)].sort().join("\u0000");
        if (!reportedCycles.has(signature)) {
          reportedCycles.add(signature);
          issues.push(
            customIssue(
              tree.source,
              "circular-pack-dependencies",
              `资源包依赖成环: ${[...members, dependency].join(" -> ")}`,
              "error",
              at(at(base, id), "dependencies"),
            ),
          );
        }
        continue;
      }
      result.add(dependency);
      for (const nested of closureOf(dependency, [...visiting, id]))
        result.add(nested);
    }
    closures.set(id, result);
    return new Set(result);
  };

  for (const id of ids) {
    const closure = closureOf(id, []);
    closure.add(id);
    const clash = [...closure].find((member) =>
      [...(conflicts.get(member) ?? [])].some((other) => closure.has(other)),
    );
    if (clash === undefined) continue;
    const other = [...(conflicts.get(clash) ?? [])].find((candidate) =>
      closure.has(candidate),
    );
    issues.push(
      customIssue(
        tree.source,
        "conflicting-pack-dependencies",
        `资源包 ${id} 的依赖闭包同时包含互斥的资源包 ${clash} 与 ${other ?? ""}`,
        "error",
        at(base, id),
        true,
      ),
    );
  }
  return issues;
}

// Config.parseInvalidObjectMapping: remove 与 convert 中重复的 ID 报 config.duplicate_key
function invalidObjectDuplicateIssues(
  tree: StandaloneTree,
): readonly CoreIssue[] {
  const root = tree.value;
  if (!isRecord(root)) return [];
  const chunkSystem = root["chunk-system"];
  if (!isRecord(chunkSystem)) return [];
  const issues: CoreIssue[] = [];
  for (const kind of ["process-invalid-blocks", "process-invalid-furniture"]) {
    const section = chunkSystem[kind];
    if (!isRecord(section)) continue;
    const base = at("chunk-system", kind);
    const seen = new Set<string>();
    if (isUnknownArray(section.remove))
      section.remove.forEach((entry, index) => {
        const text = scalarText(entry);
        if (text === undefined) return;
        if (seen.has(text))
          issues.push(
            customIssue(
              tree.source,
              "duplicate-config-key",
              `${base} 中的 ${text} 重复出现, 只有第一次生效`,
              "warning",
              at(at(base, "remove"), index),
            ),
          );
        seen.add(text);
      });
    if (isRecord(section.convert))
      for (const key of Object.keys(section.convert)) {
        if (!seen.has(key)) continue;
        issues.push(
          customIssue(
            tree.source,
            "duplicate-config-key",
            `${base} 中的 ${key} 同时出现在 remove 与 convert 中, 只有 remove 生效`,
            "warning",
            at(at(base, "convert"), key),
            true,
          ),
        );
      }
  }
  return issues;
}

// CE 的版本校验是字符串等值: Config.java:307,329 拿 craft-engine.properties 里的
// "114"/"83" 和提取值比较, 提取值由 ConfigVersionExtractor.java:18-24 取标量、
// sparrow-yaml 的 FieldVersionExtractor.java:34-56 对数字做 String.valueOf 得到。
// sparrow-yaml 用的 SnakeYAML 只把规范的十进制整数写法当数字:
// `114` 解析成 Integer 得到 "114", `"114"` 是字符串原样取出,
// 而 `114.0`/`1.14e2` 是 Double 得到 "114.0", `+114`/`0114`/`0x72`/`114_0` 连数字都不是,
// 会按原样字符串取出, 所以这些写法都不等于 "114"。
function versionScalarText(
  tree: StandaloneTree,
  fieldPath: string,
  value: unknown,
): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "number") return undefined;
  // 数字只能靠原始标量文本区分 `114` 与 `114.0`/`+114`/`0114`
  const range = tree.source.fieldValueRanges.get(fieldPath);
  const raw =
    range === undefined ? undefined : tree.text.slice(range.start, range.end);
  if (raw !== undefined) return /^(?:0|[1-9]\d*)$/u.test(raw) ? raw : undefined;
  return Number.isInteger(value) ? String(value) : undefined;
}

  // CraftEngine 会把版本不等于当前的文件整体升级(Config.java:329-331),
  // 所以旧版本号的文件依然可用; 只有区间外的写法才算写错
function versionSupported(
  tree: StandaloneTree,
  fieldPath: string,
  value: unknown,
  supported: ReadonlySet<string>,
): boolean {
  const text = versionScalarText(tree, fieldPath, value);
  return text !== undefined && supported.has(text);
}

  // 老版本 config.yml/commands.yml 用的是 config-version 这个键名
function isVersionField(fieldPath: string): boolean {
  return fieldPath === "___version___" || fieldPath === "config-version";
}

  // 文件自己声明的版本, 用于放宽旧键校验; 读不到 (缺失或写法不是规范十进制) 时返回 undefined
function declaredVersion(
  tree: StandaloneTree,
  keys: readonly string[],
): number | undefined {
  const root = tree.value;
  if (!isRecord(root)) return undefined;
  for (const key of keys) {
    const text = versionScalarText(tree, key, root[key]);
    if (text === undefined) continue;
    return /^(?:0|[1-9]\d*)$/u.test(text) ? Number(text) : undefined;
  }
  return undefined;
}

function declaredConfigVersion(tree: StandaloneTree): number | undefined {
  return declaredVersion(tree, ["___version___", "config-version"]);
}

// 翻译文件优先看 ___version___ (CE 26.11 实际读取的键), 没有时退回旧的 lang-version
function declaredLangVersion(tree: StandaloneTree): number | undefined {
  return declaredVersion(tree, [
    TRANSLATION_VERSION_KEY,
    LEGACY_TRANSLATION_VERSION_KEY,
  ]);
}

function configConstraint(
  context: Parameters<
    NonNullable<Parameters<typeof validateSchema>[0]["constraints"]>
  >[0],
  tree: StandaloneTree,
): SchemaConstraintResult | undefined {
  if (context.field.valueProvider === "boolean") {
    return sparrowConfigBoolean(context.value)
      ? { replaceBuiltIn: true }
      : oneProblem(
          problem(
            "invalid-config-boolean",
            Messages.src.config.validation.shared.text0003(
              "config.yml",
              context.fieldPath,
            ),
          ),
          true,
        );
  }
  if (context.field.valueProvider === "number") {
    const number = sparrowConfigNumber(context.value);
    if (number === undefined)
      return oneProblem(
        problem(
          "invalid-config-number",
          `${context.fieldPath} 必须是数字或普通数字字符串`,
        ),
        true,
      );
    const rangeProblem = configNumberRangeProblem(context, number);
    return rangeProblem === undefined
      ? { replaceBuiltIn: true }
      : oneProblem(rangeProblem, true);
  }
  const special = configSpecialConstraint(context);
  if (special !== undefined) return special;
  const semantic = originalSemantic(context.field);
  const configuredKey = dynamicKey(context.field);
  switch (semantic) {
    case "<id_or_range>": {
      const range =
        configuredKey === undefined
          ? undefined
          : /^(\d+)(?:~(\d+))?$/u.exec(configuredKey);
      if (configuredKey !== undefined && range === null)
        return oneProblem(
          problem(
            "invalid-config-dynamic-key",
            Messages.src.config.validation.standalone.text0001(
              context.fieldPath,
            ),
            "key",
          ),
        );
      // Config.java 的 overrides 循环: 区间起点大于终点报 config.invalid_range
      if (
        range?.[2] !== undefined &&
        Number(range[1]) > Number(range[2])
      )
        return oneProblem(
          problem(
            "invalid-config-dynamic-key",
            `${context.fieldPath} 的区间起点不能大于终点`,
            "key",
          ),
        );
      break;
    }
    case "<result>":
      if (
        configuredKey !== undefined &&
        finiteSchemaNumber(configuredKey) === undefined
      )
        return oneProblem(
          problem(
            "invalid-config-dynamic-key",
            Messages.src.config.validation.standalone.text0002(
              context.fieldPath,
            ),
            "key",
          ),
        );
      break;
    case "<from>":
      if (
        configuredKey !== undefined &&
        (typeof context.value !== "string" || context.value.trim() === "")
      )
        return oneProblem(
          problem(
            "invalid-config-dynamic-value",
            Messages.src.config.validation.standalone.text0003(
              context.fieldPath,
            ),
          ),
        );
      break;
  }

  if (semantic === "type" && context.field.values) {
    if (!isScalar(context.value)) {
      return oneProblem(
        problem(
          "invalid-config-enum",
          Messages.src.config.validation.standalone.text0004(context.fieldPath),
        ),
        true,
      );
    }
    if (
      !context.field.values.includes(
        configTypeValue(context.field, String(context.value)),
      )
    ) {
      return oneProblem(
        problem(
          "invalid-config-enum",
          Messages.src.config.validation.standalone.text0005(
            context.fieldPath,
            context.field.values.join("、"),
          ),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }

  if (isVersionField(context.fieldPath)) {
    if (
      !versionSupported(
        tree,
        context.fieldPath,
        context.value,
        SUPPORTED_CONFIG_VERSIONS,
      )
    ) {
      return oneProblem(
        problem(
          "invalid-config-version",
          Messages.src.config.validation.standalone.text0033(
            LEGACY_CONFIG_VERSION,
            COMMANDS_CONFIG_VERSION,
          ),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }
  if (
    context.fieldPath.endsWith(".port") &&
    context.field.values?.includes("auto")
  ) {
    const port = finiteSchemaNumber(context.value);
    if (
      context.value !== "auto" &&
      (port === undefined ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65_535)
    ) {
      return oneProblem(
        problem(
          "invalid-config-port",
          Messages.src.config.validation.standalone.text0007(context.fieldPath),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }
  if (context.fieldPath === "chunk-system.injection.target") {
    if (typeof context.value !== "string") {
      return oneProblem(
        problem(
          "invalid-config-string",
          Messages.src.config.validation.standalone.text0008(context.fieldPath),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }
  if (
    (context.fieldPath === "resource-pack.supported-version.min" ||
      context.fieldPath === "resource-pack.supported-version.max" ||
      context.fieldPath.endsWith(".region")) &&
    context.field.values
  ) {
    if (typeof context.value !== "string" || context.value.trim() === "") {
      return oneProblem(
        problem(
          "invalid-config-string",
          Messages.src.config.validation.standalone.text0010(context.fieldPath),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }

  if (
    context.fieldPath.startsWith("resource-pack.workflows.") &&
    context.fieldPath.endsWith(".trigger")
  ) {
    // resource-pack.workflows.<name>.trigger 接受单个字符串或字符串列表
    if (
      !isScalar(context.value) &&
      !(
        isUnknownArray(context.value) &&
        context.value.every((entry) => isScalar(entry))
      )
    ) {
      return oneProblem(
        problem(
          "invalid-config-list",
          `config.yml 的 ${context.fieldPath} 必须是字符串或字符串列表`,
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }

  if (
    (semantic === "terms" || semantic === "term") &&
    isRecord(context.value)
  ) {
    return { replaceBuiltIn: true };
  }
  if (
    semantic === "pattern" &&
    typeof context.value === "string" &&
    obviouslyInvalidRegex(context.value)
  ) {
    return oneProblem(
      problem(
        "invalid-config-regex",
        Messages.src.config.validation.standalone.text0011(context.fieldPath),
      ),
    );
  }

  const shape = inferredConfigShape(context.field, context.fieldPath);
  if (shape === "mapping" && !isRecord(context.value)) {
    return oneProblem(
      problem(
        "invalid-config-mapping",
        Messages.src.config.validation.standalone.text0012(context.fieldPath),
      ),
    );
  }
  if (shape === "list" && !isUnknownArray(context.value)) {
    return oneProblem(
      problem(
        "invalid-config-list",
        Messages.src.config.validation.standalone.text0013(context.fieldPath),
      ),
    );
  }
  if (shape === undefined && context.fieldPath.endsWith(".timeout")) {
    if (
      !isRecord(context.value) &&
      finiteSchemaNumber(context.value) === undefined
    ) {
      return oneProblem(
        problem(
          "invalid-config-timeout",
          Messages.src.config.validation.standalone.text0015(context.fieldPath),
        ),
      );
    }
    return undefined;
  }
  if (shape === undefined && context.field.detail.includes("NumberProvider")) {
    if (isUnknownArray(context.value)) {
      return oneProblem(
        problem(
          "invalid-config-number-provider",
          Messages.src.config.validation.standalone.text0016(context.fieldPath),
        ),
      );
    }
    return undefined;
  }
  if (
    shape === undefined &&
    context.field.values === undefined &&
    context.value !== null &&
    !isScalar(context.value)
  ) {
    return oneProblem(
      problem(
        "invalid-config-scalar",
        Messages.src.config.validation.standalone.text0017(context.fieldPath),
      ),
    );
  }
  return undefined;
}

function validateConfigFile(
  tree: StandaloneTree,
  configVersion: number,
): readonly CoreIssue[] {
  return [
    ...validateSchema({
      value: tree.value,
      source: tree.source,
      domainLabel: "config.yml",
      fieldsForContext: (context) => configDynamicFields(tree.value, context),
      configVersion,
      issueCodes: issueCodes("config"),
      unknownField: (context) => {
        if (insideGlobalNetworkData(context.path)) return "skip";
        const base = configFileFieldsForContext(context);
        if (base.some((field) => /^<[^>]+>$/u.test(field.label)))
          return "open";
        return base.length === 0 && context.path.length > 0
          ? "skip"
          : "diagnose";
      },
      constraints: (context) => configConstraint(context, tree),
    }),
    ...packSelectionIssues(tree),
    ...invalidObjectDuplicateIssues(tree),
  ];
}

function standaloneDynamicFields(
  filePath: string,
  root: unknown,
  context: SchemaContext,
): readonly SchemaField[] {
  const schema = standaloneSchemaForContext(filePath, context);
  if (!schema) return [];
  const base = schema.fields;
  const node = valueAt(root, context.path, 0);
  if (!schema.dynamicKey || !isRecord(node)) return exactFields(base);
  return [
    ...exactFields(base),
    ...Object.keys(node)
      .filter((key) => !exactFieldForName(key, base))
      .map((key) => dynamicValidationField(schema.dynamicKey!, key)),
  ];
}

function valueKindProblem(
  kind: StandaloneValueKind,
  value: unknown,
  fieldPath: string,
): SchemaConstraintProblem | undefined {
  switch (kind) {
    case "mapping":
      return isRecord(value)
        ? undefined
        : problem(
            "invalid-standalone-mapping",
            Messages.src.config.validation.standalone.text0018(fieldPath),
          );
    case "boolean":
      return typeof value === "boolean"
        ? undefined
        : problem(
            "invalid-standalone-boolean",
            Messages.src.config.validation.standalone.text0019(fieldPath),
          );
    case "boolean-like":
      return isSchemaBoolean(value)
        ? undefined
        : problem(
            "invalid-standalone-boolean",
            Messages.src.config.validation.standalone.text0020(fieldPath),
          );
    case "number":
      return finiteSchemaNumber(value) !== undefined
        ? undefined
        : problem(
            "invalid-standalone-number",
            Messages.src.config.validation.standalone.text0021(fieldPath),
          );
    case "string":
      return typeof value === "string"
        ? undefined
        : problem(
            "invalid-standalone-string",
            Messages.src.config.validation.standalone.text0022(fieldPath),
          );
    case "stringifiable":
      return isScalar(value)
        ? undefined
        : problem(
            "invalid-standalone-scalar",
            Messages.src.config.validation.standalone.text0023(fieldPath),
          );
    case "string-list":
      return isUnknownArray(value) &&
        value.every((entry) => typeof entry === "string")
        ? undefined
        : problem(
            "invalid-standalone-string-list",
            Messages.src.config.validation.standalone.text0024(fieldPath),
          );
    case "translation-node":
      return isScalar(value) ||
        isRecord(value) ||
        (isUnknownArray(value) && value.every(isScalar))
        ? undefined
        : problem(
            "invalid-translation-node",
            Messages.src.config.validation.standalone.text0025(fieldPath),
          );
    case "ignored":
      return undefined;
  }
}

function standaloneConstraint(
  filePath: string,
  context: Parameters<
    NonNullable<Parameters<typeof validateSchema>[0]["constraints"]>
  >[0],
  tree: StandaloneTree,
): SchemaConstraintResult | undefined {
  const schema = standaloneSchemaForContext(filePath, {
    path: context.path,
    siblingValues: context.siblingValues,
  });
  if (!schema) return undefined;

  if (schema.file.kind === "commands" && isVersionField(context.fieldPath)) {
    if (
      !versionSupported(
        tree,
        context.fieldPath,
        context.value,
        SUPPORTED_CONFIG_VERSIONS,
      )
    ) {
      return oneProblem(
        problem(
          "invalid-commands-version",
          Messages.src.config.validation.standalone.text0034(
            LEGACY_CONFIG_VERSION,
            COMMANDS_CONFIG_VERSION,
          ),
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }
  if (
    schema.file.kind === "translation" &&
    context.fieldPath === TRANSLATION_VERSION_KEY
  ) {
    // CE 同样按字符串比较翻译版本: TranslationManagerImpl.java:282-283
    if (
      !versionSupported(
        tree,
        context.fieldPath,
        context.value,
        SUPPORTED_LANG_VERSIONS,
      )
    ) {
      return oneProblem(
        problem(
          "invalid-translation-version",
          `翻译文件 ${TRANSLATION_VERSION_KEY} 必须写成 ${LEGACY_LANG_VERSION} 到 ${TRANSLATION_LANG_VERSION} 之间的整数; 旧版本号会被 CraftEngine 自动升级`,
        ),
        true,
      );
    }
    return { replaceBuiltIn: true };
  }
  if (
    schema.file.kind === "translation" &&
    context.fieldPath === LEGACY_TRANSLATION_VERSION_KEY
  ) {
    // 旧键只在文件自己声明的版本早于改名版本时合法: 这种文件会被 CE 整体升级,
    // 升级时删掉 lang-version 并写入 ___version___ (TranslationManagerImpl.java:326-328)
    const declared = declaredLangVersion(tree);
    if (
      declared !== undefined &&
      declared < TRANSLATION_VERSION_KEY_RENAMED_IN &&
      versionSupported(
        tree,
        context.fieldPath,
        context.value,
        SUPPORTED_LANG_VERSIONS,
      )
    )
      return { replaceBuiltIn: true };
    return oneProblem(
      {
        ...problem(
          "legacy-translation-version-key",
          `翻译文件的版本键 ${LEGACY_TRANSLATION_VERSION_KEY} 自 lang ${TRANSLATION_VERSION_KEY_RENAMED_IN} (CraftEngine 26.11) 起改为 ${TRANSLATION_VERSION_KEY}; CraftEngine 不再读取它, 应改为 ${TRANSLATION_VERSION_KEY}: "${TRANSLATION_LANG_VERSION}"`,
          "key",
        ),
        severity: "warning",
      },
      true,
    );
  }

  const problems: SchemaConstraintProblem[] = [];
  const valueProblem = valueKindProblem(
    schema.valueKind,
    context.value,
    context.fieldPath,
  );
  if (valueProblem) problems.push(valueProblem);

  if (
    schema.file.kind === "commands" &&
    context.fieldPath.endsWith(".usage") &&
    isUnknownArray(context.value)
  ) {
    if (
      context.value.some(
        (entry) => typeof entry !== "string" || !entry.startsWith("/"),
      )
    ) {
      problems.push(
        problem(
          "invalid-command-usage",
          Messages.src.config.validation.standalone.text0030(context.fieldPath),
        ),
      );
    }
  }
  if (problems.length === 0) {
    return schema.valueKind === "boolean-like"
      ? { replaceBuiltIn: true }
      : undefined;
  }
  return {
    replaceBuiltIn:
      schema.valueKind === "boolean" ||
      schema.valueKind === "boolean-like" ||
      schema.valueKind === "number",
    problems,
  };
}

function validateKnownStandalone(
  parsed: ParsedYamlFile,
  tree: StandaloneTree,
  configVersion: number,
): readonly CoreIssue[] {
  const file = standaloneFileInfo(parsed.uri);
  if (!file) return [];
  // commands.yml 用文件自己声明的版本, pack.yml 与翻译文件没有版本标记, 用工作区版本
  const effectiveVersion =
    file.kind === "commands"
      ? (declaredConfigVersion(tree) ?? configVersion)
      : configVersion;
  const issues = [
    ...validateSchema({
      value: tree.value,
      source: tree.source,
      domainLabel:
        file.kind === "commands"
          ? "commands.yml"
          : file.kind === "pack"
            ? "pack.yml"
            : Messages.src.config.validation.standalone.text0031(
                file.locale ?? "",
              ),
      fieldsForContext: (context) =>
        standaloneDynamicFields(parsed.uri, tree.value, context),
      configVersion: effectiveVersion,
      issueCodes: issueCodes(file.kind),
      unknownField: (context) => {
        const schema = standaloneSchemaForContext(parsed.uri, context);
        if (schema?.unknownKeys === "arbitrary") return "open";
        if (schema?.unknownKeys === "ignored") return "skip";
        return "diagnose";
      },
      constraints: (context) => standaloneConstraint(parsed.uri, context, tree),
    }),
  ];

  if (file.kind === "commands" && isRecord(tree.value)) {
    const rootSchema = standaloneSchemaForContext(parsed.uri, {
      path: [],
      siblingValues: new Map(),
    });
    for (const [feature, value] of Object.entries(tree.value)) {
      if (
        !rootSchema ||
        !exactFieldForName(feature, rootSchema.fields) ||
        feature === "___version___" ||
        !isRecord(value) ||
        value.enable !== true
      )
        continue;
      for (const required of ["permission", "usage"]) {
        const configured = value[required];
        const missing =
          configured === undefined ||
          configured === null ||
          (typeof configured === "string" && configured.trim() === "") ||
          (isUnknownArray(configured) && configured.length === 0);
        if (!missing) continue;
        issues.push(
          customIssue(
            tree.source,
            "missing-command-field",
            Messages.src.config.validation.standalone.text0032(
              feature,
              required,
            ),
            "error",
            feature,
          ),
        );
      }
    }
  }
  return issues;
}

export function validateStandaloneParsedFile(
  parsed: ParsedYamlFile,
  configVersion: number = CURRENT_CONFIG_VERSION,
): readonly CoreIssue[] {
  const tree = standaloneRoot(parsed);
  if (parsed.uri.replaceAll("\\", "/").split("/").at(-1) === "config.yml")
    // config.yml 用自己的声明版本, 读不到时退回工作区版本
    return validateConfigFile(tree, declaredConfigVersion(tree) ?? configVersion);
  return validateKnownStandalone(parsed, tree, configVersion);
}
