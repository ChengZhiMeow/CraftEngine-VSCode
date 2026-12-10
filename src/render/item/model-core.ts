import { isRecord, isUnknownArray } from "../shared/runtime.js";

export interface MergedLegacyModel extends Record<string, unknown> {
  readonly textures?: Readonly<Record<string, unknown>>;
  readonly display?: Readonly<Record<string, unknown>>;
  readonly elements?: readonly unknown[];
  readonly __id: string;
  readonly __generated: boolean;
}

export function namespaced(value: unknown, fallback = "minecraft"): string {
  if (typeof value !== "string" || value.length === 0) return "";
  return value.includes(":") ? value : `${fallback}:${value}`;
}

export function mergeLegacyModel(
  models: Readonly<Record<string, unknown>> | null | undefined,
  id: string,
  stack: readonly string[] = [],
): MergedLegacyModel | undefined {
  const canonical = namespaced(id);
  if (!canonical || stack.includes(canonical)) return undefined;
  const own = models?.[canonical];
  if (!isRecord(own)) return undefined;

  let parent: Readonly<Record<string, unknown>> | undefined = {};
  if (typeof own.parent === "string") {
    if (own.parent.startsWith("builtin/")) {
      parent = {
        __generated:
          own.parent.includes("generated") || own.parent.includes("handheld"),
      };
    } else {
      parent = mergeLegacyModel(models, namespaced(own.parent), [
        ...stack,
        canonical,
      ]);
      if (!parent) return undefined;
    }
  }

  return {
    ...parent,
    ...own,
    textures: {
      ...(isRecord(parent.textures) ? parent.textures : {}),
      ...(isRecord(own.textures) ? own.textures : {}),
    },
    display: {
      ...(isRecord(parent.display) ? parent.display : {}),
      ...(isRecord(own.display) ? own.display : {}),
    },
    ...(isUnknownArray(own.elements)
      ? { elements: own.elements }
      : isUnknownArray(parent.elements)
        ? { elements: parent.elements }
        : {}),
    __id: canonical,
    __generated:
      (typeof own.parent === "string" &&
        (own.parent.includes("generated") ||
          own.parent.includes("handheld"))) ||
      parent.__generated === true,
  };
}

function textureToken(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value)) return textureToken(value.sprite);
  return undefined;
}

export function resolveTextureReference(
  model: MergedLegacyModel | undefined,
  value: unknown,
  seen = new Set<string>(),
): string | undefined {
  const token = textureToken(value);
  if (!token) return undefined;
  if (!token.startsWith("#")) return namespaced(token);
  const key = token.slice(1);
  if (!key || seen.has(key)) return undefined;
  seen.add(key);
  return resolveTextureReference(model, model?.textures?.[key], seen);
}

const DIRECT_BLOCK_DISPLAY: Readonly<
  Record<string, Readonly<Record<string, readonly number[]>>>
> = Object.freeze({
  gui: {
    rotation: [30, 225, 0],
    translation: [0, 0, 0],
    scale: [0.625, 0.625, 0.625],
  },
  ground: {
    rotation: [0, 0, 0],
    translation: [0, 3, 0],
    scale: [0.25, 0.25, 0.25],
  },
  fixed: {
    rotation: [0, 0, 0],
    translation: [0, 0, 0],
    scale: [0.5, 0.5, 0.5],
  },
  on_shelf: { rotation: [0, 180, 0], translation: [0, 0, 0], scale: [1, 1, 1] },
  thirdperson_righthand: {
    rotation: [75, 45, 0],
    translation: [0, 2.5, 0],
    scale: [0.375, 0.375, 0.375],
  },
  firstperson_righthand: {
    rotation: [0, 45, 0],
    translation: [0, 0, 0],
    scale: [0.4, 0.4, 0.4],
  },
  firstperson_lefthand: {
    rotation: [0, 225, 0],
    translation: [0, 0, 0],
    scale: [0.4, 0.4, 0.4],
  },
});

export function displayTransformFor(
  model: MergedLegacyModel | Readonly<Record<string, unknown>> | undefined,
  context: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(model)) return undefined;
  const display = isRecord(model.display) ? model.display : {};
  const direct = display[context];
  if (isRecord(direct)) return direct;
  const rightHandContext =
    context === "thirdperson_lefthand"
      ? "thirdperson_righthand"
      : context === "firstperson_lefthand"
        ? "firstperson_righthand"
        : undefined;
  const rightHand = rightHandContext ? display[rightHandContext] : undefined;
  if (isRecord(rightHand)) return rightHand;
  if (model["craftengine:direct_render"] === true) {
    return (
      DIRECT_BLOCK_DISPLAY[context] ||
      (rightHandContext ? DIRECT_BLOCK_DISPLAY[rightHandContext] : undefined)
    );
  }
  return undefined;
}

  // 模型位移要除以 8, 除以 16 会让模型只移动一半
export function displayTransformValues(
  transform: Readonly<Record<string, unknown>> | undefined,
  leftHand = false,
): Readonly<{
  rotation: readonly number[];
  translation: readonly number[];
  scale: readonly number[];
}> {
  const rotation = isUnknownArray(transform?.rotation)
    ? transform.rotation
    : [0, 0, 0];
  const translation = isUnknownArray(transform?.translation)
    ? transform.translation
    : [0, 0, 0];
  const scale = isUnknownArray(transform?.scale) ? transform.scale : [1, 1, 1];
  return {
    rotation: rotation.map(
      (value, index) => (Number(value) || 0) * (leftHand && index > 0 ? -1 : 1),
    ),
    translation: translation.map((value, index) =>
      Math.max(
        -10,
        Math.min(
          10,
          ((Number(value) || 0) * (leftHand && index === 0 ? -1 : 1)) / 8,
        ),
      ),
    ),
    scale: scale.map((value) => Math.max(-4, Math.min(4, Number(value) || 0))),
  };
}

export function bakedFaceVertices(
  direction: string,
  from: readonly number[],
  to: readonly number[],
): readonly (readonly number[])[] {
  const [x0 = 0, y0 = 0, z0 = 0] = from.map(Number);
  const [x1 = 0, y1 = 0, z1 = 0] = to.map(Number);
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

export function bakedFaceUvs(
  uv: readonly number[],
  rotation?: unknown,
): readonly (readonly number[])[] {
  const [u0 = 0, v0 = 0, u1 = 16, v1 = 16] = uv.map(Number);
  const values = [
    [u0, 16 - v0],
    [u0, 16 - v1],
    [u1, 16 - v1],
    [u1, 16 - v0],
  ];
  const turns = ((((Number(rotation) || 0) / 90) % 4) + 4) % 4;
  return values.map((_, index) =>
    values[(index + turns) % 4]!.map((value) => value / 16),
  );
}

// 模型 elements 的元素级规则, 与 Minecraft 26.4 client/resources/model/cuboid 一致

/** 面的 texture 可以是 "#引用" 字符串, 也可以是 {sprite, force_translucent} 对象 (26.x Material) */
export function isFaceTexture(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (isRecord(value) && typeof value.sprite === "string")
  );
}

/** FaceBakery.defaultFaceUV: 面没有写 uv 时的默认取值 */
export function vanillaDefaultUv(
  direction: string,
  from: readonly number[],
  to: readonly number[],
): number[] {
  const [fromX = 0, fromY = 0, fromZ = 0] = from;
  const [toX = 16, toY = 16, toZ = 16] = to;
  switch (direction) {
    case "down":
      return [fromX, 16 - toZ, toX, 16 - fromZ];
    case "up":
      return [fromX, fromZ, toX, toZ];
    case "south":
      return [fromX, 16 - toY, toX, 16 - fromY];
    case "west":
      return [fromZ, 16 - toY, toZ, 16 - fromY];
    case "east":
      return [16 - toZ, 16 - toY, 16 - fromZ, 16 - fromY];
    default:
      return [16 - toX, 16 - toY, 16 - fromX, 16 - fromY];
  }
}

type Vector3Tuple = readonly [number, number, number];

function rotateAroundX([x, y, z]: Vector3Tuple, angle: number): Vector3Tuple {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x, y * cosine - z * sine, y * sine + z * cosine];
}

function rotateAroundY([x, y, z]: Vector3Tuple, angle: number): Vector3Tuple {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x * cosine + z * sine, y, -x * sine + z * cosine];
}

function rotateAroundZ([x, y, z]: Vector3Tuple, angle: number): Vector3Tuple {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return [x * cosine - y * sine, x * sine + y * cosine, z];
}

export interface ElementRotation {
  /** 旋转中心, 模型像素坐标 */
  readonly origin: Vector3Tuple;
  /** 弧度, 按 Z·Y·X 组合 (先绕 X, 再 Y, 最后 Z), 对应 three.js 的 Euler 顺序 "ZYX" */
  readonly angles: Vector3Tuple;
  /** rescale 的逐轴缩放, 在旋转之前作用 */
  readonly scale: Vector3Tuple;
}

/** 按 ZYX 欧拉角旋转向量 (JOML rotationZYX) */
export function rotateElementVector(
  vector: Vector3Tuple,
  angles: Vector3Tuple,
): Vector3Tuple {
  return rotateAroundZ(
    rotateAroundY(rotateAroundX(vector, angles[0]), angles[1]),
    angles[2],
  );
}

/** rotateElementVector 的逆变换 */
export function inverseRotateElementVector(
  vector: Vector3Tuple,
  angles: Vector3Tuple,
): Vector3Tuple {
  return rotateAroundX(
    rotateAroundY(rotateAroundZ(vector, -angles[2]), -angles[1]),
    -angles[0],
  );
}

/**
 * CuboidModelElement.getRotation / CuboidRotation:
 * 旧写法 {origin, axis, angle, rescale} (axis 不区分大小写), 26.x 新增欧拉写法 {origin, x, y, z, rescale}。
 * rescale 的逐轴系数是 1 / max(|R·单位轴| 的分量)
 */
export function elementRotation(value: unknown): ElementRotation | undefined {
  if (!isRecord(value)) return undefined;
  const origin: Vector3Tuple = isUnknownArray(value.origin)
    ? [
        Number(value.origin[0]) || 0,
        Number(value.origin[1]) || 0,
        Number(value.origin[2]) || 0,
      ]
    : [8, 8, 8];
  const radians = (degrees: unknown): number =>
    ((Number(degrees) || 0) * Math.PI) / 180;
  let angles: Vector3Tuple;
  if (value.axis !== undefined || value.angle !== undefined) {
    const axis = typeof value.axis === "string" ? value.axis.toLowerCase() : "";
    const angle = radians(value.angle);
    angles =
      axis === "x"
        ? [angle, 0, 0]
        : axis === "y"
          ? [0, angle, 0]
          : axis === "z"
            ? [0, 0, angle]
            : [0, 0, 0];
  } else angles = [radians(value.x), radians(value.y), radians(value.z)];
  if (angles.every((angle) => angle === 0)) return undefined;
  let scale: Vector3Tuple = [1, 1, 1];
  if (value.rescale === true) {
    const factor = (unit: Vector3Tuple): number => {
      const largest = Math.max(
        ...rotateElementVector(unit, angles).map(Math.abs),
      );
      return largest > 1e-6 ? 1 / largest : 1;
    };
    scale = [factor([1, 0, 0]), factor([0, 1, 0]), factor([0, 0, 1])];
  }
  return { origin, angles, scale };
}

const SHADE_DIRECTION_NORMALS: Readonly<Record<string, Vector3Tuple>> = {
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
};

/**
 * 26.3 起元素不再读 shade, 改为 shade_direction_override: 按指定方向计算明暗 (不随元素旋转)。
 * 返回元素局部坐标里的法线, 外层套上元素旋转后正好朝向指定方向
 */
export function shadeOverrideNormal(
  element: Readonly<Record<string, unknown>>,
  rotation: ElementRotation | undefined,
): Vector3Tuple | undefined {
  const direction = element.shade_direction_override;
  if (typeof direction !== "string") return undefined;
  const normal = SHADE_DIRECTION_NORMALS[direction];
  if (normal === undefined) return undefined;
  return rotation === undefined
    ? normal
    : inverseRotateElementVector(normal, rotation.angles);
}

/** ItemModelGenerator: 只认 layer0..layer4, 按数字顺序, 遇到第一个缺失的层就停止; 层号即 tintindex */
export function generatedLayerKeys(
  textures: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const keys: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const key = `layer${index}`;
    if (textures?.[key] === undefined) break;
    keys.push(key);
  }
  return keys;
}

/** 色调源 default 的取值: ARGB 整数或 [r, g, b] (0..1 小数; 写成 0..255 也兼容) */
export function tintDefaultColor(
  tint: Readonly<Record<string, unknown>>,
): number | undefined {
  const value = tint.default;
  if (typeof value === "number") return value & 0xffffff;
  if (isUnknownArray(value) && value.length >= 3) {
    const scale = value.some((entry) => Number(entry) > 1) ? 1 : 255;
    const channel = (index: number): number =>
      Math.max(0, Math.min(255, Math.round(Number(value[index]) * scale))) || 0;
    return (channel(0) << 16) | (channel(1) << 8) | channel(2);
  }
  return undefined;
}
