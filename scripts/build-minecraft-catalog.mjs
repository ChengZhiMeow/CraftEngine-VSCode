// 从官方客户端 jar、数据生成器报告与资源索引生成 resources/minecraft-<版本>.json
//
// 用法:
//   java -DbundlerMainClass=net.minecraft.data.Main -jar server.jar --reports --output <datagen>
//   node scripts/build-minecraft-catalog.mjs --version 26.4 --client client.jar \
//     --reports <datagen>/reports --asset-index asset-index.json --out resources/minecraft-26.4.json
//
// 资源索引中的 zh_cn.json / sounds.json 按哈希从 --objects (默认官方 CDN) 下载并校验,
// 也可以用 --assets 指向已解压的 assets 目录 (需含 minecraft/lang/zh_cn.json 与 minecraft/sounds.json)

import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

import AdmZip from "adm-zip";

const DATA_DRIVEN_REGISTRIES = [
  "banner_pattern",
  "cat_variant",
  "damage_type",
  "decorated_pot_pattern",
  "enchantment",
  "frog_variant",
  "jukebox_song",
  "painting_variant",
  "trim_material",
  "trim_pattern",
  "wolf_variant",
];

// 只用于补全的数据驱动注册表; 老版本 jar 里可能没有, 缺少时跳过。
// recipe / worldgen/feature / worldgen/placed_feature 会打开原版引用检查, 故意不收录,
// 以免在其他版本的服务端上误报
const OPTIONAL_DATA_DRIVEN_REGISTRIES = [
  "block_sound_set",
  "cat_sound_variant",
  "chicken_sound_variant",
  "chicken_variant",
  "context_float_provider",
  "context_int_provider",
  "cow_sound_variant",
  "cow_variant",
  "dimension_type",
  "dispense_behavior",
  "instrument",
  "pig_sound_variant",
  "pig_variant",
  "wolf_sound_variant",
  "worldgen/biome",
  "worldgen/structure",
  "zombie_nautilus_variant",
];

// 维度 (Level) 的资源键没有数据文件, 原版固定是这三个
const VANILLA_DIMENSIONS = [
  "minecraft:overworld",
  "minecraft:the_end",
  "minecraft:the_nether",
];

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("--")) throw new Error(`未知参数: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} 缺少值`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  for (const required of ["version", "client", "reports", "asset-index", "out"])
    if (!options[required]) throw new Error(`缺少 --${required}`);
  return options;
}

const sha1 = (buffer) => createHash("sha1").update(buffer).digest("hex");
const byKey = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sortedObject = (entries) =>
  Object.fromEntries([...entries].sort(([left], [right]) => byKey(left, right)));

async function readAssetObject(options, assetIndex, logicalPath) {
  const entry = assetIndex.objects[logicalPath];
  if (!entry) throw new Error(`资源索引缺少 ${logicalPath}`);
  if (options.assets) {
    const local = path.join(options.assets, logicalPath);
    const bytes = await fs.readFile(local);
    if (sha1(bytes) !== entry.hash)
      throw new Error(`${local} 与资源索引哈希不一致`);
    return bytes;
  }
  const base = options.objects ?? "https://resources.download.minecraft.net";
  const response = await fetch(
    `${base}/${entry.hash.slice(0, 2)}/${entry.hash}`,
  );
  if (!response.ok)
    throw new Error(`下载 ${logicalPath} 失败: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha1(bytes) !== entry.hash) throw new Error(`${logicalPath} 哈希校验失败`);
  return bytes;
}

async function readItemComponents(reportsRoot) {
  // 26.2 起报告是 reports/items.json; 26.4 拆成 reports/minecraft/components/item/<路径>.json
  const legacy = path.join(reportsRoot, "items.json");
  if (existsSync(legacy)) {
    const items = JSON.parse(await fs.readFile(legacy, "utf8"));
    return new Map(
      Object.entries(items).map(([id, value]) => [
        id,
        value.components ?? {},
      ]),
    );
  }
  const result = new Map();
  const namespaces = await fs.readdir(reportsRoot, { withFileTypes: true });
  for (const namespace of namespaces) {
    if (!namespace.isDirectory()) continue;
    const root = path.join(reportsRoot, namespace.name, "components", "item");
    if (!existsSync(root)) continue;
    const walk = async (directory) => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".json")) {
          const relative = path
            .relative(root, full)
            .replaceAll(path.sep, "/")
            .replace(/\.json$/u, "");
          const value = JSON.parse(await fs.readFile(full, "utf8"));
          result.set(`${namespace.name}:${relative}`, value.components ?? {});
        }
      }
    };
    await walk(root);
  }
  if (result.size === 0) throw new Error("报告中没有找到物品组件");
  return result;
}

function itemName(components, language, id) {
  const name = components["minecraft:item_name"];
  if (name && typeof name === "object" && typeof name.translate === "string")
    return language[name.translate] ?? name.fallback ?? id;
  if (typeof name === "string") return name;
  return id;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const clientBytes = await fs.readFile(options.client);
  const assetIndexBytes = await fs.readFile(options["asset-index"]);
  const assetIndex = JSON.parse(assetIndexBytes.toString("utf8"));
  const zip = new AdmZip(clientBytes);
  const entries = zip.getEntries().map((entry) => entry.entryName);

  const language = JSON.parse(
    (await readAssetObject(options, assetIndex, "minecraft/lang/zh_cn.json"))
      .toString("utf8"),
  );
  const sounds = JSON.parse(
    (await readAssetObject(options, assetIndex, "minecraft/sounds.json"))
      .toString("utf8"),
  );

  const reportRegistries = JSON.parse(
    await fs.readFile(path.join(options.reports, "registries.json"), "utf8"),
  );
  const registries = new Map();
  for (const [registry, value] of Object.entries(reportRegistries))
    registries.set(registry, Object.keys(value.entries ?? {}).sort(byKey));
  const dataDrivenIds = (name) => {
    const prefix = `data/minecraft/${name}/`;
    return entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".json"))
      .map(
        (entry) =>
          `minecraft:${entry.slice(prefix.length, -".json".length)}`,
      )
      .sort(byKey);
  };
  for (const name of DATA_DRIVEN_REGISTRIES) {
    const key = `minecraft:${name}`;
    if (registries.has(key)) continue;
    const ids = dataDrivenIds(name);
    if (ids.length === 0)
      throw new Error(`客户端 jar 中没有 data/minecraft/${name}/`);
    registries.set(key, ids);
  }
  for (const name of OPTIONAL_DATA_DRIVEN_REGISTRIES) {
    const key = `minecraft:${name}`;
    if (registries.has(key)) continue;
    const ids = dataDrivenIds(name);
    if (ids.length > 0) registries.set(key, ids);
  }
  if (!registries.has("minecraft:dimension"))
    registries.set("minecraft:dimension", [...VANILLA_DIMENSIONS]);

  const components = await readItemComponents(options.reports);
  const itemIds = registries.get("minecraft:item");
  if (!itemIds) throw new Error("报告缺少 minecraft:item 注册表");
  const items = itemIds.map((id) => {
    const itemComponents = components.get(id) ?? {};
    const itemModel = itemComponents["minecraft:item_model"];
    return {
      id,
      name: itemName(itemComponents, language, id),
      itemModel: typeof itemModel === "string" ? itemModel : id,
    };
  });
  const defaultComponents = sortedObject(
    itemIds.map((id) => [id, { components: components.get(id) ?? {} }]),
  );

  // 与历史文件保持一致: models 按 localeCompare 排序, 其余按码元排序
  const assetIds = (prefix, suffix, compare = byKey) =>
    entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(suffix))
      .map(
        (entry) => `minecraft:${entry.slice(prefix.length, -suffix.length)}`,
      )
      .sort(compare);

  const blocksReport = JSON.parse(
    await fs.readFile(path.join(options.reports, "blocks.json"), "utf8"),
  );
  const blockStates = sortedObject(
    Object.entries(blocksReport).map(([id, report]) => {
      const states = report.states ?? [];
      const defaultState = states.find((state) => state.default === true);
      return [
        id,
        {
          properties: report.properties ?? {},
          default: defaultState?.properties ?? {},
          stateCount: states.length,
        },
      ];
    }),
  );

  const soundEvents = sortedObject(
    Object.entries(sounds).map(([event, value]) => [
      `minecraft:${event}`,
      {
        ...(typeof value.subtitle === "string"
          ? {
              subtitle: value.subtitle,
              ...(typeof language[value.subtitle] === "string"
                ? { subtitleText: language[value.subtitle] }
                : {}),
            }
          : {}),
        replace: value.replace === true,
        sounds: value.sounds ?? [],
      },
    ]),
  );
  const soundFiles = sortedObject(
    Object.entries(assetIndex.objects)
      .filter(
        ([logicalPath]) =>
          logicalPath.startsWith("minecraft/sounds/") &&
          logicalPath.endsWith(".ogg"),
      )
      .map(([logicalPath, value]) => [
        `minecraft:${logicalPath.slice("minecraft/sounds/".length, -".ogg".length)}`,
        [value.hash, value.size],
      ]),
  );

  const catalog = {
    minecraftVersion: options.version,
    clientSha1: sha1(clientBytes),
    items,
    itemModels: assetIds("assets/minecraft/items/", ".json"),
    models: assetIds("assets/minecraft/models/", ".json", (left, right) =>
      left.localeCompare(right),
    ),
    textures: assetIds("assets/minecraft/textures/", ".png"),
    registries: sortedObject(registries),
    defaultComponents,
    assetIndexSha1: sha1(assetIndexBytes),
    blockStates,
    soundEvents,
    soundFiles,
  };
  await fs.writeFile(options.out, JSON.stringify(catalog));
  process.stdout.write(
    `${options.out}: ${items.length} items, ${Object.keys(blockStates).length} blocks, ` +
      `${Object.keys(soundEvents).length} sound events, ${registries.size} registries\n`,
  );
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
