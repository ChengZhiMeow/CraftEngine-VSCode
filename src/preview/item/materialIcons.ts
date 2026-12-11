import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { PNG } from "pngjs";
import * as vscode from "vscode";

import type { BlockDefinition } from "../../config/block/model.js";
import type { ItemDefinition } from "../../config/item/model.js";
import { collectBlockGeneratedModels } from "../../resources/blockGeneration.js";
import { collectItemGeneratedModels } from "../../resources/item.js";
import type { VanillaAssetStore } from "../../minecraft/assets/store.js";
import type {
  ResourceFile,
  ResourceFileCatalog,
  ResourceFileKind,
} from "../../resources/model.js";
import { makeIdentifier } from "../../util/identifiers.js";
import { canonicalPath } from "../../util/paths.js";
import { Messages } from "../../messages.js";
import { isRecord, isUnknownArray } from "../../util/records.js";
import { PLAYER_SKIN_PNG } from "../shared/playerSkin.js";

const ICON_SIZE = 32;
const ICON_RENDERER_REVISION = "9";
// 资源纪元只在本次会话内有意义, 磁盘上的工作区图标按会话区分
const ICON_SESSION = `${process.pid}:${Date.now()}`;

type Vector3 = [number, number, number];
type Vector2 = [number, number];

interface ModelLayer {
  readonly model: string;
  readonly tints: readonly unknown[];
  readonly special?: Readonly<Record<string, unknown>>;
  /** 先应用内层变换再应用外层变换, 反过来会改变模型位置 */
  readonly transformations: readonly unknown[];
}

interface WorkspaceIconSource {
  readonly key: string;
  readonly item: ItemDefinition;
  readonly resources: ResourceFileCatalog;
  // CraftEngine 由方块 state 的 texture(s) / model.generation 生成、磁盘上不存在的模型
  readonly generatedModels?: ReadonlyMap<string, unknown>;
}

export type IconPriority = "normal" | "background";

interface RasterJob {
  readonly key: string;
  readonly job: () => Promise<unknown>;
  priority: IconPriority;
  readonly promise: Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

// item_model 指向 minecraft:air 时游戏里不渲染任何东西
function rendersNothing(item: ItemDefinition): boolean {
  return (
    item.model === undefined &&
    item.legacyModel === undefined &&
    item.textures.length === 0 &&
    item.itemModel !== undefined &&
    makeIdentifier(item.itemModel, "minecraft") === "minecraft:air"
  );
}

function generatedModelSource(
  generatedModels: ReadonlyMap<string, unknown> | undefined,
): { readonly generatedModels?: ReadonlyMap<string, unknown> } {
  return generatedModels ? { generatedModels } : {};
}

interface MergedModel {
  readonly id: string;
  readonly textures: Readonly<Record<string, string>>;
  readonly display: Readonly<Record<string, unknown>>;
  readonly elements?: readonly unknown[];
  readonly generated: boolean;
  readonly guiLight: string;
}

interface ProjectedVertex {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly u: number;
  readonly v: number;
}

function modelType(value: unknown): string {
  if (!isRecord(value) || typeof value.type !== "string") return "";
  const separator = value.type.indexOf(":");
  return separator < 0 ? value.type : value.type.slice(separator + 1);
}

function defaultLayers(
  value: unknown,
  outerTransformations: readonly unknown[] = [],
): ModelLayer[] {
  if (isUnknownArray(value))
    return value.flatMap((entry) => defaultLayers(entry, outerTransformations));
  if (typeof value === "string")
    return [{ model: value, tints: [], transformations: outerTransformations }];
  if (!isRecord(value)) return [];
  const transformations =
    value.transformation === undefined
      ? outerTransformations
      : [value.transformation, ...outerTransformations];
  const type = modelType(value);
  switch (type) {
    case "model": {
      const model = value.model ?? value.path;
      return typeof model === "string"
        ? [
            {
              model,
              tints: isUnknownArray(value.tints) ? value.tints : [],
              transformations,
            },
          ]
        : [];
    }
    case "special": {
      const model = value.base ?? value.path;
      return typeof model === "string"
        ? [
            {
              model,
              tints: [],
              transformations,
              ...(isRecord(value.model) ? { special: value.model } : {}),
            },
          ]
        : [];
    }
    case "condition":
      return defaultLayers(
        value.on_false ??
          value["on-false"] ??
          value.on_true ??
          value["on-true"],
        transformations,
      );
    case "range_dispatch":
      return defaultLayers(
        value.fallback ??
          (isUnknownArray(value.entries) && isRecord(value.entries[0])
            ? value.entries[0].model
            : undefined),
        transformations,
      );
    case "select": {
      if (
        String(value.property).endsWith("display_context") &&
        isUnknownArray(value.cases)
      ) {
        const selected = value.cases.find(
          (entry) =>
            isRecord(entry) &&
            (entry.when === "gui" ||
              (isUnknownArray(entry.when) && entry.when.includes("gui"))),
        );
        if (isRecord(selected))
          return defaultLayers(selected.model, transformations);
      }
      return defaultLayers(
        value.fallback ??
          (isUnknownArray(value.cases) && isRecord(value.cases[0])
            ? value.cases[0].model
            : undefined),
        transformations,
      );
    }
    case "composite": {
      const models = isUnknownArray(value.models)
        ? value.models
        : [value.models];
      return models.flatMap((entry) => defaultLayers(entry, transformations));
    }
    default:
      return [];
  }
}

function resolveTextureReference(
  textures: Readonly<Record<string, string>>,
  value: string,
): string | undefined {
  let current =
    !value.startsWith("#") && Object.hasOwn(textures, value)
      ? `#${value}`
      : value;
  const visited = new Set<string>();
  while (current.startsWith("#")) {
    const key = current.slice(1);
    if (visited.has(key)) return undefined;
    visited.add(key);
    const next = textures[key];
    if (!next) return undefined;
    current = next;
  }
  return current;
}

function vector(value: unknown, fallback: Vector3): Vector3 {
  return isUnknownArray(value) && value.length >= 3
    ? [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0]
    : fallback;
}

function rotateX([x, y, z]: Vector3, angle: number): Vector3 {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x, y * cosine - z * sine, y * sine + z * cosine];
}

function rotateY([x, y, z]: Vector3, angle: number): Vector3 {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x * cosine + z * sine, y, -x * sine + z * cosine];
}

function rotateZ([x, y, z]: Vector3, angle: number): Vector3 {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x * cosine - y * sine, x * sine + y * cosine, z];
}

// ItemTransform.apply: Quaternionf.rotationXYZ, 即先绕 Z, 再 Y, 最后 X
function rotateEuler(vectorValue: Vector3, degrees: Vector3): Vector3 {
  const radians: Vector3 = [
    (degrees[0] * Math.PI) / 180,
    (degrees[1] * Math.PI) / 180,
    (degrees[2] * Math.PI) / 180,
  ];
  return rotateX(
    rotateY(rotateZ(vectorValue, radians[2]), radians[1]),
    radians[0],
  );
}

// CuboidRotation 的旋转: Matrix4f.rotationZYX, 即先绕 X, 再 Y, 最后 Z
function rotateCuboid(vectorValue: Vector3, radians: Vector3): Vector3 {
  return rotateZ(
    rotateY(rotateX(vectorValue, radians[0]), radians[1]),
    radians[2],
  );
}

// 旧写法 {origin, axis, angle} (axis 不区分大小写) 或 26.x 欧拉写法 {origin, x, y, z};
// rescale 的逐轴系数是 1 / max(|R·单位轴| 的分量), 在旋转之前作用
function rotateElement(point: Vector3, rotation: unknown): Vector3 {
  if (!isRecord(rotation)) return point;
  const origin = vector(rotation.origin, [8, 8, 8]);
  const relative: Vector3 = [
    point[0] - origin[0],
    point[1] - origin[1],
    point[2] - origin[2],
  ];
  const radians = (value: unknown): number =>
    ((Number(value) || 0) * Math.PI) / 180;
  let angles: Vector3;
  if (rotation.axis !== undefined || rotation.angle !== undefined) {
    const axis =
      typeof rotation.axis === "string" ? rotation.axis.toLowerCase() : "";
    const angle = radians(rotation.angle);
    angles = [
      axis === "x" ? angle : 0,
      axis === "y" ? angle : 0,
      axis === "z" ? angle : 0,
    ];
  } else angles = [radians(rotation.x), radians(rotation.y), radians(rotation.z)];
  if (angles.every((angle) => angle === 0)) return point;
  let scaled = relative;
  if (rotation.rescale === true) {
    const factor = (unit: Vector3): number => {
      const largest = Math.max(...rotateCuboid(unit, angles).map(Math.abs));
      return largest > 1e-6 ? 1 / largest : 1;
    };
    scaled = [
      relative[0] * factor([1, 0, 0]),
      relative[1] * factor([0, 1, 0]),
      relative[2] * factor([0, 0, 1]),
    ];
  }
  const rotated = rotateCuboid(scaled, angles);
  return [
    rotated[0] + origin[0],
    rotated[1] + origin[1],
    rotated[2] + origin[2],
  ];
}

function transformForGui(point: Vector3, transform: unknown): Vector3 {
  const normalized: Vector3 = [
    (point[0] - 8) / 8,
    (point[1] - 8) / 8,
    (point[2] - 8) / 8,
  ];
  if (!isRecord(transform)) return normalized;
  const scale = vector(transform.scale, [1, 1, 1]);
  const scaled: Vector3 = [
    normalized[0] * scale[0],
    normalized[1] * scale[1],
    normalized[2] * scale[2],
  ];
  const rotated = rotateEuler(scaled, vector(transform.rotation, [0, 0, 0]));
  const translation = vector(transform.translation, [0, 0, 0]);
  return [
    rotated[0] + translation[0] / 8,
    rotated[1] + translation[1] / 8,
    rotated[2] + translation[2] / 8,
  ];
}

function rotateQuaternion([x, y, z]: Vector3, value: unknown): Vector3 {
  if (!isUnknownArray(value) || value.length < 4) return [x, y, z];
  const qx = Number(value[0]) || 0;
  const qy = Number(value[1]) || 0;
  const qz = Number(value[2]) || 0;
  const qw = Number(value[3]) || 0;
  const length = Math.hypot(qx, qy, qz, qw);
  if (length < 0.000001) return [x, y, z];
  const nx = qx / length;
  const ny = qy / length;
  const nz = qz / length;
  const nw = qw / length;
  const tx = 2 * (ny * z - nz * y);
  const ty = 2 * (nz * x - nx * z);
  const tz = 2 * (nx * y - ny * x);
  return [
    x + nw * tx + (ny * tz - nz * ty),
    y + nw * ty + (nz * tx - nx * tz),
    z + nw * tz + (nx * ty - ny * tx),
  ];
}

/** 先平移, 再左旋转, 再缩放, 最后右旋转 */
function transformSpecialPoint(
  point: Vector3,
  transformation: unknown,
): Vector3 {
  if (isUnknownArray(transformation) && transformation.length === 16) {
    const matrix = transformation.map(Number);
    const x = point[0] / 16;
    const y = point[1] / 16;
    const z = point[2] / 16;
    return [
      ((matrix[0] ?? 1) * x +
        (matrix[1] ?? 0) * y +
        (matrix[2] ?? 0) * z +
        (matrix[3] ?? 0)) *
        16,
      ((matrix[4] ?? 0) * x +
        (matrix[5] ?? 1) * y +
        (matrix[6] ?? 0) * z +
        (matrix[7] ?? 0)) *
        16,
      ((matrix[8] ?? 0) * x +
        (matrix[9] ?? 0) * y +
        (matrix[10] ?? 1) * z +
        (matrix[11] ?? 0)) *
        16,
    ];
  }
  if (!isRecord(transformation)) return point;
  let transformed: Vector3 = [point[0] / 16, point[1] / 16, point[2] / 16];
  transformed = rotateQuaternion(
    transformed,
    transformation.right_rotation ?? transformation["right-rotation"],
  );
  const scale = vector(transformation.scale, [1, 1, 1]);
  transformed = [
    transformed[0] * scale[0],
    transformed[1] * scale[1],
    transformed[2] * scale[2],
  ];
  transformed = rotateQuaternion(
    transformed,
    transformation.left_rotation ?? transformation["left-rotation"],
  );
  const translation = vector(transformation.translation, [0, 0, 0]);
  return [
    (transformed[0] + translation[0]) * 16,
    (transformed[1] + translation[1]) * 16,
    (transformed[2] + translation[2]) * 16,
  ];
}

function transformLayerPoint(
  point: Vector3,
  transformations: readonly unknown[],
): Vector3 {
  let transformed = point;
  for (const transformation of transformations)
    transformed = transformSpecialPoint(transformed, transformation);
  return transformed;
}

// FaceBakery.defaultFaceUV
function defaultUv(
  direction: string,
  from: Vector3,
  to: Vector3,
): [number, number, number, number] {
  switch (direction) {
    case "down":
      return [from[0], 16 - to[2], to[0], 16 - from[2]];
    case "up":
      return [from[0], from[2], to[0], to[2]];
    case "south":
      return [from[0], 16 - to[1], to[0], 16 - from[1]];
    case "west":
      return [from[2], 16 - to[1], to[2], 16 - from[1]];
    case "east":
      return [16 - to[2], 16 - to[1], 16 - from[2], 16 - from[1]];
    default:
      return [16 - to[0], 16 - to[1], 16 - from[0], 16 - from[1]];
  }
}

function faceVertices(
  direction: string,
  from: Vector3,
  to: Vector3,
): Vector3[] {
  const [x0, y0, z0] = from;
  const [x1, y1, z1] = to;
  // 顶点顺序要和游戏生成方块面时一致, 否则方块面会镜像
  if (direction === "down")
    return [
      [x0, y0, z1],
      [x0, y0, z0],
      [x1, y0, z0],
      [x1, y0, z1],
    ];
  if (direction === "up")
    return [
      [x0, y1, z0],
      [x0, y1, z1],
      [x1, y1, z1],
      [x1, y1, z0],
    ];
  if (direction === "north")
    return [
      [x1, y1, z0],
      [x1, y0, z0],
      [x0, y0, z0],
      [x0, y1, z0],
    ];
  if (direction === "south")
    return [
      [x0, y1, z1],
      [x0, y0, z1],
      [x1, y0, z1],
      [x1, y1, z1],
    ];
  if (direction === "west")
    return [
      [x0, y1, z0],
      [x0, y0, z0],
      [x0, y0, z1],
      [x0, y1, z1],
    ];
  return [
    [x1, y1, z1],
    [x1, y0, z1],
    [x1, y0, z0],
    [x1, y1, z0],
  ];
}

function rotatedUv(uv: readonly number[], rotation: unknown): Vector2[] {
  const [u0 = 0, v0 = 0, u1 = 16, v1 = 16] = uv.map(Number);
  // 贴图四角按左上 左下 右下 右上排列, 采样从左下开始所以纵向坐标要反转
  const values: Vector2[] = [
    [u0, 16 - v0],
    [u0, 16 - v1],
    [u1, 16 - v1],
    [u1, 16 - v0],
  ];
  const turns = ((((Number(rotation) || 0) / 90) % 4) + 4) % 4;
  return values.map((_, index) => {
    const selected = values[(index + turns) % 4] ?? values[0]!;
    return [selected[0] / 16, selected[1] / 16];
  });
}

function tintColor(tint: unknown): number {
  if (!isRecord(tint)) return 0xffffff;
  const type = modelType(tint);
  const candidate = type === "constant" ? tint.value : tint.default;
  if (typeof candidate === "number") return candidate & 0xffffff;
  if (isUnknownArray(candidate) && candidate.length >= 3) {
    const multiplier = candidate.some((entry) => Number(entry) > 1) ? 1 : 255;
    return (
      ((Math.round(Number(candidate[0]) * multiplier) & 0xff) << 16) |
      ((Math.round(Number(candidate[1]) * multiplier) & 0xff) << 8) |
      (Math.round(Number(candidate[2]) * multiplier) & 0xff)
    );
  }
  if (type === "grass") return 0x7cbd6b;
  if (type === "potion") return 0x385dc6;
  if (type === "firework") return 0xb030d0;
  return 0xffffff;
}

function dyeColor(value: unknown): number {
  const colors: Readonly<Record<string, number>> = {
    white: 0xf9fffe,
    orange: 0xf9801d,
    magenta: 0xc74ebd,
    light_blue: 0x3ab3da,
    yellow: 0xfed83d,
    lime: 0x80c71f,
    pink: 0xf38baa,
    gray: 0x474f52,
    light_gray: 0x9d9d97,
    cyan: 0x169c9c,
    purple: 0x8932b8,
    blue: 0x3c44aa,
    brown: 0x835432,
    green: 0x5e7c16,
    red: 0xb02e26,
    black: 0x1d1d21,
  };
  return typeof value === "string" ? (colors[value] ?? 0xffffff) : 0xffffff;
}

function multiplyColor(
  red: number,
  green: number,
  blue: number,
  tint: number,
  shade = 1,
): [number, number, number] {
  return [
    Math.round(((red * ((tint >> 16) & 0xff)) / 255) * shade),
    Math.round(((green * ((tint >> 8) & 0xff)) / 255) * shade),
    Math.round(((blue * (tint & 0xff)) / 255) * shade),
  ];
}

const DIRECTION_VECTORS: Readonly<Record<string, Vector3>> = {
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
};

function faceNormal(points: readonly Vector3[]): Vector3 {
  const [a, b, c] = points;
  if (!a || !b || !c) return [0, 0, 0];
  const u: Vector3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v: Vector3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
}

function dominantDirection([x, y, z]: Vector3): string {
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);
  if (ay >= ax && ay >= az) return y >= 0 ? "up" : "down";
  if (ax >= az) return x >= 0 ? "east" : "west";
  return z >= 0 ? "south" : "north";
}

// 物品在 GUI 中开启背面剔除, 明暗按变换后的实际朝向计算 (潜影盒等翻转过的模型顶面要亮);
// 返回 undefined 表示这个面背对镜头, 不画
function faceShade(
  raw: readonly Vector3[],
  local: readonly Vector3[],
  gui: readonly Vector3[],
  direction: string,
  guiLight: string,
  shadeOverride?: string,
): number | undefined {
  const expected = DIRECTION_VECTORS[direction];
  const rawNormal = faceNormal(raw);
  const sign =
    expected &&
    rawNormal[0] * expected[0] + rawNormal[1] * expected[1] + rawNormal[2] * expected[2] < 0
      ? -1
      : 1;
  const viewNormal = faceNormal(gui);
  if (viewNormal[2] * sign < -1e-9) return undefined;
  if (shadeOverride) return shadeFor(shadeOverride, guiLight);
  const localNormal = faceNormal(local);
  if (localNormal.every((value) => Math.abs(value) < 1e-12))
    return shadeFor(direction, guiLight);
  return shadeFor(
    dominantDirection([
      localNormal[0] * sign,
      localNormal[1] * sign,
      localNormal[2] * sign,
    ]),
    guiLight,
  );
}

function shadeFor(direction: string, guiLight: string): number {
  if (guiLight === "front") return 1;
  if (direction === "up") return 1;
  if (direction === "down") return 0.5;
  if (direction === "north" || direction === "south") return 0.8;
  return 0.6;
}

function blendPixel(
  target: PNG,
  x: number,
  y: number,
  color: readonly number[],
): void {
  const offset = (y * target.width + x) * 4;
  const sourceAlpha = (color[3] ?? 255) / 255;
  if (sourceAlpha <= 0) return;
  const targetAlpha = (target.data[offset + 3] ?? 0) / 255;
  const outputAlpha = sourceAlpha + targetAlpha * (1 - sourceAlpha);
  if (outputAlpha <= 0) return;
  for (let channel = 0; channel < 3; channel += 1) {
    target.data[offset + channel] = Math.round(
      ((color[channel] ?? 0) * sourceAlpha +
        (target.data[offset + channel] ?? 0) *
          targetAlpha *
          (1 - sourceAlpha)) /
        outputAlpha,
    );
  }
  target.data[offset + 3] = Math.round(outputAlpha * 255);
}

function sampleTexture(
  texture: PNG,
  u: number,
  v: number,
): [number, number, number, number] {
  const frameHeight = Math.min(texture.width, texture.height);
  const normalizedU = ((u % 1) + 1) % 1;
  const normalizedV = ((v % 1) + 1) % 1;
  const x = Math.min(
    texture.width - 1,
    Math.floor(normalizedU * texture.width),
  );
  const y = Math.min(
    frameHeight - 1,
    Math.floor((1 - normalizedV) * frameHeight),
  );
  const offset = (y * texture.width + x) * 4;
  return [
    texture.data[offset] ?? 0,
    texture.data[offset + 1] ?? 0,
    texture.data[offset + 2] ?? 0,
    texture.data[offset + 3] ?? 0,
  ];
}

function triangleArea(
  first: ProjectedVertex,
  second: ProjectedVertex,
  third: ProjectedVertex,
): number {
  return (
    (second.x - first.x) * (third.y - first.y) -
    (second.y - first.y) * (third.x - first.x)
  );
}

function drawTriangle(
  target: PNG,
  depth: Float64Array,
  texture: PNG,
  vertices: readonly [ProjectedVertex, ProjectedVertex, ProjectedVertex],
  tint: number,
  shade: number,
): void {
  const [first, second, third] = vertices;
  const area = triangleArea(first, second, third);
  if (Math.abs(area) < 0.00001) return;
  const minimumX = Math.max(
    0,
    Math.floor(Math.min(first.x, second.x, third.x)),
  );
  const maximumX = Math.min(
    target.width - 1,
    Math.ceil(Math.max(first.x, second.x, third.x)),
  );
  const minimumY = Math.max(
    0,
    Math.floor(Math.min(first.y, second.y, third.y)),
  );
  const maximumY = Math.min(
    target.height - 1,
    Math.ceil(Math.max(first.y, second.y, third.y)),
  );
  for (let y = minimumY; y <= maximumY; y += 1)
    for (let x = minimumX; x <= maximumX; x += 1) {
      const point = { x: x + 0.5, y: y + 0.5, z: 0, u: 0, v: 0 };
      const firstWeight = triangleArea(second, third, point) / area;
      const secondWeight = triangleArea(third, first, point) / area;
      const thirdWeight = 1 - firstWeight - secondWeight;
      if (
        firstWeight < -0.0001 ||
        secondWeight < -0.0001 ||
        thirdWeight < -0.0001
      )
        continue;
      const z =
        first.z * firstWeight + second.z * secondWeight + third.z * thirdWeight;
      const depthOffset = y * target.width + x;
      if (z < (depth[depthOffset] ?? Number.NEGATIVE_INFINITY) - 0.00001)
        continue;
      const u =
        first.u * firstWeight + second.u * secondWeight + third.u * thirdWeight;
      const v =
        first.v * firstWeight + second.v * secondWeight + third.v * thirdWeight;
      const sampled = sampleTexture(texture, u, v);
      if (sampled[3] === 0) continue;
      const color = multiplyColor(
        sampled[0],
        sampled[1],
        sampled[2],
        tint,
        shade,
      );
      blendPixel(target, x, y, [...color, sampled[3]]);
      depth[depthOffset] = z;
    }
}

function drawFlatLayer(target: PNG, texture: PNG, tint: number): void {
  const frameHeight = Math.min(texture.width, texture.height);
  for (let y = 0; y < target.height; y += 1)
    for (let x = 0; x < target.width; x += 1) {
      const sourceX = Math.min(
        texture.width - 1,
        Math.floor((x * texture.width) / target.width),
      );
      const sourceY = Math.min(
        frameHeight - 1,
        Math.floor((y * frameHeight) / target.height),
      );
      const offset = (sourceY * texture.width + sourceX) * 4;
      const color = multiplyColor(
        texture.data[offset] ?? 0,
        texture.data[offset + 1] ?? 0,
        texture.data[offset + 2] ?? 0,
        tint,
      );
      blendPixel(target, x, y, [...color, texture.data[offset + 3] ?? 0]);
    }
}

type AtlasRectangle = readonly [number, number, number, number];

function cuboidAtlasFaces(
  textureX: number,
  textureY: number,
  width: number,
  height: number,
  depth: number,
): Readonly<Record<string, AtlasRectangle>> {
  return {
    west: [
      textureX,
      textureY + depth,
      textureX + depth,
      textureY + depth + height,
    ],
    north: [
      textureX + depth,
      textureY + depth,
      textureX + depth + width,
      textureY + depth + height,
    ],
    east: [
      textureX + depth + width,
      textureY + depth,
      textureX + depth + width + depth,
      textureY + depth + height,
    ],
    south: [
      textureX + depth + width + depth,
      textureY + depth,
      textureX + depth + width + depth + width,
      textureY + depth + height,
    ],
    down: [
      textureX + depth,
      textureY,
      textureX + depth + width,
      textureY + depth,
    ],
    up: [
      textureX + depth + width,
      textureY + depth,
      textureX + depth + width + width,
      textureY,
    ],
  };
}

function entityFaceVertices(
  direction: string,
  from: Vector3,
  to: Vector3,
): Vector3[] {
  const [x0, y0, z0] = from;
  const [x1, y1, z1] = to;
  // 实体面和方块面的顶点顺序不同, 混用会让实体面翻转
  if (direction === "down")
    return [
      [x1, y0, z1],
      [x0, y0, z1],
      [x0, y0, z0],
      [x1, y0, z0],
    ];
  if (direction === "up")
    return [
      [x1, y1, z0],
      [x0, y1, z0],
      [x0, y1, z1],
      [x1, y1, z1],
    ];
  if (direction === "west")
    return [
      [x0, y0, z0],
      [x0, y0, z1],
      [x0, y1, z1],
      [x0, y1, z0],
    ];
  if (direction === "north")
    return [
      [x1, y0, z0],
      [x0, y0, z0],
      [x0, y1, z0],
      [x1, y1, z0],
    ];
  if (direction === "east")
    return [
      [x1, y0, z1],
      [x1, y0, z0],
      [x1, y1, z0],
      [x1, y1, z1],
    ];
  return [
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1],
  ];
}

function entityAtlasUvs(texture: PNG, rectangle: AtlasRectangle): Vector2[] {
  const [u0, v0, u1, v1] = rectangle;
  // 实体多边形按右上 左上 左下 右下取点, 顺序改了贴图会翻转
  return [
    [u1 / texture.width, 1 - v0 / texture.height],
    [u0 / texture.width, 1 - v0 / texture.height],
    [u0 / texture.width, 1 - v1 / texture.height],
    [u1 / texture.width, 1 - v1 / texture.height],
  ];
}

function transformModelPart(
  point: Vector3,
  offset: Vector3,
  rotation: Vector3 = [0, 0, 0],
): Vector3 {
  const rotated = rotateZ(
    rotateY(rotateX(point, rotation[0]), rotation[1]),
    rotation[2],
  );
  return [
    rotated[0] + offset[0],
    rotated[1] + offset[1],
    rotated[2] + offset[2],
  ];
}

function drawEntityFace(
  target: PNG,
  depthBuffer: Float64Array,
  texture: PNG,
  from: Vector3,
  to: Vector3,
  textureOffset: Vector2,
  direction: string,
  transform: unknown,
  guiLight = "side",
  atlasDimensions?: Vector3,
  localTransformations: readonly unknown[] = [],
  partTransformation?: (point: Vector3) => Vector3,
  tint = 0xffffff,
): void {
  const textureDimensions = atlasDimensions ?? [
    Math.abs(to[0] - from[0]),
    Math.abs(to[1] - from[1]),
    Math.abs(to[2] - from[2]),
  ];
  const rectangle = cuboidAtlasFaces(
    textureOffset[0],
    textureOffset[1],
    textureDimensions[0],
    textureDimensions[1],
    textureDimensions[2],
  )[direction];
  if (!rectangle) return;
  const uvs = entityAtlasUvs(texture, rectangle);
  const raw = entityFaceVertices(direction, from, to);
  const local = raw.map((point) =>
    transformLayerPoint(
      partTransformation ? partTransformation(point) : point,
      localTransformations,
    ),
  );
  const gui = local.map((point) => transformForGui(point, transform));
  const shade = faceShade(raw, local, gui, direction, guiLight);
  if (shade === undefined) return;
  const projected = gui.map(
    (transformed, index): ProjectedVertex => {
      const uv = uvs[index] ?? [0, 0];
      return {
        x: target.width / 2 + (transformed[0] * target.width * 7) / 16,
        y: target.height / 2 - (transformed[1] * target.height * 7) / 16,
        z: transformed[2],
        u: uv[0],
        v: uv[1],
      };
    },
  );
  const [first, second, third, fourth] = projected;
  if (!first || !second || !third || !fourth) return;
  drawTriangle(
    target,
    depthBuffer,
    texture,
    [first, second, third],
    tint,
    shade,
  );
  drawTriangle(
    target,
    depthBuffer,
    texture,
    [first, third, fourth],
    tint,
    shade,
  );
}

function drawEntityCuboid(
  target: PNG,
  depthBuffer: Float64Array,
  texture: PNG,
  from: Vector3,
  to: Vector3,
  textureOffset: Vector2,
  transform: unknown,
  guiLight = "side",
  atlasDimensions?: Vector3,
  localTransformations: readonly unknown[] = [],
  partTransformation?: (point: Vector3) => Vector3,
  tint = 0xffffff,
): void {
  for (const direction of ["down", "up", "north", "south", "west", "east"]) {
    drawEntityFace(
      target,
      depthBuffer,
      texture,
      from,
      to,
      textureOffset,
      direction,
      transform,
      guiLight,
      atlasDimensions,
      localTransformations,
      partTransformation,
      tint,
    );
  }
}

export class MaterialIconService {
  private readonly cache = new Map<string, vscode.Uri>();
  private readonly modelCache = new Map<string, Promise<MergedModel>>();
  private readonly textureCache = new Map<string, Promise<PNG>>();
  private readonly missing = new Map<number, vscode.Uri>();
  private readonly empty = new Map<number, vscode.Uri>();
  private playerSkinCache: PNG | undefined;

  public constructor(
    private readonly assets: VanillaAssetStore,
    private readonly storageUri: vscode.Uri,
  ) {
    // 工作区物品图标只在本次会话有效, 清掉以前会话 (旧版本按代际) 堆积的文件
    this.workspaceCleanup = fs
      .rm(path.join(storageUri.fsPath, "workspace-item-icons"), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
  }

  // 清理完成前不写工作区图标, 免得刚生成的图标被删掉
  private readonly workspaceCleanup: Promise<void>;

  // 原版 GUI 贴图 (容器背景、槽位、进度条等), 读取失败返回空串
  public async vanillaTextureDataUrl(textureId: string): Promise<string> {
    try {
      const bytes = await fs.readFile(
        await this.assets.resource(makeIdentifier(textureId, "minecraft"), "texture"),
      );
      return `data:image/png;base64,${bytes.toString("base64")}`;
    } catch {
      return "";
    }
  }

  public async icon(itemId: string, size = ICON_SIZE): Promise<vscode.Uri> {
    const normalizedSize = Math.max(8, Math.round(size));
    const canonical = makeIdentifier(itemId, "minecraft");
    if (canonical === "minecraft:air") return this.emptyIcon(normalizedSize);
    if (normalizedSize !== ICON_SIZE)
      return this.sizedVanillaIcon(canonical, normalizedSize);
    const cached = this.cache.get(canonical);
    if (cached) return cached;
    const icon =
      (await this.resolveIcon(canonical)) ?? (await this.missingIcon());
    this.cache.set(canonical, icon);
    return icon;
  }

/** 高分屏会按设备像素显示位图, 用固定大小的矢量图才能让图标和行高一致 */
  public async editorIcon(
    itemId: string,
    slotSize: number,
  ): Promise<vscode.Uri> {
    const size = Math.max(10, Math.round(slotSize));
    const innerSize = size - 2;
    const source = await this.icon(itemId, innerSize);
    const key = `editor-svg:${makeIdentifier(itemId, "minecraft")}:${size}:${source.toString()}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const digest = createHash("sha1").update(key).digest("hex").slice(0, 12);
    const output = path.join(
      this.storageUri.fsPath,
      "editor-item-icons",
      ICON_RENDERER_REVISION,
      `${size}.${digest}.svg`,
    );
    try {
      await fs.access(output);
    } catch {
      const encoded = (await fs.readFile(source.fsPath)).toString("base64");
      const svg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
        `<rect x="0.5" y="0.5" width="${size - 1}" height="${size - 1}" fill="none" stroke="#808080"/>`,
        `<image x="1" y="1" width="${innerSize}" height="${innerSize}" image-rendering="pixelated" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${encoded}"/>`,
        "</svg>",
      ].join("");
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, svg, "utf8");
    }
    const icon = vscode.Uri.file(output);
    this.cache.set(key, icon);
    return icon;
  }

  public async editorIconCssUrl(
    itemId: string,
    slotSize: number,
  ): Promise<string> {
    const icon = await this.editorIcon(itemId, slotSize);
    const logicalPath = encodeURI(icon.path.replace(/^\/+/u, ""));
    return `vscode-file://vscode-app/${logicalPath}`;
  }

  private generatedModelCache:
    | {
        readonly blocks: readonly BlockDefinition[];
        readonly byScope: Map<string, ReadonlyMap<string, unknown>>;
      }
    | undefined;

  // 与物品预览一致: 同一 resources 根、同为启用或未启用的方块生成的模型都可用
  // 物品自己 model.generation 生成的模型叠加在同资源目录的方块生成模型上
  private readonly itemGeneratedModels = new WeakMap<
    ItemDefinition,
    {
      readonly base: ReadonlyMap<string, unknown> | undefined;
      readonly models: ReadonlyMap<string, unknown> | undefined;
    }
  >();

  private generatedModelsFor(
    item: ItemDefinition,
    blocks: readonly BlockDefinition[] | undefined,
  ): ReadonlyMap<string, unknown> | undefined {
    const base = this.blockGeneratedModelsFor(item, blocks);
    const cached = this.itemGeneratedModels.get(item);
    if (cached && cached.base === base) return cached.models;
    const own = new Map<string, unknown>();
    collectItemGeneratedModels(item, own);
    const models =
      own.size === 0 ? base : new Map([...(base ?? new Map()), ...own]);
    this.itemGeneratedModels.set(item, { base, models });
    return models;
  }

  private blockGeneratedModelsFor(
    item: ItemDefinition,
    blocks: readonly BlockDefinition[] | undefined,
  ): ReadonlyMap<string, unknown> | undefined {
    if (!blocks || blocks.length === 0) return undefined;
    if (this.generatedModelCache?.blocks !== blocks)
      this.generatedModelCache = { blocks, byScope: new Map() };
    const root = canonicalPath(item.source.pack.resourcesRoot);
    const scope = `${root}\u0000${item.source.pack.active}`;
    let generated = this.generatedModelCache.byScope.get(scope);
    if (!generated) {
      const models = new Map<string, unknown>();
      for (const block of blocks)
        if (
          canonicalPath(block.source.pack.resourcesRoot) === root &&
          block.source.pack.active === item.source.pack.active
        )
          collectBlockGeneratedModels(block.raw, models);
      generated = models;
      this.generatedModelCache.byScope.set(scope, generated);
    }
    return generated;
  }

  // 资源文件目录只在资源文件有变化时才换新对象, 生成的模型按内容签名:
  // 图标缓存不能按索引代际失效, 否则每次编辑/打开文件都要把所有自定义物品图标重新光栅化一遍
  private readonly resourceEpochs = new WeakMap<ResourceFileCatalog, number>();
  private nextResourceEpoch = 0;
  private readonly generatedSignatures = new WeakMap<ReadonlyMap<string, unknown>, string>();

  private resourceEpoch(resources: ResourceFileCatalog): number {
    let epoch = this.resourceEpochs.get(resources);
    if (epoch === undefined) {
      epoch = (this.nextResourceEpoch += 1);
      this.resourceEpochs.set(resources, epoch);
    }
    return epoch;
  }

  private generatedSignature(models: ReadonlyMap<string, unknown> | undefined): string {
    if (!models || models.size === 0) return "";
    let signature = this.generatedSignatures.get(models);
    if (signature === undefined) {
      signature = createHash("sha1")
        .update(JSON.stringify([...models].sort(([left], [right]) => (left < right ? -1 : 1))))
        .digest("hex");
      this.generatedSignatures.set(models, signature);
    }
    return signature;
  }

  public async iconForItem(
    item: ItemDefinition,
    resources: ResourceFileCatalog,
    _generation: number,
    size = ICON_SIZE,
    blocks?: readonly BlockDefinition[],
    priority: IconPriority = "normal",
  ): Promise<vscode.Uri> {
    const normalizedSize = Math.max(8, Math.round(size));
    if (
      item.model === undefined &&
      item.legacyModel === undefined &&
      item.textures.length === 0 &&
      item.itemModel === undefined
    )
      return this.sizedVanillaIcon(item.clientBoundMaterial, normalizedSize);
    if (rendersNothing(item)) return this.emptyIcon(normalizedSize);
    const generatedModels = this.generatedModelsFor(item, blocks);
    const digest = this.workspaceDigest(item, resources, normalizedSize, blocks);
    const key = `workspace:${digest}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    // 同一个图标同时被多处请求 (资源浏览器、图鉴、补全) 时只渲染一次
    let pending = this.pendingIcons.get(key);
    if (pending && priority === "normal") {
      this.pendingPriority.set(key, "normal");
      this.promoteRaster(
        `workspace:${this.workspaceOutputPath(item.id, digest, normalizedSize)}`,
      );
    }
    if (!pending) {
      this.pendingPriority.set(key, priority);
      pending = (async () => {
        const icon =
          (await this.resolveWorkspaceIcon(
            { key, item, resources, ...generatedModelSource(generatedModels) },
            digest,
            normalizedSize,
            () => this.pendingPriority.get(key) ?? priority,
          )) ?? (await this.missingIcon(normalizedSize));
        this.cache.set(key, icon);
        return icon;
      })().finally(() => {
        this.pendingIcons.delete(key);
        this.pendingPriority.delete(key);
      });
      this.pendingIcons.set(key, pending);
    }
    return pending;
  }

  private workspaceDigest(
    item: ItemDefinition,
    resources: ResourceFileCatalog,
    normalizedSize: number,
    blocks: readonly BlockDefinition[] | undefined,
  ): string {
    const generatedModels = this.generatedModelsFor(item, blocks);
    const identity = JSON.stringify({
      id: item.id,
      material: item.clientBoundMaterial,
      itemModel: item.itemModel,
      model: item.model,
      legacyModel: item.legacyModel,
      textures: item.textures,
      root: canonicalPath(item.source.pack.resourcesRoot),
      session: ICON_SESSION,
      resources: this.resourceEpoch(resources),
      generated: this.generatedSignature(generatedModels),
      size: normalizedSize,
    });
    return createHash("sha1").update(identity).digest("hex");
  }

  public cachedIconForItem(
    item: ItemDefinition,
    resources: ResourceFileCatalog,
    size = ICON_SIZE,
    blocks?: readonly BlockDefinition[],
  ): vscode.Uri | undefined {
    const normalizedSize = Math.max(8, Math.round(size));
    if (
      item.model === undefined &&
      item.legacyModel === undefined &&
      item.textures.length === 0 &&
      item.itemModel === undefined
    ) {
      const canonical = makeIdentifier(item.clientBoundMaterial, "minecraft");
      return normalizedSize === ICON_SIZE
        ? this.cache.get(canonical)
        : undefined;
    }
    if (rendersNothing(item)) return undefined;
    return this.cache.get(`workspace:${this.workspaceDigest(item, resources, normalizedSize, blocks)}`);
  }

  private readonly pendingIcons = new Map<string, Promise<vscode.Uri>>();
  private readonly pendingPriority = new Map<string, IconPriority>();
  private readonly rasterQueues: Record<"normal" | "background", RasterJob[]> = {
    normal: [],
    background: [],
  };
  private readonly rasterJobs = new Map<string, RasterJob>();
  private rasterRunning = false;

  // 光栅化是纯 CPU 计算, 会占住扩展进程: 一次只渲染一个, 每个之间让出事件循环,
  // 展开上百个物品时补全、悬浮、保存等功能仍能及时响应.
  // 资源浏览器批量请求的图标排在后面, 编辑器和预览要的图标先渲染
  private rasterize<T>(
    key: string,
    job: () => Promise<T>,
    priority: IconPriority = "normal",
  ): Promise<T> {
    const queued = this.rasterJobs.get(key);
    if (queued) {
      if (priority === "normal") this.promoteRaster(key);
      return queued.promise as Promise<T>;
    }
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const entry: RasterJob = { key, job, priority, promise, resolve, reject };
    this.rasterJobs.set(key, entry);
    this.rasterQueues[priority].push(entry);
    void this.drainRaster();
    return promise as Promise<T>;
  }

  private promoteRaster(key: string): void {
    const queued = this.rasterJobs.get(key);
    if (!queued || queued.priority === "normal") return;
    const background = this.rasterQueues.background;
    const position = background.indexOf(queued);
    if (position >= 0) background.splice(position, 1);
    queued.priority = "normal";
    this.rasterQueues.normal.push(queued);
  }

  private async drainRaster(): Promise<void> {
    if (this.rasterRunning) return;
    this.rasterRunning = true;
    try {
      for (;;) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const entry =
          this.rasterQueues.normal.shift() ??
          this.rasterQueues.background.shift();
        if (!entry) return;
        try {
          entry.resolve(await entry.job());
        } catch (error) {
          entry.reject(error);
        } finally {
          this.rasterJobs.delete(entry.key);
        }
      }
    } finally {
      this.rasterRunning = false;
    }
  }

  private async sizedVanillaIcon(
    itemId: string,
    size: number,
  ): Promise<vscode.Uri> {
    const source = await this.icon(itemId);
    if (size === ICON_SIZE) return source;
    const canonical = makeIdentifier(itemId, "minecraft");
    const key = `editor:${canonical}:${size}:${source.toString()}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    try {
      const bytes = await fs.readFile(source.fsPath);
      const original = PNG.sync.read(bytes);
      const resized = new PNG({ width: size, height: size });
      const scale = Math.min(size / original.width, size / original.height);
      const width = Math.max(1, Math.round(original.width * scale));
      const height = Math.max(1, Math.round(original.height * scale));
      const left = Math.floor((size - width) / 2);
      const top = Math.floor((size - height) / 2);
      for (let y = 0; y < height; y += 1)
        for (let x = 0; x < width; x += 1) {
          const sourceX = Math.min(
            original.width - 1,
            Math.floor((x * original.width) / width),
          );
          const sourceY = Math.min(
            original.height - 1,
            Math.floor((y * original.height) / height),
          );
          const sourceOffset = (sourceY * original.width + sourceX) * 4;
          const targetOffset = ((top + y) * size + left + x) * 4;
          original.data.copy(
            resized.data,
            targetOffset,
            sourceOffset,
            sourceOffset + 4,
          );
        }
      const digest = createHash("sha1").update(key).digest("hex").slice(0, 12);
      const output = path.join(
        this.storageUri.fsPath,
        "editor-item-icons",
        ICON_RENDERER_REVISION,
        `${size}.${digest}.png`,
      );
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, PNG.sync.write(resized));
      const icon = vscode.Uri.file(output);
      this.cache.set(key, icon);
      return icon;
    } catch {
      return this.missingIcon(size);
    }
  }

  private async resolveIcon(itemId: string): Promise<vscode.Uri | undefined> {
    try {
      const output = this.outputPath(itemId);
      if (await fs.access(output).then(() => true, () => false))
        return vscode.Uri.file(output);
      return await this.rasterize(`vanilla:${output}`, () =>
        this.renderVanillaIcon(itemId, output),
      );
    } catch {
      return undefined;
    }
  }

  private async renderVanillaIcon(
    itemId: string,
    output: string,
  ): Promise<vscode.Uri | undefined> {
    try {
      const itemPath = await this.assets.resource(itemId, "item-model");
      const itemJson: unknown = JSON.parse(await fs.readFile(itemPath, "utf8"));
      const layers = isRecord(itemJson) ? defaultLayers(itemJson.model) : [];
      if (layers.length === 0) return undefined;
      const icon = new PNG({ width: ICON_SIZE, height: ICON_SIZE });
      const depth = new Float64Array(icon.width * icon.height);
      depth.fill(Number.NEGATIVE_INFINITY);
      let rendered = false;
      for (const layer of layers)
        rendered =
          (await this.renderLayer(icon, layer, undefined, depth)) || rendered;
      if (!rendered) return undefined;
      await fs.mkdir(path.dirname(output), { recursive: true });
      const temporary = `${output}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(temporary, PNG.sync.write(icon));
      try {
        await fs.rename(temporary, output);
      } catch {
        await fs.rm(temporary, { force: true });
      }
      return vscode.Uri.file(output);
    } catch {
      return undefined;
    }
  }

  private async resolveWorkspaceIcon(
    source: WorkspaceIconSource,
    digest: string,
    size: number,
    priority: () => IconPriority,
  ): Promise<vscode.Uri | undefined> {
    try {
      await this.workspaceCleanup;
      const output = this.workspaceOutputPath(source.item.id, digest, size);
      if (await fs.access(output).then(() => true, () => false))
        return vscode.Uri.file(output);
      return await this.rasterize(
        `workspace:${output}`,
        () => this.renderWorkspaceIcon(source, output, size),
        priority(),
      );
    } catch {
      return undefined;
    }
  }

  private async renderWorkspaceIcon(
    source: WorkspaceIconSource,
    output: string,
    size: number,
  ): Promise<vscode.Uri | undefined> {
    try {
      const icon = new PNG({ width: size, height: size });
      let rendered = false;
      if (source.item.textures.length > 0) {
        for (const rawTexture of source.item.textures) {
          const texture = await this.loadTexture(
            makeIdentifier(rawTexture, source.item.namespace),
            source,
          );
          drawFlatLayer(icon, texture, 0xffffff);
          rendered = true;
        }
      } else {
        const layers = await this.workspaceLayers(source);
        const depth = new Float64Array(icon.width * icon.height);
        depth.fill(Number.NEGATIVE_INFINITY);
        for (const layer of layers)
          rendered =
            (await this.renderLayer(icon, layer, source, depth)) || rendered;
        // 模型和贴图都找到了, 只是 GUI 视角下没有可见的面 (游戏里也是空的)
        if (!rendered && layers.length > 0) return await this.emptyIcon(size);
      }
      if (!rendered) return undefined;
      await fs.mkdir(path.dirname(output), { recursive: true });
      const temporary = `${output}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(temporary, PNG.sync.write(icon));
      try {
        await fs.rename(temporary, output);
      } catch {
        await fs.rm(temporary, { force: true });
      }
      return vscode.Uri.file(output);
    } catch {
      return undefined;
    }
  }

  private async workspaceLayers(
    source: WorkspaceIconSource,
  ): Promise<ModelLayer[]> {
    const item = source.item;
    if (item.model !== undefined) return defaultLayers(item.model);
    if (item.legacyModel !== undefined) {
      const layers = defaultLayers(item.legacyModel);
      if (layers.length > 0) return layers;
      if (isRecord(item.legacyModel)) {
        const model = item.legacyModel.model ?? item.legacyModel.path;
        if (typeof model === "string")
          return [{ model, tints: [], transformations: [] }];
      }
    }
    if (item.itemModel) {
      const filePath = await this.resourcePath(
        item.itemModel,
        "item-model",
        source,
      );
      const itemJson: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
      return isRecord(itemJson) ? defaultLayers(itemJson.model) : [];
    }
    return [];
  }

  private async renderLayer(
    target: PNG,
    layer: ModelLayer,
    source?: WorkspaceIconSource,
    sharedDepth?: Float64Array,
  ): Promise<boolean> {
    const model = await this.loadModel(
      makeIdentifier(layer.model, source?.item.namespace ?? "minecraft"),
      [],
      source,
    );
    if (layer.special)
      return this.renderSpecial(target, model, layer, source, sharedDepth);
    // ItemModelGenerator: 只认 layer0..layer4, 遇到第一个缺失的层就停止
    const layerKeys: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      if (!Object.hasOwn(model.textures, `layer${index}`)) break;
      layerKeys.push(`layer${index}`);
    }
    if (model.generated || (!model.elements && layerKeys.length > 0)) {
      let rendered = false;
      for (const key of layerKeys) {
        const textureId = this.textureId(model, `#${key}`);
        if (!textureId) continue;
        const texture = await this.loadTexture(textureId, source);
        drawFlatLayer(
          target,
          texture,
          tintColor(layer.tints[Number(key.slice(5))]),
        );
        rendered = true;
      }
      return rendered;
    }
    if (!model.elements) return false;
    const depth = sharedDepth ?? new Float64Array(target.width * target.height);
    if (!sharedDepth) depth.fill(Number.NEGATIVE_INFINITY);
    let rendered = false;
    for (const rawElement of model.elements) {
      if (!isRecord(rawElement)) continue;
      const from = vector(rawElement.from, [0, 0, 0]);
      const to = vector(rawElement.to, [16, 16, 16]);
      if (!isRecord(rawElement.faces)) continue;
      for (const [direction, rawFace] of Object.entries(rawElement.faces)) {
        if (!isRecord(rawFace)) continue;
        // 面的 texture 也可以是 {sprite, force_translucent} 对象
        const faceTexture =
          typeof rawFace.texture === "string"
            ? rawFace.texture
            : isRecord(rawFace.texture) &&
                typeof rawFace.texture.sprite === "string"
              ? rawFace.texture.sprite
              : undefined;
        if (faceTexture === undefined) continue;
        const textureId = this.textureId(model, faceTexture);
        if (!textureId) continue;
        const texture = await this.loadTexture(textureId, source);
        const rawUv = isUnknownArray(rawFace.uv)
          ? rawFace.uv.map(Number)
          : defaultUv(direction, from, to);
        const uvs = rotatedUv(rawUv, rawFace.rotation);
        const transform = model.display.gui;
        const raw = faceVertices(direction, from, to);
        const local = raw.map((point) =>
          transformLayerPoint(
            rotateElement(point, rawElement.rotation),
            layer.transformations,
          ),
        );
        const gui = local.map((point) => transformForGui(point, transform));
        // 26.3+ shade_direction_override 指定按哪个方向计算明暗
        const shade = faceShade(
          raw,
          local,
          gui,
          direction,
          model.guiLight,
          typeof rawElement.shade_direction_override === "string"
            ? rawElement.shade_direction_override
            : undefined,
        );
        if (shade === undefined) continue;
        const projected = gui.map(
          (transformed, index): ProjectedVertex => {
            const uv = uvs[index] ?? [0, 0];
            return {
              x: target.width / 2 + (transformed[0] * target.width * 7) / 16,
              y: target.height / 2 - (transformed[1] * target.height * 7) / 16,
              z: transformed[2],
              u: uv[0],
              v: uv[1],
            };
          },
        );
        const [first, second, third, fourth] = projected;
        if (!first || !second || !third || !fourth) continue;
        const tintIndex = Number(rawFace.tintindex);
        const tint =
          Number.isInteger(tintIndex) && tintIndex >= 0
            ? tintColor(layer.tints[tintIndex])
            : 0xffffff;
        drawTriangle(
          target,
          depth,
          texture,
          [first, second, third],
          tint,
          shade,
        );
        drawTriangle(
          target,
          depth,
          texture,
          [first, third, fourth],
          tint,
          shade,
        );
        rendered = true;
      }
    }
    return rendered;
  }

  private async renderSpecial(
    target: PNG,
    baseModel: MergedModel,
    layer: ModelLayer,
    source?: WorkspaceIconSource,
    sharedDepth?: Float64Array,
  ): Promise<boolean> {
    const special = layer.special;
    if (!special) return false;
    const type = modelType(special);
    const depthBuffer =
      sharedDepth ?? new Float64Array(target.width * target.height);
    if (!sharedDepth) depthBuffer.fill(Number.NEGATIVE_INFINITY);
    const transform = baseModel.display.gui;
    switch (type) {
      case "chest": {
        if (typeof special.texture !== "string") return false;
        const texture = await this.loadTexture(
          this.entityTextureId(special.texture, "chest"),
          source,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [1, 0, 1],
          [15, 10, 15],
          [0, 19],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [1, 9, 1],
          [15, 14, 15],
          [0, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [7, 7, 15],
          [9, 11, 16],
          [0, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        return true;
      }
      case "shulker_box": {
        if (typeof special.texture !== "string") return false;
        const texture = await this.loadTexture(
          this.entityTextureId(special.texture, "shulker"),
          source,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-8, 16, -8],
          [8, 24, 8],
          [0, 28],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-8, 8, -8],
          [8, 20, 8],
          [0, 0],
          transform,
          baseModel.guiLight,
          [16, 12, 16],
          layer.transformations,
        );
        return true;
      }
      case "player_head": {
        const texture = this.playerSkin();
        // 头颅和完整玩家预览要用同一皮肤, 否则两个预览会不一致
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-4, -8, -4],
          [4, 0, 4],
          [0, 0],
          transform,
          "front",
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-4.25, -8.25, -4.25],
          [4.25, 0.25, 4.25],
          [32, 0],
          transform,
          "front",
          [8, 8, 8],
          layer.transformations,
        );
        return true;
      }
      case "head": {
        if (typeof special.kind !== "string") return false;
        const kind = special.kind.replace(/^minecraft:/u, "");
        const textureIds: Readonly<Record<string, string>> = {
          skeleton: "minecraft:entity/skeleton/skeleton",
          wither_skeleton: "minecraft:entity/skeleton/wither_skeleton",
          zombie: "minecraft:entity/zombie/zombie",
          creeper: "minecraft:entity/creeper/creeper",
          piglin: "minecraft:entity/piglin/piglin",
          dragon: "minecraft:entity/enderdragon/dragon",
        };
        const textureId = textureIds[kind];
        if (!textureId) return false;
        const texture = await this.loadTexture(textureId, source);
        if (kind === "piglin") {
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-5, -8, -4],
            [5, 0, 4],
            [0, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-2, -4, -5],
            [2, 0, -4],
            [31, 1],
            transform,
            "front",
            undefined,
            layer.transformations,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [2, -2, -5],
            [3, 0, -4],
            [2, 4],
            transform,
            "front",
            undefined,
            layer.transformations,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-3, -2, -5],
            [-2, 0, -4],
            [2, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [0, 0, -2],
            [1, 5, 2],
            [51, 6],
            transform,
            "front",
            undefined,
            layer.transformations,
            (point) =>
              transformModelPart(point, [4.5, -6, 0], [0, 0, -Math.PI / 6]),
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-1, 0, -2],
            [0, 5, 2],
            [39, 6],
            transform,
            "front",
            undefined,
            layer.transformations,
            (point) =>
              transformModelPart(point, [-4.5, -6, 0], [0, 0, Math.PI / 6]),
          );
        } else if (kind === "dragon") {
          const rootPose = (point: Vector3): Vector3 => [
            point[0] * 0.75,
            point[1] * 0.75 - 7.986_666,
            point[2] * 0.75,
          ];
          const jawPose = (point: Vector3): Vector3 =>
            rootPose(transformModelPart(point, [0, 4, -8], [0.2, 0, 0]));
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-6, -1, -24],
            [6, 4, -8],
            [176, 44],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-8, -8, -10],
            [8, 8, 6],
            [112, 30],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-5, -12, -4],
            [-3, -8, 2],
            [0, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [3, -12, -4],
            [5, -8, 2],
            [0, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-5, -3, -22],
            [-3, -1, -18],
            [112, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [3, -3, -22],
            [5, -1, -18],
            [112, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
            rootPose,
          );
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-6, 0, -16],
            [6, 4, 0],
            [176, 65],
            transform,
            "front",
            undefined,
            layer.transformations,
            jawPose,
          );
        } else {
          drawEntityCuboid(
            target,
            depthBuffer,
            texture,
            [-4, -8, -4],
            [4, 0, 4],
            [0, 0],
            transform,
            "front",
            undefined,
            layer.transformations,
          );
        }
        return true;
      }
      case "shield": {
        const texture = await this.loadTexture(
          "minecraft:entity/shield/shield_base_nopattern",
          source,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-6, -11, -2],
          [6, 11, -1],
          [0, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-1, -3, -1],
          [1, 3, 5],
          [26, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        return true;
      }
      case "copper_golem_statue": {
        if (typeof special.texture !== "string") return false;
        const texture = await this.loadTexture(
          this.specialTextureId(special.texture),
          source,
        );
        const rootPose = (point: Vector3): Vector3 => rotateZ(point, Math.PI);
        const bodyPose = (point: Vector3): Vector3 =>
          rootPose(transformModelPart(point, [0, -5, 0]));
        const headPose = (point: Vector3): Vector3 =>
          bodyPose(transformModelPart(point, [0, -6, 0]));
        const rightArmPose = (point: Vector3): Vector3 =>
          bodyPose(transformModelPart(point, [-4, -6, 0]));
        const leftArmPose = (point: Vector3): Vector3 =>
          bodyPose(transformModelPart(point, [4, -6, 0]));
        const rightLegPose = (point: Vector3): Vector3 =>
          rootPose(transformModelPart(point, [0, -5, 0]));
        const leftLegPose = rightLegPose;
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-4, -6, -3],
          [4, 0, 3],
          [0, 15],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          bodyPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-4.015, -5.015, -5.015],
          [4.015, 0.015, 5.015],
          [0, 0],
          transform,
          baseModel.guiLight,
          [8, 5, 10],
          layer.transformations,
          headPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-1, -2, -6],
          [1, 1, -4],
          [56, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          headPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-0.985, -8.985, -0.985],
          [0.985, -5.015, 0.985],
          [37, 8],
          transform,
          baseModel.guiLight,
          [2, 4, 2],
          layer.transformations,
          headPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-1.985, -12.985, -1.985],
          [1.985, -9.015, 1.985],
          [37, 0],
          transform,
          baseModel.guiLight,
          [4, 4, 4],
          layer.transformations,
          headPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-3, -1, -2],
          [0, 9, 2],
          [36, 16],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          rightArmPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [0, -1, -2],
          [3, 9, 2],
          [50, 16],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          leftArmPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-4, 0, -2],
          [0, 5, 2],
          [0, 27],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          rightLegPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [0, 0, -2],
          [4, 5, 2],
          [16, 27],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
          leftLegPose,
        );
        return true;
      }
      case "decorated_pot": {
        const baseTexture = await this.loadTexture(
          "minecraft:entity/decorated_pot/decorated_pot_base",
          source,
        );
        const sideTexture = await this.loadTexture(
          "minecraft:entity/decorated_pot/decorated_pot_side",
          source,
        );
        const neckPose = (point: Vector3): Vector3 =>
          transformModelPart(point, [0, 37, 16], [Math.PI, 0, 0]);
        drawEntityCuboid(
          target,
          depthBuffer,
          baseTexture,
          [3.9, 16.9, 3.9],
          [12.1, 20.1, 12.1],
          [0, 0],
          transform,
          "front",
          [8, 3, 8],
          layer.transformations,
          neckPose,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          baseTexture,
          [4.8, 19.8, 4.8],
          [11.2, 21.2, 11.2],
          [0, 5],
          transform,
          "front",
          [6, 1, 6],
          layer.transformations,
          neckPose,
        );
        drawEntityFace(
          target,
          depthBuffer,
          baseTexture,
          [0, 0, 0],
          [14, 0, 14],
          [-14, 13],
          "up",
          transform,
          "front",
          undefined,
          layer.transformations,
          (point) => transformModelPart(point, [1, 16, 1]),
        );
        drawEntityFace(
          target,
          depthBuffer,
          baseTexture,
          [0, 0, 0],
          [14, 0, 14],
          [-14, 13],
          "down",
          transform,
          "front",
          undefined,
          layer.transformations,
          (point) => transformModelPart(point, [1, 0, 1]),
        );

  // 四个面共用北面的贴图坐标, 分别建面会让贴图方向不一致
        const sideFrom: Vector3 = [0, 0, 0];
        const sideTo: Vector3 = [14, 16, 0];
        const sideAtlas: Vector3 = [14, 16, 0];
        const sides: readonly [Vector3, Vector3][] = [
          [
            [15, 16, 1],
            [0, 0, Math.PI],
          ],
          [
            [1, 16, 1],
            [0, -Math.PI / 2, Math.PI],
          ],
          [
            [15, 16, 15],
            [0, Math.PI / 2, Math.PI],
          ],
          [
            [1, 16, 15],
            [Math.PI, 0, 0],
          ],
        ];
        for (const [offset, rotation] of sides) {
          drawEntityFace(
            target,
            depthBuffer,
            sideTexture,
            sideFrom,
            sideTo,
            [1, 0],
            "north",
            transform,
            "front",
            sideAtlas,
            layer.transformations,
            (point) => transformModelPart(point, offset, rotation),
          );
        }
        return true;
      }
      case "conduit": {
        const texture = await this.loadTexture(
          "minecraft:entity/conduit/base",
          source,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-3, -3, -3],
          [3, 3, 3],
          [0, 0],
          transform,
          baseModel.guiLight,
          undefined,
          layer.transformations,
        );
        return true;
      }
      case "banner": {
        const texture = await this.loadTexture(
          "minecraft:entity/banner/banner_base",
          source,
        );
        // 只给布面着色, 旗杆也着色会和游戏内不同
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-1, -42, -1],
          [1, 0, 1],
          [44, 0],
          transform,
          "front",
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-10, -44, -1],
          [10, -42, 1],
          [0, 42],
          transform,
          "front",
          undefined,
          layer.transformations,
        );
        drawEntityCuboid(
          target,
          depthBuffer,
          texture,
          [-10, -44, -2],
          [10, -4, -1],
          [0, 0],
          transform,
          "front",
          undefined,
          layer.transformations,
          undefined,
          dyeColor(special.color),
        );
        return true;
      }
      default:
        return false;
    }
  }

  private entityTextureId(rawId: string, directory: string): string {
    const canonical = makeIdentifier(rawId, "minecraft");
    const separator = canonical.indexOf(":");
    const value = canonical.slice(separator + 1);
    return `${canonical.slice(0, separator)}:${value.startsWith("entity/") ? value : `entity/${directory}/${value}`}`;
  }

  private specialTextureId(rawId: string): string {
    const canonical = makeIdentifier(rawId, "minecraft");
    const separator = canonical.indexOf(":");
    const value = canonical
      .slice(separator + 1)
      .replace(/^textures\//u, "")
      .replace(/\.png$/u, "");
    return `${canonical.slice(0, separator)}:${value}`;
  }

  private playerSkin(): PNG {
    this.playerSkinCache ??= PNG.sync.read(PLAYER_SKIN_PNG);
    return this.playerSkinCache;
  }

  private async loadModel(
    id: string,
    stack: readonly string[] = [],
    source?: WorkspaceIconSource,
  ): Promise<MergedModel> {
    const canonical = makeIdentifier(id, "minecraft");
    const cacheKey = `${source?.key ?? "vanilla"}\0${canonical}`;
    const cached = this.modelCache.get(cacheKey);
    if (cached) return cached;
    const promise = this.readModel(canonical, stack, source);
    this.modelCache.set(cacheKey, promise);
    return promise;
  }

  private async readModel(
    id: string,
    stack: readonly string[],
    source?: WorkspaceIconSource,
  ): Promise<MergedModel> {
    if (stack.includes(id))
      throw new Error(
        Messages.src.preview.item.materialIcons.text0001(
          [...stack, id].join(" -> "),
        ),
      );
    const generated = source?.generatedModels?.get(id);
    const own: unknown =
      generated !== undefined
        ? generated
        : JSON.parse(
            await fs.readFile(
              await this.resourcePath(id, "model", source),
              "utf8",
            ),
          );
    if (!isRecord(own))
      throw new Error(Messages.src.preview.item.materialIcons.text0002(id));
    const parentId = typeof own.parent === "string" ? own.parent : undefined;
    const parent =
      parentId && !parentId.startsWith("builtin/")
        ? await this.loadModel(
            makeIdentifier(parentId, "minecraft"),
            [...stack, id],
            source,
          )
        : undefined;
    const ownTextures: Record<string, string> = {};
    if (isRecord(own.textures))
      for (const [key, value] of Object.entries(own.textures)) {
        if (typeof value === "string") ownTextures[key] = value;
        else if (isRecord(value) && typeof value.sprite === "string")
          ownTextures[key] = value.sprite;
      }
    const elements = isUnknownArray(own.elements)
      ? own.elements
      : parent?.elements;
    return {
      id,
      textures: { ...(parent?.textures ?? {}), ...ownTextures },
      display: {
        ...(parent?.display ?? {}),
        ...(isRecord(own.display) ? own.display : {}),
      },
      ...(elements ? { elements } : {}),
      generated:
        parent?.generated === true ||
        parentId?.includes("generated") === true ||
        parentId?.includes("handheld") === true,
      guiLight:
        typeof own.gui_light === "string"
          ? own.gui_light
          : (parent?.guiLight ?? "side"),
    };
  }

  private textureId(model: MergedModel, token: string): string | undefined {
    const resolved = resolveTextureReference(model.textures, token);
    if (!resolved) return undefined;
    const separator = model.id.indexOf(":");
    return makeIdentifier(
      resolved,
      separator < 0 ? "minecraft" : model.id.slice(0, separator),
    );
  }

  private loadTexture(id: string, source?: WorkspaceIconSource): Promise<PNG> {
    const canonical = makeIdentifier(id, "minecraft");
    const cacheKey = `${source?.key ?? "vanilla"}\0${canonical}`;
    let cached = this.textureCache.get(cacheKey);
    if (!cached) {
      cached = this.resourcePath(canonical, "texture", source)
        .then((filePath) => fs.readFile(filePath))
        .then((bytes) => PNG.sync.read(bytes));
      this.textureCache.set(cacheKey, cached);
    }
    return cached;
  }

  private async resourcePath(
    id: string,
    kind: "item-model" | "model" | "texture",
    source?: WorkspaceIconSource,
  ): Promise<string> {
    const workspace = source
      ? this.workspaceResource(source, kind, id)
      : undefined;
    return workspace?.path ?? this.assets.resource(id, kind);
  }

  private workspaceResource(
    source: WorkspaceIconSource,
    kind: ResourceFileKind,
    rawId: string,
  ): ResourceFile | undefined {
    const id = makeIdentifier(
      rawId.replace(/\.png$/iu, ""),
      source.item.namespace,
    );
    const root = canonicalPath(source.item.source.pack.resourcesRoot);
    const candidates = (
      kind === "texture"
        ? [`${kind}\0${id}`, `${kind}\0${id}.png`]
        : [`${kind}\0${id}`]
    )
      .flatMap((key) => source.resources.byKey.get(key) ?? [])
      .filter((file) => canonicalPath(file.pack.resourcesRoot) === root);
    return candidates.find((file) => file.effective) ?? candidates[0];
  }

  private outputPath(itemId: string): string {
    const canonical = makeIdentifier(itemId, "minecraft");
    const separator = canonical.indexOf(":");
    const namespace = canonical.slice(0, separator);
    const value = canonical.slice(separator + 1);
    const safeValue = value.replaceAll(/[^a-z0-9_./-]/gu, "_");
    const digest = createHash("sha1")
      .update(canonical)
      .digest("hex")
      .slice(0, 8);
    return path.join(
      this.storageUri.fsPath,
      "material-icons",
      ICON_RENDERER_REVISION,
      namespace,
      `${safeValue}.${digest}.png`,
    );
  }

  private workspaceOutputPath(
    itemId: string,
    digest: string,
    size: number,
  ): string {
    const canonical = makeIdentifier(itemId, "minecraft");
    const separator = canonical.indexOf(":");
    const namespace = canonical.slice(0, separator);
    const value = canonical.slice(separator + 1);
    const safeValue = value.replaceAll(/[^a-z0-9_./-]/gu, "_");
    return path.join(
      this.storageUri.fsPath,
      "workspace-item-icons",
      ICON_RENDERER_REVISION,
      namespace,
      `${safeValue}.${size}.${digest.slice(0, 12)}.png`,
    );
  }

  private async missingIcon(size = ICON_SIZE): Promise<vscode.Uri> {
    const normalizedSize = Math.max(8, Math.round(size));
    const cached = this.missing.get(normalizedSize);
    if (cached) return cached;
    const filePath = path.join(
      this.storageUri.fsPath,
      "material-icons",
      ICON_RENDERER_REVISION,
      `missing-item-icon-${normalizedSize}.png`,
    );
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await fs.access(filePath);
    } catch {
      const png = new PNG({ width: normalizedSize, height: normalizedSize });
      for (let y = 0; y < png.height; y += 1)
        for (let x = 0; x < png.width; x += 1) {
          const cell = Math.max(1, Math.ceil(normalizedSize / 2));
          const purple =
            ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) !== 0;
          const offset = (y * png.width + x) * 4;
          png.data[offset] = purple ? 248 : 0;
          png.data[offset + 1] = 0;
          png.data[offset + 2] = purple ? 248 : 0;
          png.data[offset + 3] = 255;
        }
      await fs.writeFile(filePath, PNG.sync.write(png));
    }
    const icon = vscode.Uri.file(filePath);
    this.missing.set(normalizedSize, icon);
    return icon;
  }

  private async emptyIcon(size = ICON_SIZE): Promise<vscode.Uri> {
    const normalizedSize = Math.max(8, Math.round(size));
    const cached = this.empty.get(normalizedSize);
    if (cached) return cached;
    const filePath = path.join(
      this.storageUri.fsPath,
      "material-icons",
      ICON_RENDERER_REVISION,
      `empty-item-icon-${normalizedSize}.png`,
    );
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await fs.access(filePath);
    } catch {
      await fs.writeFile(
        filePath,
        PNG.sync.write(
          new PNG({ width: normalizedSize, height: normalizedSize }),
        ),
      );
    }
    const icon = vscode.Uri.file(filePath);
    this.empty.set(normalizedSize, icon);
    return icon;
  }
}
