import { normalizeRecipeType } from "../config/recipe/schema.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isRecord, isUnknownArray } from "../util/records.js";

// 把配方的原始配置整理成界面可以直接摆放的槽位

export interface RecipeSlot {
  // 可接受的物品 ID 或 #标签, 多个表示任选其一
  readonly options: readonly string[];
  readonly count?: number;
  readonly label?: string;
}

export type RecipeLayout =
  | "crafting"
  | "cooking"
  | "stonecutting"
  | "smithing"
  | "brewing"
  | "unknown";

export interface RecipeView {
  readonly id: string;
  readonly rawType: string;
  readonly type: string;
  readonly layout: RecipeLayout;
  readonly station: string;
  // 3x3 行优先, 空位为 null
  readonly grid?: readonly (RecipeSlot | null)[];
  readonly shapeless?: boolean;
  readonly inputs?: readonly RecipeSlot[];
  readonly result?: RecipeSlot;
  readonly details: readonly string[];
  readonly problems: readonly string[];
}

function semantic(name: string): string {
  return (name.split("#", 1)[0] ?? name).replaceAll("-", "_");
}

function field(value: Readonly<Record<string, unknown>>, ...names: string[]): unknown {
  for (const name of names)
    for (const [key, entry] of Object.entries(value))
      if (semantic(key) === name && entry !== null && entry !== undefined)
        return entry;
  return undefined;
}

function normalizeId(value: string): string {
  const text = value.trim();
  if (text.startsWith("#"))
    return `#${makeIdentifier(text.slice(1).toLowerCase(), "minecraft")}`;
  return makeIdentifier(text.toLowerCase(), "minecraft");
}

export function ingredientOptions(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [normalizeId(value)] : [];
  if (isUnknownArray(value)) return [...new Set(value.flatMap(ingredientOptions))];
  if (isRecord(value)) {
    const inner = field(value, "item", "items", "id", "tag", "ingredient");
    return inner === undefined ? [] : ingredientOptions(inner);
  }
  return [];
}

function slot(value: unknown, label?: string): RecipeSlot | null {
  const options = ingredientOptions(value);
  return options.length > 0 ? { options, ...(label ? { label } : {}) } : null;
}

function resultSlot(value: unknown): RecipeSlot | undefined {
  if (typeof value === "string") return { options: [normalizeId(value)], count: 1 };
  if (!isRecord(value)) return undefined;
  const id = field(value, "id", "item");
  if (typeof id !== "string") return undefined;
  const count = Number(field(value, "count", "amount") ?? 1);
  return {
    options: [normalizeId(id)],
    count: Number.isFinite(count) ? Math.max(1, Math.trunc(count)) : 1,
  };
}

const STATIONS: Readonly<Record<string, string>> = {
  smelting: "熔炉",
  blasting: "高炉",
  smoking: "烟熏炉",
  campfire_cooking: "营火",
};

export function recipeView(id: string, raw: Readonly<Record<string, unknown>>): RecipeView {
  const rawType = typeof raw.type === "string" ? raw.type : "";
  const type = normalizeRecipeType(rawType) ?? rawType;
  const details: string[] = [];
  const problems: string[] = [];
  const result = resultSlot(field(raw, "result"));
  const group = field(raw, "group");
  const category = field(raw, "category");
  if (typeof group === "string") details.push(`分组 ${group}`);
  if (typeof category === "string") details.push(`类别 ${category}`);
  const base = { id, rawType, type, details, problems };
  const withResult = result ? { result } : {};

  if (type === "shaped" || type === "shaped_transform") {
    const pattern = field(raw, "pattern");
    const ingredients = field(raw, "ingredients", "ingredient");
    const rows = isUnknownArray(pattern) ? pattern.map((row) => String(row)) : [];
    const grid: (RecipeSlot | null)[] = Array.from({ length: 9 }, () => null);
    if (rows.length === 0) problems.push("缺少 pattern");
    if (rows.length > 3 || rows.some((row) => row.length > 3))
      problems.push("pattern 超出 3x3");
    rows.slice(0, 3).forEach((row, rowIndex) => {
      [...row].slice(0, 3).forEach((symbol, column) => {
        if (symbol === " ") return;
        const value = isRecord(ingredients) ? ingredients[symbol] : undefined;
        const entry = slot(value);
        if (!entry) problems.push(`pattern 里的 ${symbol} 没有对应的 ingredients`);
        grid[rowIndex * 3 + column] = entry ?? { options: [], label: symbol };
      });
    });
    return {
      ...base,
      layout: "crafting",
      station: type === "shaped" ? "工作台 · 有序合成" : "工作台 · 有序转换",
      grid,
      shapeless: false,
      ...withResult,
    };
  }
  if (type === "shapeless" || type === "shapeless_transform" || type === "dye") {
    const values: unknown[] =
      type === "dye"
        ? [field(raw, "target"), field(raw, "dye")]
        : ((): unknown[] => {
            const ingredients = field(raw, "ingredients", "ingredient");
            if (isUnknownArray(ingredients)) return [...ingredients];
            if (isRecord(ingredients)) return Object.values(ingredients);
            return ingredients === undefined ? [] : [ingredients];
          })();
    if (values.length > 9) problems.push("无序配方的材料超过 9 个");
    const grid: (RecipeSlot | null)[] = Array.from({ length: 9 }, (_, index) =>
      index < values.length ? slot(values[index]) : null,
    );
    return {
      ...base,
      layout: "crafting",
      station:
        type === "dye"
          ? "工作台 · 染色"
          : type === "shapeless"
            ? "工作台 · 无序合成"
            : "工作台 · 无序转换",
      grid,
      shapeless: true,
      ...withResult,
    };
  }
  if (type === "cooking") {
    const short = rawType.slice(rawType.indexOf(":") + 1);
    const time = field(raw, "time");
    const exp = field(raw, "exp", "experience");
    if (typeof time === "number" || typeof time === "string")
      details.push(`耗时 ${time} tick`);
    if (typeof exp === "number" || typeof exp === "string")
      details.push(`经验 ${exp}`);
    const input = slot(field(raw, "ingredient", "ingredients"));
    if (!input) problems.push("缺少 ingredient");
    return {
      ...base,
      layout: "cooking",
      station: STATIONS[short] ?? short,
      inputs: input ? [input] : [],
      ...withResult,
    };
  }
  if (type === "stonecutting") {
    const input = slot(field(raw, "ingredient", "ingredients"));
    if (!input) problems.push("缺少 ingredient");
    return {
      ...base,
      layout: "stonecutting",
      station: "切石机",
      inputs: input ? [input] : [],
      ...withResult,
    };
  }
  if (type === "smithing_transform" || type === "smithing_trim") {
    const inputs = [
      slot(field(raw, "template_type", "template"), "模板"),
      slot(field(raw, "base"), "基底"),
      slot(field(raw, "addition"), "材料"),
    ].map((entry, index) => entry ?? { options: [], label: ["模板", "基底", "材料"][index]! });
    const pattern = field(raw, "pattern");
    if (typeof pattern === "string") details.push(`纹饰 ${pattern}`);
    return {
      ...base,
      layout: "smithing",
      station: type === "smithing_trim" ? "锻造台 · 纹饰" : "锻造台 · 升级",
      inputs,
      ...withResult,
    };
  }
  if (type === "brewing") {
    const inputs = [
      slot(field(raw, "ingredient", "ingredients", "reagent"), "材料"),
      slot(field(raw, "container", "input"), "药水"),
    ].map((entry, index) => entry ?? { options: [], label: ["材料", "药水"][index]! });
    return { ...base, layout: "brewing", station: "酿造台", inputs, ...withResult };
  }
  problems.push(rawType ? `暂不支持预览 ${rawType} 类型的配方` : "缺少 type");
  return { ...base, layout: "unknown", station: rawType || "未知", ...withResult };
}

export function recipeProduces(view: RecipeView, itemId: string): boolean {
  return view.result?.options.includes(itemId) ?? false;
}

export function recipeUses(view: RecipeView, itemId: string): boolean {
  return [...(view.grid ?? []), ...(view.inputs ?? [])].some(
    (entry) => entry?.options.includes(itemId) ?? false,
  );
}
