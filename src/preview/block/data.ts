import type {
  ConfigurationSource,
  OpaqueIdDefinition,
} from "../../config/model.js";
import type { ItemDefinition } from "../../config/item/model.js";
import type { TextRange } from "../../diagnostics/model.js";
import { makeIdentifier } from "../../util/identifiers.js";
import { isRecord, isUnknownArray } from "../../util/records.js";

import { Messages } from "../../messages.js";
export interface BlockStatePreview {
  readonly blockId: string;
  readonly label: string;
  readonly source: ConfigurationSource;
  readonly anchorRange: TextRange;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly model?: Readonly<Record<string, unknown>>;
  readonly texture?: string;
  readonly material: string;
  readonly referencedItemId?: string;
}

interface BlockCandidate {
  readonly id: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly source: ConfigurationSource;
  readonly prefix: string;
}

function namespaced(value: string, namespace: string): string {
  return makeIdentifier(value.toLowerCase(), namespace);
}

function radians(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? (number * Math.PI) / 180 : 0;
}

type Quaternion = readonly [number, number, number, number];

function axisQuaternion(axis: 0 | 1 | 2, angle: number): Quaternion {
  const half = angle / 2;
  const result: [number, number, number, number] = [0, 0, 0, Math.cos(half)];
  result[axis] = Math.sin(half);
  return result;
}

function multiplyQuaternion(left: Quaternion, right: Quaternion): Quaternion {
  const [ax, ay, az, aw] = left;
  const [bx, by, bz, bw] = right;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/**
 * 原版 Variant: Quadrant.fromXYZAngles(x, y, z) = Z·Y·X (先 X, 再 Y, 最后 Z),
 * 每个角度都是绕轴顺时针, 即右手系里的负角: y=90 把模型北面转向东面。
 * (已用 26.4 客户端 OctahedralGroup.transformation() 实测核对)
 */
function blockRotation(
  x: unknown,
  y: unknown,
  z: unknown,
): Quaternion | undefined {
  const angleX = radians(x);
  const angleY = radians(y);
  const angleZ = radians(z);
  if (angleX === 0 && angleY === 0 && angleZ === 0) return undefined;
  return multiplyQuaternion(
    multiplyQuaternion(axisQuaternion(2, -angleZ), axisQuaternion(1, -angleY)),
    axisQuaternion(0, -angleX),
  );
}

// 与 CE 的 ConfigValue#getAsVector3f 相同: 数字、[n]、[x, y, z]、"n" 或 "x,y,z"
function modelOffset(
  value: unknown,
): readonly [number, number, number] | undefined {
  const parts =
    typeof value === "number"
      ? [value]
      : typeof value === "string"
        ? value.replaceAll("_", "").split(",")
        : isUnknownArray(value)
          ? value
          : [];
  const numbers = parts.map((entry) =>
    typeof entry === "number"
      ? entry
      : typeof entry === "string" && entry.trim() !== ""
        ? Number(entry.trim())
        : Number.NaN,
  );
  if (!numbers.every(Number.isFinite)) return undefined;
  if (numbers.length === 1) {
    const [only] = numbers as [number];
    return only === 0 ? undefined : [only, only, only];
  }
  if (numbers.length !== 3) return undefined;
  const [x, y, z] = numbers as [number, number, number];
  return x === 0 && y === 0 && z === 0 ? undefined : [x, y, z];
}

function rotateVector(
  vector: readonly [number, number, number],
  rotation: Quaternion | undefined,
): [number, number, number] {
  if (rotation === undefined) return [...vector];
  const [qx, qy, qz, qw] = rotation;
  const [vx, vy, vz] = vector;
  // v' = v + 2w(q×v) + 2q×(q×v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  const clean = (value: number): number =>
    Math.abs(value) < 1e-9 ? 0 : Number(value.toFixed(6));
  return [
    clean(vx + qw * tx + (qy * tz - qz * ty)),
    clean(vy + qw * ty + (qz * tx - qx * tz)),
    clean(vz + qw * tz + (qx * ty - qy * tx)),
  ];
}

export function blockModelNode(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof value === "string")
    return { type: "minecraft:model", model: namespaced(value, "minecraft") };
  if (!isRecord(value)) return undefined;
  const rawPath = value.path ?? value.model;
  if (typeof rawPath !== "string") return undefined;
  const rotation = blockRotation(value.x, value.y, value.z);
  // CE 26.11 的 offset 单位是像素, 在 x/y/z 旋转之前作用于模型空间, 所以先换算再随模型一起旋转。
  // 预览场景按 8 像素 = 1 个单位建模 (render/item/preview.ts 的 (v - 8) / 8),
  // 而 transformation.translation 原样作用于场景, 所以这里除以 8 而不是 16
  const offset = modelOffset(value.offset);
  const translation =
    offset === undefined
      ? undefined
      : rotateVector(
          [offset[0] / 8, offset[1] / 8, offset[2] / 8],
          rotation,
        );
  return {
    ...value,
    type: "minecraft:model",
    model: namespaced(rawPath, "minecraft"),
    ...(rotation === undefined && translation === undefined
      ? {}
      : {
          transformation: {
            ...(isRecord(value.transformation) ? value.transformation : {}),
            ...(rotation === undefined ? {} : { left_rotation: rotation }),
            ...(translation === undefined ? {} : { translation }),
          },
        }),
  };
}

// AbstractBlockManager#blockStateVariant: 字符串 model 只有写了 offset 时才读取外观段上的 x/y/z/uvlock/weight
function appearanceModelValue(
  raw: Readonly<Record<string, unknown>>,
  modelValue: unknown,
): unknown {
  if (typeof modelValue !== "string" || raw.offset === undefined)
    return modelValue;
  return {
    path: modelValue,
    x: raw.x,
    y: raw.y,
    z: raw.z,
    offset: raw.offset,
  };
}

function previewFromState(
  candidate: BlockCandidate,
  label: string,
  raw: Readonly<Record<string, unknown>>,
  path: string,
): BlockStatePreview {
  const rawEntityRenderer =
    raw.entity_renderer ??
    raw["entity-renderer"] ??
    raw.entity_render ??
    raw["entity-render"];
  const entityRenderer = isRecord(rawEntityRenderer)
    ? rawEntityRenderer
    : isUnknownArray(rawEntityRenderer)
      ? rawEntityRenderer.find(isRecord)
      : undefined;
  const referencedItemId =
    typeof entityRenderer?.item === "string"
      ? namespaced(entityRenderer.item, candidate.source.pack.namespace)
      : undefined;
  const modelValue = raw.model ?? raw.models;
  const model = blockModelNode(
    isUnknownArray(modelValue)
      ? modelValue[0]
      : appearanceModelValue(raw, modelValue),
  );
  const textureValue = raw.texture ?? raw.textures;
  const rawTexture =
    typeof textureValue === "string"
      ? textureValue
      : isUnknownArray(textureValue)
        ? textureValue.find(
            (entry): entry is string => typeof entry === "string",
          )
        : undefined;
  const texture =
    rawTexture === undefined
      ? undefined
      : namespaced(
          rawTexture.startsWith("^") ? rawTexture.slice(1) : rawTexture,
          "minecraft",
        );
  return {
    blockId: candidate.id,
    label,
    source: candidate.source,
    anchorRange:
      candidate.source.kind === "factory"
        ? candidate.source.idRange
        : (candidate.source.fieldKeyRanges.get(
            candidate.prefix ? `${candidate.prefix}.${path}` : path,
          ) ??
          candidate.source.fieldValueRanges.get(
            candidate.prefix ? `${candidate.prefix}.${path}` : path,
          ) ??
          candidate.source.idRange),
    raw,
    ...(model === undefined ? {} : { model }),
    ...(texture === undefined ? {} : { texture }),
    material:
      typeof raw.state === "string"
        ? namespaced(
            raw.state.slice(
              0,
              raw.state.indexOf("[") < 0 ? undefined : raw.state.indexOf("["),
            ),
            "minecraft",
          )
        : "minecraft:stone",
    ...(referencedItemId === undefined ? {} : { referencedItemId }),
  };
}

function previewsForCandidate(candidate: BlockCandidate): BlockStatePreview[] {
  const result: BlockStatePreview[] = [];
  const stateKey = isRecord(candidate.raw.state)
    ? "state"
    : isRecord(candidate.raw.states)
      ? "states"
      : undefined;
  if (!stateKey) return result;
  const state = candidate.raw[stateKey] as Readonly<Record<string, unknown>>;
  const appearanceKey = isRecord(state.appearance)
    ? "appearance"
    : isRecord(state.appearances)
      ? "appearances"
      : undefined;
  if (appearanceKey) {
    const appearances = state[appearanceKey] as Readonly<
      Record<string, unknown>
    >;
    for (const [name, value] of Object.entries(appearances)) {
      if (isRecord(value))
        result.push(
          previewFromState(
            candidate,
            name,
            value,
            `${stateKey}.${appearanceKey}.${name}`,
          ),
        );
    }
  } else {
    result.push(
      previewFromState(
        candidate,
        Messages.src.preview.block.data.text0001,
        state,
        stateKey,
      ),
    );
  }
  return result;
}

function inlineBlockCandidates(
  items: readonly ItemDefinition[],
): BlockCandidate[] {
  const result: BlockCandidate[] = [];
  for (const item of items) {
    for (const [field, value] of [
      ["behavior", item.raw.behavior],
      ["behaviors", item.raw.behaviors],
    ] as const) {
      (isUnknownArray(value) ? value : [value]).forEach((behavior, index) => {
        if (
          !isRecord(behavior) ||
          typeof behavior.type !== "string" ||
          !behavior.type
            .slice(behavior.type.indexOf(":") + 1)
            .toLowerCase()
            .endsWith("block_item") ||
          !isRecord(behavior.block)
        )
          return;
        result.push({
          id: item.id,
          raw: behavior.block,
          source: item.source,
          prefix: isUnknownArray(value)
            ? `${field}.${index}.block`
            : `${field}.block`,
        });
      });
    }
  }
  return result;
}

export function blockStatePreviews(
  blocks: readonly OpaqueIdDefinition[],
  items: readonly ItemDefinition[],
): readonly BlockStatePreview[] {
  const indexedRaw = new Set(
    blocks
      .filter((block) => block.kind === "block" && isRecord(block.raw))
      .map((block) => block.raw),
  );
  const candidates: BlockCandidate[] = blocks
    .filter((block) => block.kind === "block" && isRecord(block.raw))
    .map((block) => ({
      id: block.id,
      raw: block.raw,
      source: block.source,
      prefix: "",
    }));
  candidates.push(
    ...inlineBlockCandidates(items).filter(
      (candidate) => !indexedRaw.has(candidate.raw),
    ),
  );
  return candidates.flatMap(previewsForCandidate);
}

export function previewItemForBlockState(
  preview: BlockStatePreview,
  items: readonly ItemDefinition[] = [],
): ItemDefinition {
  const referenced = preview.referencedItemId
    ? (items.find(
        (item) =>
          item.id === preview.referencedItemId && item.source.pack.active,
      ) ?? items.find((item) => item.id === preview.referencedItemId))
    : undefined;
  if (referenced)
    return {
      ...referenced,
      id: preview.blockId,
      namespace: preview.blockId.slice(0, preview.blockId.indexOf(":")),
      value: preview.blockId.slice(preview.blockId.indexOf(":") + 1),
      source: preview.source,
      clientBoundModel: true,
    };

  const separator = preview.blockId.indexOf(":");
  const namespace =
    separator < 0
      ? preview.source.pack.namespace
      : preview.blockId.slice(0, separator);
  const value =
    separator < 0 ? preview.blockId : preview.blockId.slice(separator + 1);
  const raw: Readonly<Record<string, unknown>> =
    preview.model !== undefined
      ? { model: preview.model }
      : preview.texture !== undefined
        ? { texture: preview.texture }
        : {};
  return {
    id: preview.blockId,
    namespace,
    value,
    source: preview.source,
    raw,
    material: preview.material,
    clientBoundMaterial: preview.material,
    clientBoundModel: true,
    ...(preview.model === undefined ? {} : { model: preview.model }),
    textures: preview.texture === undefined ? [] : [preview.texture],
    data: {},
    clientBoundData: {},
    behaviors: [],
    claimsModelSlot:
      preview.model !== undefined || preview.texture !== undefined,
  };
}
