// 把旧版客户端里有、当前基线已删除的原版贴图/模型/物品模型写进 catalog 的 legacy* 字段
//   node scripts/add-legacy-assets.mjs resources/minecraft-26.4.json <旧版 assets/minecraft 目录>...
import { promises as fs } from "node:fs";
import path from "node:path";

const [catalogPath, ...roots] = process.argv.slice(2);
if (!catalogPath || roots.length === 0) {
  console.error(
    "usage: add-legacy-assets.mjs <catalog.json> <assets/minecraft>...",
  );
  process.exit(1);
}

async function walk(directory, extension, prefix = "") {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const result = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      result.push(
        ...(await walk(path.join(directory, entry.name), extension, relative)),
      );
    else if (entry.name.endsWith(extension))
      result.push(`minecraft:${relative.slice(0, -extension.length)}`);
  }
  return result;
}

const catalog = JSON.parse(await fs.readFile(catalogPath, "utf8"));
const kinds = [
  ["legacyTextures", "textures", "textures", ".png"],
  ["legacyModels", "models", "models", ".json"],
  ["legacyItemModels", "itemModels", "items", ".json"],
];
for (const [field, current, folder, extension] of kinds) {
  const present = new Set(catalog[current]);
  const legacy = new Set();
  for (const root of roots)
    for (const id of await walk(path.join(root, folder), extension))
      if (!present.has(id)) legacy.add(id);
  catalog[field] = [...legacy].sort();
  console.log(`${field}: ${catalog[field].length}`);
}
await fs.writeFile(catalogPath, JSON.stringify(catalog));
