import type { OpaqueIdDefinition } from "../model.js";

export type FurnitureVector3 = readonly [x: number, y: number, z: number];

export interface FurnitureSeatDefinition {
  readonly position: FurnitureVector3;
  readonly yaw: number;
  readonly limitedRotation: boolean;
  // CraftEngine SeatConfig#forcePlayerRotation: NaN 表示不调整玩家视角
  readonly forcePlayerRotation: number;
  readonly path: string;
}

export interface FurnitureElementDefinition {
  readonly type: string;
  readonly path: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly position: FurnitureVector3;
  readonly scale: FurnitureVector3;
  readonly translation: FurnitureVector3;
  readonly pitch: number;
  readonly yaw: number;
  readonly item?: string;
  readonly block?: string;
  readonly text?: string;
  readonly externalModel?: string;
  readonly external: boolean;
}

export interface FurnitureHitboxDefinition {
  readonly type: string;
  readonly path: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly position: FurnitureVector3;
  readonly seats: readonly FurnitureSeatDefinition[];
  readonly sourceLabel: string;
  readonly behaviorGenerated: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
  readonly entityType?: string;
  readonly blocksBuilding: boolean;
  readonly canUseItemOn: boolean;
  readonly canBeHitByProjectile: boolean;
  readonly interactive: boolean;
}

export interface FurnitureVariantDefinition {
  readonly name: string;
  readonly elements: readonly FurnitureElementDefinition[];
  readonly hitboxes: readonly FurnitureHitboxDefinition[];
  readonly blueprint?: string;
}

export interface FurnitureBehaviorDefinition {
  readonly type: string;
  readonly path: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly dataKey?: string;
  readonly variantNames: readonly string[];
  readonly hitboxes: readonly FurnitureHitboxDefinition[];
}

export interface FurnitureDefinition extends OpaqueIdDefinition {
  readonly kind: "furniture";
  readonly raw: Readonly<Record<string, unknown>>;
  readonly item: string;
  readonly settingsItemPath?: string;
  readonly variants: ReadonlyMap<string, FurnitureVariantDefinition>;
  readonly behaviors: readonly FurnitureBehaviorDefinition[];
  readonly inlineOwnerItemId?: string;
  // CE 26.11 的 alias: 按 ID 查找家具时可用的别名 (已归一化为小写完整标识符);
  // 只在没有同 ID 的真实家具时生效
  readonly aliases?: readonly string[];
}

// 家具 ID 是否指向该家具: 真实 ID 优先, 别名只在没有同 ID 的真实家具时生效 (由调用方判断)
export function furnitureHasAlias(
  definition: Pick<FurnitureDefinition, "aliases">,
  id: string,
): boolean {
  return definition.aliases?.includes(id) ?? false;
}

// 按 CE 的规则查找家具: 先找真实 ID, 找不到再找别名 (先加载的别名优先)
export function findFurnitureById<
  T extends Pick<FurnitureDefinition, "id" | "aliases">,
>(furniture: readonly T[], id: string): T | undefined {
  return (
    furniture.find((entry) => entry.id === id) ??
    furniture.find((entry) => furnitureHasAlias(entry, id))
  );
}
