import { evaluateExpression } from "../config/expression/evaluator.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isRecord, isUnknownArray } from "../util/records.js";

// 按 CraftEngine core/loot 的实现逐条复刻的掉落模拟; 不认识的类型如实记录, 不猜测行为

export interface LootSimulationOptions {
  readonly iterations: number;
  // 手持工具的附魔等级, 键为完整附魔 ID (minecraft:fortune)
  readonly enchantments: Readonly<Record<string, number>>;
  readonly luck: number;
  // 设置后按爆炸破坏计算 survives_explosion / explosion_decay
  readonly explosionRadius?: number;
  // match_block_property 用到的方块属性取值
  readonly blockProperties: Readonly<Record<string, string>>;
  // 无法在编辑器里判定的条件 (权限、距离等) 按通过还是不通过处理
  readonly unknownConditionsPass: boolean;
}

export interface LootDropStatistic {
  readonly id: string;
  readonly kind: "item" | "furniture-item" | "exp";
  readonly total: number;
  // 至少掉落 1 个的次数
  readonly hits: number;
  readonly min: number;
  readonly max: number;
}

export interface LootSimulationResult {
  readonly iterations: number;
  readonly drops: readonly LootDropStatistic[];
  // 一个都没掉的次数
  readonly empty: number;
  readonly notes: readonly string[];
}

export interface LootDescription {
  readonly pools: number;
  readonly enchantments: readonly string[];
  readonly blockProperties: Readonly<Record<string, readonly string[]>>;
  readonly usesExplosion: boolean;
  readonly usesLuck: boolean;
}

type Random = () => number;

interface Context {
  readonly options: LootSimulationOptions;
  readonly random: Random;
  readonly notes: Set<string>;
  readonly resolveTable: ((id: string) => unknown) | undefined;
  depth: number;
}

interface Drop {
  readonly id: string;
  readonly kind: LootDropStatistic["kind"];
  count: number;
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

function list(value: unknown): readonly unknown[] {
  if (value === undefined || value === null) return [];
  return isUnknownArray(value) ? value : [value];
}

function typeOf(value: Readonly<Record<string, unknown>>): {
  readonly name: string;
  readonly inverted: boolean;
  readonly external: boolean;
} {
  let raw = typeof value.type === "string" ? value.type.trim() : "";
  const inverted = raw.startsWith("!");
  if (inverted) raw = raw.slice(1);
  const separator = raw.indexOf(":");
  const namespace = separator < 0 ? "craftengine" : raw.slice(0, separator);
  return {
    name: semantic(separator < 0 ? raw : raw.slice(separator + 1)).toLowerCase(),
    inverted,
    external: namespace !== "craftengine",
  };
}

function randomInt(random: Random, minimum: number, maximumExclusive: number): number {
  if (maximumExclusive <= minimum) return minimum;
  return minimum + Math.floor(random() * (maximumExclusive - minimum));
}

function numberValue(value: unknown, context: Context, integer: boolean): number {
  if (typeof value === "number") return integer ? Math.trunc(value) : value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.includes("~")) {
      const [low, high] = text.split("~", 2).map(Number);
      if (!Number.isFinite(low) || !Number.isFinite(high)) return 0;
      return integer
        ? randomInt(context.random, Math.trunc(low!), Math.trunc(high!) + 1)
        : low! + context.random() * (high! - low!);
    }
    const direct = Number(text);
    if (Number.isFinite(direct)) return integer ? Math.trunc(direct) : direct;
    try {
      const evaluated = evaluateExpression(text);
      if (typeof evaluated === "number" && Number.isFinite(evaluated))
        return integer ? Math.trunc(evaluated) : evaluated;
    } catch {
      // 表达式里带运行时占位符, 编辑器里算不出来
    }
    context.notes.add(`数值 "${text}" 依赖运行时变量, 按 0 计算`);
    return 0;
  }
  if (!isRecord(value)) return 0;
  const type = typeOf(value).name;
  switch (type) {
    case "fixed":
    case "constant":
      return numberValue(field(value, "value"), context, integer);
    case "uniform": {
      const low = numberValue(field(value, "min"), context, integer);
      const high = numberValue(field(value, "max"), context, integer);
      return integer
        ? randomInt(context.random, low, high + 1)
        : low + context.random() * (high - low);
    }
    case "binomial": {
      const trials = numberValue(field(value, "extra"), context, true);
      const probability = numberValue(field(value, "probability"), context, false);
      let success = 0;
      for (let index = 0; index < trials; index += 1)
        if (context.random() < probability) success += 1;
      return success;
    }
    case "expression":
      return numberValue(
        field(value, "expression", "expr") ?? "",
        context,
        integer,
      );
    default:
      context.notes.add(`数值类型 ${type || "(缺少 type)"} 未模拟, 按 0 计算`);
      return 0;
  }
}

function enchantmentLevel(context: Context, id: unknown): number {
  if (typeof id !== "string") return 0;
  return (
    context.options.enchantments[makeIdentifier(id.toLowerCase(), "minecraft")] ?? 0
  );
}

function testCondition(value: unknown, context: Context): boolean {
  if (!isRecord(value)) return true;
  const { name, inverted, external } = typeOf(value);
  const result = ((): boolean => {
    if (external) {
      context.notes.add(`外部条件 ${String(value.type)} 无法模拟`);
      return context.options.unknownConditionsPass;
    }
    switch (name) {
      case "survives_explosion": {
        const radius = context.options.explosionRadius;
        return radius === undefined || radius <= 0
          ? true
          : context.random() < 1 / radius;
      }
      case "enchantment": {
        const predicate = field(value, "predicate");
        if (typeof predicate !== "string") return false;
        const match = /^(.*?)(<=|>=|==|=|<|>)(-?\d+)$/u.exec(predicate.trim());
        if (!match) return false;
        const level = enchantmentLevel(context, match[1]!.trim());
        const wanted = Number(match[3]);
        switch (match[2]) {
          case "<":
            return level < wanted;
          case ">":
            return level > wanted;
          case "<=":
            return level <= wanted;
          case ">=":
            return level >= wanted;
          default:
            return level === wanted;
        }
      }
      case "table_bonus": {
        const chances = list(field(value, "chances")).map(Number);
        if (chances.length === 0) return false;
        const level = enchantmentLevel(context, field(value, "enchantment"));
        return (
          context.random() <
          (chances[Math.min(level, chances.length - 1)] ?? 0)
        );
      }
      case "random": {
        const chance = field(value, "value");
        return (
          context.random() <
          (chance === undefined ? 0.5 : numberValue(chance, context, false))
        );
      }
      case "match_block_property": {
        const properties = field(value, "properties");
        if (!isRecord(properties)) return true;
        return Object.entries(properties).every(
          ([property, wanted]) =>
            context.options.blockProperties[property] === String(wanted),
        );
      }
      case "all_of":
        return list(field(value, "terms", "term")).every((term) =>
          testCondition(term, context),
        );
      case "any_of":
        return list(field(value, "terms", "term")).some((term) =>
          testCondition(term, context),
        );
      case "inverted":
        return !testCondition(field(value, "term", "terms"), context);
      default:
        context.notes.add(`条件 ${name || "(缺少 type)"} 无法在编辑器里判定`);
        return context.options.unknownConditionsPass;
    }
  })();
  return inverted ? !result : result;
}

function testConditions(owner: Readonly<Record<string, unknown>>, context: Context): boolean {
  return list(field(owner, "conditions", "condition")).every((condition) =>
    testCondition(condition, context),
  );
}

// 返回函数额外产出的掉落 (drop_exp)
function applyFunctions(
  functions: readonly unknown[],
  drop: Drop,
  context: Context,
  extra: Drop[],
): void {
  for (const entry of functions) {
    if (!isRecord(entry)) continue;
    const { name, external } = typeOf(entry);
    if (external) {
      context.notes.add(`外部函数 ${String(entry.type)} 未模拟`);
      continue;
    }
    if (!testConditions(entry, context)) continue;
    switch (name) {
      case "set_count": {
        const amount = numberValue(field(entry, "count", "amount"), context, true);
        drop.count = (field(entry, "add") === true ? drop.count : 0) + amount;
        break;
      }
      case "apply_bonus": {
        const level = enchantmentLevel(context, field(entry, "enchantment"));
        const formula = field(entry, "formula");
        const formulaType = isRecord(formula) ? typeOf(formula).name : "";
        if (formulaType === "ore_drops") {
          if (level > 0)
            drop.count *= Math.max(0, randomInt(context.random, 0, level + 2) - 1) + 1;
        } else if (formulaType === "binomial_with_bonus_count" && isRecord(formula)) {
          const extraTrials = field(formula, "extra");
          const probability = field(formula, "probability", "chance");
          const trials =
            level + (extraTrials === undefined ? 1 : numberValue(extraTrials, context, true));
          const chance =
            probability === undefined ? 0.5 : numberValue(probability, context, false);
          for (let index = 0; index < trials; index += 1)
            if (context.random() < chance) drop.count += 1;
        } else {
          context.notes.add(`apply_bonus 公式 ${formulaType || "(缺少 type)"} 未模拟`);
        }
        break;
      }
      case "explosion_decay": {
        const radius = context.options.explosionRadius;
        if (radius === undefined || radius <= 0) break;
        let survive = 0;
        for (let index = 0; index < drop.count; index += 1)
          if (context.random() <= 1 / radius) survive += 1;
        drop.count = survive;
        break;
      }
      case "limit_count": {
        const minimum = field(entry, "min");
        const maximum = field(entry, "max");
        if (minimum !== undefined)
          drop.count = Math.max(drop.count, numberValue(minimum, context, true));
        if (maximum !== undefined)
          drop.count = Math.min(drop.count, numberValue(maximum, context, true));
        break;
      }
      case "drop_exp": {
        const amount = numberValue(field(entry, "count", "amount") ?? 0, context, true);
        if (amount > 0) extra.push({ id: "经验", kind: "exp", count: amount });
        break;
      }
      case "apply_data":
        break;
      default:
        context.notes.add(`函数 ${name || "(缺少 type)"} 未模拟`);
    }
  }
}

interface Choice {
  readonly weight: number;
  readonly create: (emit: (drop: Drop) => void) => void;
}

// https://luckformula.emc.gs, 与 AbstractSingleLootEntryContainer.getWeight 一致
function weightWithLuck(weight: number, quality: number, luck: number): number {
  const boost = 100;
  const base = boost * (weight + quality * luck);
  const impacted = base * ((base - boost) / boost / 100);
  const modifier = Math.min(100, luck * 10) / 100;
  return Math.max(0, Math.ceil(base - impacted * modifier));
}

function expand(entry: unknown, context: Context, choices: Choice[]): boolean {
  if (!isRecord(entry)) return false;
  const { name, external } = typeOf(entry);
  if (external) {
    context.notes.add(`外部条目 ${String(entry.type)} 未模拟`);
    return false;
  }
  if (!testConditions(entry, context)) return false;
  if (name === "alternatives" || name === "if_else") {
    for (const child of list(field(entry, "children")))
      if (expand(child, context, choices)) return true;
    return false;
  }
  const weightValue = field(entry, "weight");
  const qualityValue = field(entry, "quality");
  const weight = weightWithLuck(
    weightValue === undefined ? 1 : Math.trunc(Number(weightValue)) || 0,
    qualityValue === undefined ? 0 : Math.trunc(Number(qualityValue)) || 0,
    context.options.luck,
  );
  const functions = list(field(entry, "functions", "function"));
  const single = (drop: Drop | undefined): void => {
    choices.push({
      weight,
      create: (emit) => {
        if (!drop) return;
        const produced: Drop = { ...drop };
        const extra: Drop[] = [];
        applyFunctions(functions, produced, context, extra);
        emit(produced);
        for (const other of extra) emit(other);
      },
    });
  };
  switch (name) {
    case "item": {
      const id = field(entry, "item", "id");
      if (typeof id !== "string") return false;
      single({ id: makeIdentifier(id.toLowerCase(), "minecraft"), kind: "item", count: 1 });
      return true;
    }
    case "furniture_item": {
      const id = field(entry, "item", "id");
      single({
        id: typeof id === "string" ? makeIdentifier(id.toLowerCase(), "minecraft") : "家具物品",
        kind: "furniture-item",
        count: 1,
      });
      return true;
    }
    case "exp": {
      const amount = field(entry, "count", "amount", "exp");
      choices.push({
        weight,
        create: (emit) =>
          emit({
            id: "经验",
            kind: "exp",
            count: amount === undefined ? 0 : numberValue(amount, context, true),
          }),
      });
      return true;
    }
    case "empty":
      single(undefined);
      return true;
    case "loot_table": {
      const id = field(entry, "id", "table", "loot_table");
      const table =
        typeof id === "string" && context.resolveTable && context.depth < 8
          ? context.resolveTable(makeIdentifier(id.toLowerCase(), "minecraft"))
          : undefined;
      if (table === undefined) {
        context.notes.add(`引用的战利品表 ${String(id)} 不在工作区里, 未计入`);
        return false;
      }
      choices.push({
        weight,
        create: (emit) => {
          context.depth += 1;
          try {
            rollTable(table, context, emit);
          } finally {
            context.depth -= 1;
          }
        },
      });
      return true;
    }
    default:
      context.notes.add(`条目类型 ${name || "(缺少 type)"} 未模拟`);
      return false;
  }
}

function rollTable(table: unknown, context: Context, emit: (drop: Drop) => void): void {
  if (!isRecord(table)) return;
  const tableFunctions = list(field(table, "functions", "function"));
  const emitWithTable = (drop: Drop): void => {
    const extra: Drop[] = [];
    if (drop.kind !== "exp") applyFunctions(tableFunctions, drop, context, extra);
    emit(drop);
    for (const other of extra) emit(other);
  };
  for (const pool of list(field(table, "pools", "pool"))) {
    if (!isRecord(pool) || !testConditions(pool, context)) continue;
    const poolFunctions = list(field(pool, "functions", "function"));
    const emitWithPool = (drop: Drop): void => {
      const extra: Drop[] = [];
      if (drop.kind !== "exp") applyFunctions(poolFunctions, drop, context, extra);
      emitWithTable(drop);
      for (const other of extra) emitWithTable(other);
    };
    const rollsValue = field(pool, "rolls");
    const bonusValue = field(pool, "bonus_rolls");
    const rolls =
      (rollsValue === undefined ? 1 : numberValue(rollsValue, context, true)) +
      Math.floor(
        (bonusValue === undefined ? 0 : numberValue(bonusValue, context, false)) *
          context.options.luck,
      );
    for (let roll = 0; roll < rolls; roll += 1) {
      const choices: Choice[] = [];
      for (const entry of list(field(pool, "entries", "entry")))
        expand(entry, context, choices);
      const usable = choices.filter((choice) => choice.weight > 0);
      const total = usable.reduce((sum, choice) => sum + choice.weight, 0);
      if (usable.length === 0 || total === 0) continue;
      if (usable.length === 1) {
        usable[0]!.create(emitWithPool);
        continue;
      }
      let cursor = randomInt(context.random, 0, total);
      for (const choice of usable) {
        cursor -= choice.weight;
        if (cursor < 0) {
          choice.create(emitWithPool);
          break;
        }
      }
    }
  }
}

export function simulateLoot(
  table: unknown,
  options: LootSimulationOptions,
  random: Random = Math.random,
  resolveTable?: (id: string) => unknown,
): LootSimulationResult {
  const iterations = Math.max(1, Math.min(1_000_000, Math.trunc(options.iterations)));
  const context: Context = {
    options,
    random,
    notes: new Set(),
    resolveTable,
    depth: 0,
  };
  const statistics = new Map<
    string,
    { id: string; kind: Drop["kind"]; total: number; hits: number; min: number; max: number }
  >();
  let empty = 0;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const round = new Map<string, Drop>();
    rollTable(table, context, (drop) => {
      if (drop.count <= 0) return;
      const key = `${drop.kind}\u0000${drop.id}`;
      const existing = round.get(key);
      if (existing) existing.count += drop.count;
      else round.set(key, { ...drop });
    });
    if (round.size === 0) empty += 1;
    for (const [key, drop] of round) {
      const entry = statistics.get(key);
      if (entry) {
        entry.total += drop.count;
        entry.hits += 1;
        entry.max = Math.max(entry.max, drop.count);
        entry.min = Math.min(entry.min, drop.count);
      } else {
        statistics.set(key, {
          id: drop.id,
          kind: drop.kind,
          total: drop.count,
          hits: 1,
          min: drop.count,
          max: drop.count,
        });
      }
    }
  }
  return {
    iterations,
    drops: [...statistics.values()]
      // 有任何一次没掉, 最小值就是 0
      .map((entry) => ({ ...entry, min: entry.hits < iterations ? 0 : entry.min }))
      .sort((left, right) => right.total - left.total || left.id.localeCompare(right.id)),
    empty,
    notes: [...context.notes].sort(),
  };
}

// 找出这张表会读取哪些附魔与方块属性, 供界面生成对应的输入项
export function describeLoot(table: unknown): LootDescription {
  const enchantments = new Set<string>();
  const properties = new Map<string, Set<string>>();
  let usesExplosion = false;
  let usesLuck = false;
  const visit = (value: unknown): void => {
    if (isUnknownArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) return;
    const type = typeof value.type === "string" ? typeOf(value).name : "";
    if (type === "enchantment") {
      const predicate = field(value, "predicate");
      const match =
        typeof predicate === "string"
          ? /^(.*?)(<=|>=|==|=|<|>)/u.exec(predicate.trim())
          : null;
      if (match) enchantments.add(makeIdentifier(match[1]!.trim().toLowerCase(), "minecraft"));
    }
    if (type === "table_bonus" || type === "apply_bonus") {
      const id = field(value, "enchantment");
      if (typeof id === "string")
        enchantments.add(makeIdentifier(id.toLowerCase(), "minecraft"));
    }
    if (type === "match_block_property") {
      const wanted = field(value, "properties");
      if (isRecord(wanted))
        for (const [property, entry] of Object.entries(wanted)) {
          const values = properties.get(property) ?? new Set<string>();
          values.add(String(entry));
          properties.set(property, values);
        }
    }
    if (type === "survives_explosion" || type === "explosion_decay") usesExplosion = true;
    for (const [key, entry] of Object.entries(value)) {
      const name = semantic(key);
      if ((name === "quality" || name === "bonus_rolls") && Number(entry) !== 0)
        usesLuck = true;
      visit(entry);
    }
  };
  visit(table);
  return {
    pools: isRecord(table) ? list(field(table, "pools", "pool")).length : 0,
    enchantments: [...enchantments].sort(),
    blockProperties: Object.fromEntries(
      [...properties].map(([property, values]) => [property, [...values].sort()]),
    ),
    usesExplosion,
    usesLuck,
  };
}
