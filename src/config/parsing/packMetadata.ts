import { isRecord, isUnknownArray } from "../../util/records.js";
import { Messages } from "../../messages.js";
import { parseCraftEngineYamlValue } from "./craftEngineYaml.js";

export interface PackMetadata {
  readonly namespace: string;
  readonly enabled: boolean;
  readonly activeSubpacks: readonly string[];
}

  // 必须先按 Java int 读取再缩成 byte, 顺序反了会改变大数结果
function javaByteValue(value: number): number {
  let integer: number;
  if (Number.isNaN(value)) integer = 0;
  else if (value >= 2_147_483_647) integer = 2_147_483_647;
  else if (value <= -2_147_483_648) integer = -2_147_483_648;
  else integer = Math.trunc(value);
  const unsigned = ((integer % 256) + 256) % 256;
  return unsigned >= 128 ? unsigned - 256 : unsigned;
}

  // 数字布尔值要先缩成 byte, 直接看原数值会得到不同结果
const TRUE_WORDS = new Set([
  "1", "true", "True", "TRUE", "yes", "YES", "Yes", "on", "ON", "On",
]);
const FALSE_WORDS = new Set([
  "0", "false", "False", "FALSE", "no", "NO", "No", "off", "OFF", "Off",
]);

// 不抛异常的版本: 不是合法布尔值时返回 undefined.
// 校验里大量用它判断类型, 用异常判断时每次都要构造带本地化消息的 Error, 很慢.
export function tryCraftEngineBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    const byteValue = javaByteValue(value);
    if (byteValue === 0) return false;
    return byteValue > 0 ? true : undefined;
  }
  // CraftEngine 只接受固定的这几种大小写写法, 不做法式忽略大小写
  if (typeof value === "string") {
    if (TRUE_WORDS.has(value)) return true;
    if (FALSE_WORDS.has(value)) return false;
  }
  return undefined;
}

export function craftEngineBoolean(value: unknown): boolean {
  const parsed = tryCraftEngineBoolean(value);
  if (parsed !== undefined) return parsed;
  if (typeof value === "number")
    throw new Error(Messages.src.config.parsing.packMetadata.text0001(value));
  throw new Error(Messages.src.config.parsing.packMetadata.text0002(value));
}

function javaString(value: unknown): string {
  if (isUnknownArray(value)) return `[${value.map(javaString).join(", ")}]`;
  if (isRecord(value))
    return `{${Object.entries(value)
      .map(([key, item]) => `${key}=${javaString(item)}`)
      .join(", ")}}`;
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return "";
  }
}

  // 字段会按顺序逐个写入, 后面转换失败时不能撤回前面写好的值
export function parsePackMetadata(
  text: string,
  folderName: string,
  targetVersion: string,
): PackMetadata {
  let raw: Readonly<Record<string, unknown>> = {};
  try {
    const parsed = parseCraftEngineYamlValue(text, targetVersion);
    if (isRecord(parsed)) raw = parsed;
  } catch {
    return {
      namespace: /^[a-z0-9_.-]*$/u.test(folderName) ? folderName : "minecraft",
      enabled: true,
      activeSubpacks: [],
    };
  }

  let namespace = /^[a-z0-9_.-]*$/u.test(folderName) ? folderName : "minecraft";
  let enabled = true;
  let selected: string[] = [];
  try {
    if (raw.enable !== null && raw.enable !== undefined)
      enabled = craftEngineBoolean(raw.enable);
    if (raw.namespace !== null && raw.namespace !== undefined)
      namespace = javaString(raw.namespace);
    if (isRecord(raw.subpacks)) {
      const parsedSubpacks: string[] = [];
      for (const [id, subpackEnabled] of Object.entries(raw.subpacks)) {
        if (craftEngineBoolean(subpackEnabled)) parsedSubpacks.push(id);
      }
      selected = parsedSubpacks;
    }
  } catch {
    return { namespace, enabled, activeSubpacks: selected };
  }
  return { namespace, enabled, activeSubpacks: selected };
}
