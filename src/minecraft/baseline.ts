// 内置原版数据与资源下载共用的 Minecraft 基线; 更新版本时用
// scripts/build-minecraft-catalog.mjs 重新生成 resources/minecraft-<版本>.json 并同步这里
export const MINECRAFT_BASELINE_VERSION = "26.4";
export const MINECRAFT_CLIENT_SHA1 = "4c2bf9e253762186ec9d85a4583ace96caa2a82e";
export const MINECRAFT_CLIENT_SIZE = 42_626_456;
export const MINECRAFT_ASSET_INDEX_ID = "36";
export const MINECRAFT_ASSET_INDEX_SHA1 =
  "d6b9da100a5398e18577c55d30b83c85e9f3adbc";
export const MINECRAFT_ASSET_INDEX_SIZE = 626_816;
export const MINECRAFT_CATALOG_FILE = `minecraft-${MINECRAFT_BASELINE_VERSION}.json`;
