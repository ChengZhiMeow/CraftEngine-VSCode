import { makeIdentifier } from "../util/identifiers.js";
import { isRecord, isUnknownArray } from "../util/records.js";

function selectedValue(
  value: Readonly<Record<string, unknown>>,
  names: readonly string[],
): unknown {
  for (const name of names) {
    if (Object.hasOwn(value, name) && value[name] !== null) return value[name];
  }
  return undefined;
}

export function generatedModelFromTextures(
  textures: unknown,
): Readonly<Record<string, unknown>> {
  if (isRecord(textures)) return { textures };
  if (!isUnknownArray(textures)) return { textures: { layer0: textures } };

  return {
    textures: Object.fromEntries(
      textures.map((texture, index) => [`layer${index}`, texture]),
    ),
  };
}

// 与 CraftEngine 的 SimplifiedBlockModelReader 一致: 方块的 texture(s) 简写按贴图数量套父模型,
// 再按 TextureSlotAssigner 的规则把贴图分到各个面. 以前这里套的是物品的 layer0 写法,
// 生成的模型没有 parent, 物品预览会报 "没有 elements 且没有 parent", 图标也画不出来.
const SIMPLIFIED_BLOCK_MODELS: Readonly<
  Record<number, { readonly parent: string; readonly slots: readonly string[] }>
> = {
  1: { parent: "minecraft:block/cube_all", slots: ["all"] },
  2: { parent: "minecraft:block/cube_column", slots: ["end", "side"] },
  3: {
    parent: "minecraft:block/cube_bottom_top",
    slots: ["bottom", "side", "top"],
  },
  4: {
    parent: "minecraft:block/orientable",
    slots: ["bottom", "front", "side", "top"],
  },
};
const CUBE_BLOCK_MODEL = {
  parent: "minecraft:block/cube",
  slots: ["down", "up", "north", "south", "west", "east"],
} as const;

function minimalIdentifier(identifier: string): string {
  return identifier.startsWith("minecraft:")
    ? identifier.slice("minecraft:".length)
    : identifier;
}

function textureFeature(identifier: string): string {
  const value = identifier.slice(identifier.indexOf(":") + 1);
  return value.slice(value.lastIndexOf("/") + 1);
}

function assignTextureSlots(
  textures: readonly string[],
  slots: readonly string[],
): Record<string, string> {
  const features = textures.map(textureFeature);
  const used = textures.map(() => false);
  const filled = new Set<string>();
  const result: Record<string, string> = {};
  const pass = (matches: (feature: string, slot: string) => boolean): void => {
    for (let index = 0; index < textures.length; index++) {
      if (used[index]) continue;
      for (const slot of slots) {
        if (filled.has(slot) || !matches(features[index]!, slot)) continue;
        result[slot] = minimalIdentifier(textures[index]!);
        used[index] = true;
        filled.add(slot);
        break;
      }
    }
  };
  pass((feature, slot) => feature === slot || feature.endsWith(`_${slot}`));
  pass((feature, slot) => feature.includes(slot));
  let slotIndex = 0;
  for (let index = 0; index < textures.length; index++) {
    if (used[index]) continue;
    while (slotIndex < slots.length && filled.has(slots[slotIndex]!))
      slotIndex++;
    if (slotIndex >= slots.length) break;
    const slot = slots[slotIndex]!;
    result[slot] = minimalIdentifier(textures[index]!);
    used[index] = true;
    filled.add(slot);
    slotIndex++;
  }
  return result;
}

export function generatedBlockModelFromTextures(
  textures: unknown,
): Readonly<Record<string, unknown>> | undefined {
  const values = typeof textures === "string" ? [textures] : textures;
  if (!isUnknownArray(values)) return undefined;
  const keys: string[] = [];
  let particle: string | undefined;
  for (const value of values) {
    if (typeof value !== "string") return undefined;
    const particleTexture = value.startsWith("^");
    const key = makeIdentifier(
      (particleTexture ? value.slice(1) : value)
        .replaceAll("\\", "/")
        .toLowerCase(),
      "minecraft",
    );
    keys.push(key);
    if (particleTexture) particle = key;
  }
  if (keys.length === 0) return undefined;
  const reader = SIMPLIFIED_BLOCK_MODELS[keys.length] ?? CUBE_BLOCK_MODEL;
  const assignment = assignTextureSlots(keys, reader.slots);
  if (reader === CUBE_BLOCK_MODEL && keys.length === 5) {
    // CubeFiveTexturesBlockModelReader: 原版 cube 模型里 west 与 east 共用一张贴图
    if (assignment.east === undefined && assignment.west !== undefined)
      assignment.east = assignment.west;
    if (assignment.west === undefined && assignment.east !== undefined)
      assignment.west = assignment.east;
  }
  if (particle) assignment.particle = minimalIdentifier(particle);
  return { parent: reader.parent, textures: assignment };
}

export function collectBlockGeneratedModels(
  raw: Readonly<Record<string, unknown>>,
  generatedModels: Map<string, unknown>,
): void {
  const state = selectedValue(raw, ["state", "states"]);
  if (!isRecord(state)) return;

  // 只解析 CE 会注册模型的 state 和 appearance 路径, 其他插件数据不能展开
  const appearances = selectedValue(state, ["appearance", "appearances"]);
  const visuals = isRecord(appearances) ? Object.values(appearances) : [state];

  for (const visual of visuals) {
    if (!isRecord(visual) || visual.transparent === true) continue;

    const textures = selectedValue(visual, ["texture", "textures"]);
    const models = selectedValue(visual, ["model", "models"]);

    if (textures !== undefined) {
      const texturePaths =
        typeof textures === "string"
          ? [textures]
          : isUnknownArray(textures)
            ? textures.filter(
                (entry): entry is string => typeof entry === "string",
              )
            : [];
      const rawPath =
        typeof models === "string"
          ? models
          : texturePaths.length === 1
            ? texturePaths[0]!.replace(/^\^/u, "")
            : undefined;

      const generation = generatedBlockModelFromTextures(textures);
      if (rawPath && generation)
        generatedModels.set(makeIdentifier(rawPath, "minecraft"), generation);
      continue;
    }

    for (const model of isUnknownArray(models) ? models : [models]) {
      if (!isRecord(model) || Object.hasOwn(model, "type")) continue;

      const modelTextures = selectedValue(model, ["texture", "textures"]);
      const texturePaths =
        typeof modelTextures === "string"
          ? [modelTextures]
          : isUnknownArray(modelTextures)
            ? modelTextures.filter(
                (entry): entry is string => typeof entry === "string",
              )
            : [];
      const rawPath =
        (typeof model.path === "string"
          ? model.path
          : typeof model.model === "string"
            ? model.model
            : undefined) ??
        (texturePaths.length === 1
          ? texturePaths[0]!.replace(/^\^/u, "")
          : undefined);
      const generation = isRecord(model.generation)
        ? model.generation
        : modelTextures === undefined
          ? undefined
          : generatedBlockModelFromTextures(modelTextures);

      if (rawPath && generation) {
        generatedModels.set(makeIdentifier(rawPath, "minecraft"), generation);
      }
    }
  }
}
