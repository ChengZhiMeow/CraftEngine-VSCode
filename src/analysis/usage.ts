import type { TextRange } from "../diagnostics/model.js";
import {
  parseVanillaBlockState,
  type VanillaBlockStateCatalog,
} from "../minecraft/block/states.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isRecord, isUnknownArray } from "../util/records.js";
import type { WorkspaceIndex } from "../workspace/model.js";

// 占用分析: custom-model-data、bitmap 字符码位、方块状态。只统计已启用的包

export interface UsageSite {
  readonly id: string;
  readonly uri: string;
  readonly offset: number;
}

export interface ModelDataMaterial {
  readonly material: string;
  readonly count: number;
  readonly min: number;
  readonly max: number;
  readonly firstFree: number;
  readonly values: readonly {
    readonly value: number;
    readonly items: readonly UsageSite[];
    readonly conflict: boolean;
  }[];
  readonly conflicts: number;
}

export interface ModelDataUsage {
  readonly explicit: number;
  readonly itemModel: number;
  readonly automatic: number;
  readonly materials: readonly ModelDataMaterial[];
  readonly conflicts: number;
}

export interface CodepointRange {
  readonly start: number;
  readonly end: number;
  readonly image: UsageSite;
}

export interface FontUsage {
  readonly font: string;
  readonly used: number;
  readonly min: number;
  readonly max: number;
  readonly privateUse: number;
  readonly ranges: readonly CodepointRange[];
  readonly conflicts: readonly { readonly codepoint: number; readonly images: readonly UsageSite[] }[];
  readonly automatic: readonly UsageSite[];
}

export interface AutoStateUsage {
  readonly group: string;
  readonly aliases: readonly string[];
  readonly blocks: readonly string[];
  readonly note: string;
  readonly used: number;
  // 这一组对应的原版方块状态总数; 没有原版数据时为 undefined
  readonly capacity?: number;
  readonly users: readonly (UsageSite & { readonly count: number })[];
}

export interface ExactStateUsage {
  readonly state: string;
  readonly users: readonly UsageSite[];
  // 有方块给这个状态换了模型; 多个方块共用且有人换模型才算冲突
  readonly remodeled: boolean;
}

export interface BlockStateUsage {
  readonly groups: readonly AutoStateUsage[];
  readonly exact: readonly ExactStateUsage[];
  readonly conflicts: readonly ExactStateUsage[];
  readonly totalVisualStates: number;
}

export interface UsageReport {
  readonly modelData: ModelDataUsage;
  readonly fonts: readonly FontUsage[];
  readonly blockStates: BlockStateUsage;
}

const LEAVES_A = ["azalea_leaves", "flowering_azalea_leaves", "cherry_leaves", "pale_oak_leaves", "spruce_leaves", "birch_leaves"];
const LEAVES_B = ["oak_leaves", "jungle_leaves", "acacia_leaves", "dark_oak_leaves", "mangrove_leaves"];
const MUSHROOMS = ["brown_mushroom_block", "red_mushroom_block", "mushroom_stem"];
const SAPLINGS = ["oak_sapling", "spruce_sapling", "birch_sapling", "jungle_sapling", "acacia_sapling", "dark_oak_sapling", "cherry_sapling", "pale_oak_sapling"];

interface GroupSpec {
  readonly names: readonly string[];
  readonly blocks: readonly string[];
  readonly property?: readonly [string, string];
  readonly note: string;
}

// 与 CraftEngine 的 AutoStateGroup 枚举一一对应
export const AUTO_STATE_GROUP_SPECS: readonly GroupSpec[] = [
  { names: ["non_tintable_leaves", "no_tint_leaves", "leaves_no_tint"], blocks: LEAVES_A, property: ["waterlogged", "false"], note: "不随群系染色的树叶" },
  { names: ["waterlogged_non_tintable_leaves", "waterlogged_no_tint_leaves", "waterlogged_leaves_no_tint"], blocks: LEAVES_A, property: ["waterlogged", "true"], note: "不染色的含水树叶" },
  { names: ["tintable_leaves"], blocks: LEAVES_B, property: ["waterlogged", "false"], note: "随群系染色的树叶" },
  { names: ["waterlogged_tintable_leaves"], blocks: LEAVES_B, property: ["waterlogged", "true"], note: "染色的含水树叶" },
  { names: ["leaves"], blocks: [...LEAVES_B, ...LEAVES_A], property: ["waterlogged", "false"], note: "全部树叶" },
  { names: ["waterlogged_leaves"], blocks: [...LEAVES_B, ...LEAVES_A], property: ["waterlogged", "true"], note: "全部含水树叶" },
  { names: ["lower_tripwire"], blocks: ["tripwire"], property: ["attached", "true"], note: "贴地的绊线" },
  { names: ["higher_tripwire"], blocks: ["tripwire"], property: ["attached", "false"], note: "悬空的绊线" },
  { names: ["note_block"], blocks: ["note_block"], note: "音符盒" },
  { names: ["brown_mushroom_block"], blocks: ["brown_mushroom_block"], note: "棕色蘑菇方块" },
  { names: ["red_mushroom_block"], blocks: ["red_mushroom_block"], note: "红色蘑菇方块" },
  { names: ["mushroom_stem"], blocks: ["mushroom_stem"], note: "蘑菇柄" },
  { names: ["tripwire"], blocks: ["tripwire"], note: "绊线" },
  { names: ["sugar_cane"], blocks: ["sugar_cane"], note: "甘蔗" },
  { names: ["cactus"], blocks: ["cactus"], note: "仙人掌" },
  { names: ["cave_vines", "cave_vine"], blocks: ["cave_vines"], note: "洞穴藤蔓" },
  { names: ["weeping_vines", "weeping_vine"], blocks: ["weeping_vines"], note: "垂泪藤" },
  { names: ["twisting_vines", "twisting_vine"], blocks: ["twisting_vines"], note: "缠怨藤" },
  { names: ["kelp"], blocks: ["kelp"], note: "海带" },
  { names: ["chorus"], blocks: ["chorus_plant"], note: "紫颂植株" },
  { names: ["pressure_plate"], blocks: ["light_weighted_pressure_plate", "heavy_weighted_pressure_plate"], note: "测重压力板" },
  { names: ["sapling"], blocks: SAPLINGS, note: "树苗" },
  { names: ["mushroom"], blocks: MUSHROOMS, note: "三种蘑菇方块" },
  { names: ["solid"], blocks: [...MUSHROOMS, "note_block"], note: "实心方块 (蘑菇方块 + 音符盒)" },
];

function site(definition: {
  readonly id: string;
  readonly source: { readonly uri: string; readonly idRange: TextRange };
}): UsageSite {
  return { id: definition.id, uri: definition.source.uri, offset: definition.source.idRange.start };
}

function modelDataUsage(index: WorkspaceIndex): ModelDataUsage {
  const byMaterial = new Map<string, Map<number, Map<string, UsageSite>>>();
  const claimsByMaterial = new Map<string, Map<number, Set<string>>>();
  let explicit = 0;
  let itemModel = 0;
  let automatic = 0;
  const seen = new Set<string>();
  for (const item of index.items) {
    if (!item.source.pack.active || seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.customModelData === undefined) {
      if (item.itemModel !== undefined) itemModel += 1;
      else if (item.claimsModelSlot) automatic += 1;
      continue;
    }
    explicit += 1;
    const material = makeIdentifier(item.clientBoundMaterial.toLowerCase(), "minecraft");
    const values = byMaterial.get(material) ?? new Map<number, Map<string, UsageSite>>();
    const users = values.get(item.customModelData) ?? new Map<string, UsageSite>();
    users.set(item.id, site(item));
    values.set(item.customModelData, users);
    byMaterial.set(material, values);
    // 不占用模型槽位的物品是在故意复用别人的模型, 不算冲突
    if (item.claimsModelSlot) {
      const claims = claimsByMaterial.get(material) ?? new Map<number, Set<string>>();
      const owners = claims.get(item.customModelData) ?? new Set<string>();
      owners.add(item.id);
      claims.set(item.customModelData, owners);
      claimsByMaterial.set(material, claims);
    }
  }
  const materials = [...byMaterial].map(([material, values]): ModelDataMaterial => {
    const claims = claimsByMaterial.get(material) ?? new Map<number, Set<string>>();
    const sorted = [...values].sort(([left], [right]) => left - right);
    const numbers = sorted.map(([value]) => value);
    const used = new Set(numbers);
    const min = numbers[0] ?? 0;
    let firstFree = Math.max(1, min);
    while (used.has(firstFree)) firstFree += 1;
    return {
      material,
      count: sorted.reduce((sum, [, users]) => sum + users.size, 0),
      min,
      max: numbers[numbers.length - 1] ?? 0,
      firstFree,
      values: sorted.map(([value, users]) => ({
        value,
        items: [...users.values()],
        conflict: (claims.get(value)?.size ?? 0) > 1,
      })),
      conflicts: sorted.filter(([value]) => (claims.get(value)?.size ?? 0) > 1).length,
    };
  });
  materials.sort(
    (left, right) =>
      right.conflicts - left.conflicts ||
      right.count - left.count ||
      left.material.localeCompare(right.material),
  );
  return {
    explicit,
    itemModel,
    automatic,
    materials,
    conflicts: materials.reduce((sum, material) => sum + material.conflicts, 0),
  };
}

function fontUsage(index: WorkspaceIndex): FontUsage[] {
  const fonts = new Map<
    string,
    {
      readonly codepoints: Map<number, Map<string, UsageSite>>;
      readonly automatic: Map<string, UsageSite>;
    }
  >();
  for (const image of index.images) {
    if (!image.source.pack.active || image.spec.kind !== "bitmap") continue;
    const font = makeIdentifier(image.spec.font.toLowerCase(), "minecraft");
    const entry = fonts.get(font) ?? {
      codepoints: new Map<number, Map<string, UsageSite>>(),
      automatic: new Map<string, UsageSite>(),
    };
    fonts.set(font, entry);
    const owner = site(image);
    let any = false;
    for (const row of image.spec.codepoints)
      for (const codepoint of row) {
        if (codepoint === undefined || codepoint === 0) continue;
        any = true;
        const users = entry.codepoints.get(codepoint) ?? new Map<string, UsageSite>();
        users.set(image.id, owner);
        entry.codepoints.set(codepoint, users);
      }
    if (!any) entry.automatic.set(image.id, owner);
  }
  return [...fonts]
    .map(([font, entry]): FontUsage => {
      const sorted = [...entry.codepoints].sort(([left], [right]) => left - right);
      const ranges: { start: number; end: number; image: UsageSite }[] = [];
      for (const [codepoint, users] of sorted) {
        const owner = [...users.values()][0]!;
        const last = ranges[ranges.length - 1];
        if (last && last.end + 1 === codepoint && last.image.id === owner.id && users.size === 1)
          last.end = codepoint;
        else ranges.push({ start: codepoint, end: codepoint, image: owner });
      }
      return {
        font,
        used: sorted.length,
        min: sorted[0]?.[0] ?? 0,
        max: sorted[sorted.length - 1]?.[0] ?? 0,
        privateUse: sorted.filter(([codepoint]) => codepoint >= 0xe000 && codepoint <= 0xf8ff).length,
        ranges,
        conflicts: sorted
          .filter(([, users]) => users.size > 1)
          .map(([codepoint, users]) => ({ codepoint, images: [...users.values()] })),
        automatic: [...entry.automatic.values()],
      };
    })
    .sort((left, right) => right.used - left.used || left.font.localeCompare(right.font));
}

function normalizeState(value: string): string | undefined {
  const parsed = parseVanillaBlockState(value);
  if (!parsed) return undefined;
  if (parsed.arrangerIndex !== undefined) return `${parsed.id}:${parsed.arrangerIndex}`;
  const properties = [...parsed.properties].sort(([left], [right]) => left.localeCompare(right));
  return properties.length === 0
    ? parsed.id
    : `${parsed.id}[${properties.map(([name, entry]) => `${name}=${entry}`).join(",")}]`;
}

function groupCapacity(spec: GroupSpec, catalog: VanillaBlockStateCatalog | undefined): number | undefined {
  if (!catalog) return undefined;
  let total = 0;
  for (const block of spec.blocks) {
    const properties = catalog.properties(block);
    if (!properties) return undefined;
    let count =
      catalog.stateCount(block) ??
      [...properties.values()].reduce((product, values) => product * Math.max(1, values.length), 1);
    if (spec.property) {
      const values = properties.get(spec.property[0]);
      if (values && values.length > 0) count = Math.floor(count / values.length);
    }
    total += count;
  }
  return total;
}

function blockStateUsage(
  index: WorkspaceIndex,
  catalog: VanillaBlockStateCatalog | undefined,
): BlockStateUsage {
  const groupUsers = new Map<string, Map<string, UsageSite & { count: number }>>();
  const exact = new Map<string, Map<string, UsageSite>>();
  const remodeled = new Set<string>();
  const seen = new Set<string>();
  let total = 0;
  for (const block of index.blocks) {
    if (!block.source.pack.active || seen.has(block.id)) continue;
    seen.add(block.id);
    const owner = site(block);
    // 同一个方块里带相同 id 的 auto_state 共用一个状态
    const shared = new Set<string>();
    const visit = (value: unknown): void => {
      if (isUnknownArray(value)) {
        value.forEach(visit);
        return;
      }
      if (!isRecord(value)) return;
      const auto = value.auto_state ?? value["auto-state"];
      if (auto !== undefined && auto !== null) {
        const type =
          typeof auto === "string"
            ? auto
            : isRecord(auto) && typeof auto.type === "string"
              ? auto.type
              : "solid";
        const spec = AUTO_STATE_GROUP_SPECS.find((entry) =>
          entry.names.includes(type.toLowerCase()),
        );
        const shareId = isRecord(auto) && typeof auto.id === "string" ? auto.id : undefined;
        const shareKey = shareId === undefined ? undefined : `${spec?.names[0] ?? type}\u0000${shareId}`;
        if (spec && (shareKey === undefined || !shared.has(shareKey))) {
          if (shareKey !== undefined) shared.add(shareKey);
          total += 1;
          const users = groupUsers.get(spec.names[0]!) ?? new Map<string, UsageSite & { count: number }>();
          const user = users.get(block.id) ?? { ...owner, count: 0 };
          user.count += 1;
          users.set(block.id, user);
          groupUsers.set(spec.names[0]!, users);
        }
      } else if (typeof value.state === "string") {
        const state = normalizeState(value.state);
        if (state?.startsWith("minecraft:")) {
          const users = exact.get(state) ?? new Map<string, UsageSite>();
          if (!users.has(block.id)) total += 1;
          users.set(block.id, owner);
          exact.set(state, users);
          if (value.model !== undefined || value.models !== undefined) remodeled.add(state);
        }
      }
      for (const [key, entry] of Object.entries(value))
        if (key !== "auto_state" && key !== "auto-state") visit(entry);
    };
    visit(block.raw);
  }
  const exactList = [...exact]
    .map(
      ([state, users]): ExactStateUsage => ({
        state,
        users: [...users.values()],
        remodeled: remodeled.has(state),
      }),
    )
    .sort((left, right) => left.state.localeCompare(right.state));
  return {
    groups: AUTO_STATE_GROUP_SPECS.map((spec): AutoStateUsage => {
      const users = [...(groupUsers.get(spec.names[0]!)?.values() ?? [])].sort(
        (left, right) => right.count - left.count || left.id.localeCompare(right.id),
      );
      const capacity = groupCapacity(spec, catalog);
      return {
        group: spec.names[0]!,
        aliases: spec.names.slice(1),
        blocks: spec.blocks,
        note: spec.note,
        used: users.reduce((sum, user) => sum + user.count, 0),
        ...(capacity === undefined ? {} : { capacity }),
        users,
      };
    }),
    exact: exactList,
    conflicts: exactList.filter((entry) => entry.users.length > 1 && entry.remodeled),
    totalVisualStates: total,
  };
}

export function buildUsageReport(
  index: WorkspaceIndex,
  blockStates?: VanillaBlockStateCatalog,
): UsageReport {
  return {
    modelData: modelDataUsage(index),
    fonts: fontUsage(index),
    blockStates: blockStateUsage(index, blockStates),
  };
}
