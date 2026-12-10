import type {
  SchemaContext,
  SchemaField,
  SchemaValueProvider,
} from "./types.js";
import {
  normalizeConfigPath,
  normalizeConfigPathSegment,
} from "../../util/configPath.js";
import { isListIndex, pathStartsWith } from "../../util/paths.js";
import {
  numberProviderAllowsNestedField,
  numberProviderFields as sharedNumberProviderFields,
  resolveNumberProviderType,
} from "../number-provider/schema.js";
import { LEGACY_CONFIG_VERSION } from "../files/standalone.js";
import { CURRENT_CONFIG_VERSION } from "../registry/legacyKeys.js";
import { ITEM_DATA_FIELDS, itemFieldsForContext } from "../item/schema.js";
import { NON_NETWORK_ITEM_PROCESSORS } from "../item/parser.js";

import { Messages } from "../../messages.js";

interface FieldOptions {
  readonly aliases?: readonly string[];
  readonly snippet?: string;
  readonly valueProvider?: SchemaValueProvider;
  readonly values?: readonly string[];
  readonly valueDetails?: Readonly<Record<string, string>>;
  readonly optionalDependency?: string;
  readonly registry?: string;
  readonly required?: boolean;
}

function field(
  label: string,
  detail: string,
  options: FieldOptions = {},
): SchemaField {
  return {
    label,
    semantic: label.replaceAll("-", "_").replace(/#.*$/u, ""),
    aliases: options.aliases ?? [],
    detail,
    snippet: options.snippet ?? `${label}: \${0}`,
    ...(options.valueProvider === undefined
      ? {}
      : { valueProvider: options.valueProvider }),
    ...(options.values === undefined ? {} : { values: options.values }),
    ...(options.valueDetails === undefined
      ? {}
      : { valueDetails: options.valueDetails }),
    ...(options.optionalDependency === undefined
      ? {}
      : { optionalDependency: options.optionalDependency }),
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.required === undefined ? {} : { required: options.required }),
  };
}

function mapping(
  label: string,
  detail: string,
  options: FieldOptions = {},
): SchemaField {
  return field(label, detail, {
    ...options,
    snippet: options.snippet ?? `${label}:\n  \${0}`,
  });
}

function list(
  label: string,
  detail: string,
  options: FieldOptions = {},
): SchemaField {
  return field(label, detail, {
    ...options,
    snippet: options.snippet ?? `${label}:\n  - \${0}`,
  });
}

function bool(
  label: string,
  detail: string,
  aliases: readonly string[] = [],
): SchemaField {
  return field(label, detail, {
    aliases,
    valueProvider: "boolean",
    values: ["true", "false"],
  });
}

function number(
  label: string,
  detail: string,
  options: FieldOptions = {},
): SchemaField {
  return field(label, detail, { ...options, valueProvider: "number" });
}

function enumField(
  label: string,
  detail: string,
  values: readonly string[],
  options: Omit<FieldOptions, "values"> = {},
): SchemaField {
  return field(label, detail, { ...options, values });
}

const requiredMapping = (
  label: string,
  detail: string,
  aliases: readonly string[] = [],
): SchemaField => mapping(label, detail, { aliases, required: true });
const requiredString = (
  label: string,
  detail: string,
  aliases: readonly string[] = [],
): SchemaField => field(label, detail, { aliases, required: true });

export const CONFIG_FILE_TOP_LEVEL_FIELDS: readonly SchemaField[] = [
  field("___version___", "配置格式版本；旧版本号会被 CraftEngine 自动升级", {
    aliases: ["config-version"],
    values: [String(CURRENT_CONFIG_VERSION), LEGACY_CONFIG_VERSION],
    required: true,
    snippet: `___version___: "${CURRENT_CONFIG_VERSION}"`,
  }),
  bool("metrics", Messages.src.config.schema.configFile.text0002),
  bool("update-checker", Messages.src.config.schema.configFile.text0003),
  field("forced-locale", Messages.src.config.schema.configFile.text0004),
  mapping("storage", "数据存储后端；用于资源包偏好等数据, 修改后需要重启"),
  mapping("resource-pack", Messages.src.config.schema.configFile.text0005),
  mapping("item", Messages.src.config.schema.configFile.text0006),
  mapping("equipment", Messages.src.config.schema.configFile.text0007),
  mapping("block", Messages.src.config.schema.configFile.text0008),
  mapping("furniture", Messages.src.config.schema.configFile.text0009),
  mapping("emoji", Messages.src.config.schema.configFile.text0010),
  mapping("entity", "外部实体来源和实时实体追踪设置"),
  mapping("image", Messages.src.config.schema.configFile.text0012),
  mapping("network", Messages.src.config.schema.configFile.text0013),
  mapping("recipe", Messages.src.config.schema.configFile.text0014),
  mapping("attribute", "自定义属性系统与生命值显示缩放"),
  mapping("damage-indicator", "浮动伤害数字及显示方案"),
  mapping("gui", Messages.src.config.schema.configFile.text0015),
  mapping("chunk-system", Messages.src.config.schema.configFile.text0016),
  mapping(
    "client-optimization",
    Messages.src.config.schema.configFile.text0017,
    { optionalDependency: "Premium" },
  ),
  mapping("bedrock", Messages.src.config.schema.configFile.text0020),
  mapping("misc", Messages.src.config.schema.configFile.text0018),
  mapping("scripting", "JavaScript 脚本引擎设置"),
  mapping("debug", Messages.src.config.schema.configFile.text0019),
];

export const CONFIG_STORAGE_TYPES = [
  "none",
  "json",
  "sqlite",
  "h2",
  "mysql",
  "mariadb",
  "postgresql",
  "mongodb",
] as const;

export const CONFIG_STORAGE_TYPE_DETAILS = {
  none: "不保存任何数据；资源包偏好等不会持久化, 不读取其他字段",
  json: "把数据保存到插件数据目录下的 JSON 文件",
  sqlite: "内置 SQLite；单连接且不读取用户名和密码",
  h2: "嵌入式 H2；用户名缺键回退 sa",
  mysql: "MySQL 服务端；需要 url、username、password",
  mariadb: "MariaDB 服务端；需要 url、username、password",
  postgresql: "PostgreSQL 服务端；需要 url、username、password",
  mongodb: "MongoDB 服务端；需要 url、username、password",
} satisfies Readonly<Record<(typeof CONFIG_STORAGE_TYPES)[number], string>>;

export const CONFIG_PACK_TYPES = [
  "none",
  "self",
  "external",
  "lobfile",
  "mcpacks",
  "s3",
  "openlist",
  "alist",
  "dropbox",
  "onedrive",
  "gitlab",
  "self_forward",
] as const;

export const CONFIG_PACK_TYPE_DETAILS = {
  none: "不托管资源包；不生成下载链接",
  self: "由内置 HTTP 服务器托管；仅消费 storage_path",
  external: "直接使用已有的公开下载 URL；不上传",
  lobfile: "托管到 LobFile",
  mcpacks: "托管到 MCPacks",
  s3: "托管到 S3 兼容对象存储",
  openlist: "托管到 OpenList",
  alist: "托管到 AList",
  dropbox: "托管到 Dropbox",
  onedrive: "托管到 OneDrive",
  gitlab: "托管到 GitLab",
  self_forward: "由反向代理转发到另一台 CraftEngine 服务器",
} satisfies Readonly<Record<(typeof CONFIG_PACK_TYPES)[number], string>>;

export const CONFIG_WORKFLOW_STEP_TYPES = [
  "generate",
  "load_zip",
  "export",
  "packsquash",
  "validate",
  "optimize",
  "zip",
  "upload",
  "send_pack",
  "generate_bedrock_pack",
] as const;

export const CONFIG_WORKFLOW_STEP_TYPE_DETAILS = {
  generate: "生成资源包；可选 description 与 map_compatibility",
  load_zip: "载入已有 ZIP 作为后续步骤的输入；需要 path",
  export: "把当前资源包导出到 path",
  packsquash: "调用外部 PackSquash；可用 executable、config、timeout",
  validate: "校验并修复资源包",
  optimize: "无损优化 PNG 与 JSON",
  zip: "打包为最终 ZIP；可用 path、protection、store-png",
  upload: "上传 ZIP 到指定资源包；需要 pack 与 path",
  send_pack: "向在线玩家发送指定资源包；需要 pack",
  generate_bedrock_pack:
    "把 Java 资源包 ZIP 转换为基岩版数据文件；需要 input 与 output, 运行时需要 1.21.4+",
} satisfies Readonly<
  Record<(typeof CONFIG_WORKFLOW_STEP_TYPES)[number], string>
>;

const WORKFLOW_STEP_TYPE_SNIPPET = `type: \${1|${CONFIG_WORKFLOW_STEP_TYPES.join(",")}|}`;

export const CONFIG_PATH_MATCHER_TYPES = [
  "any_of",
  "all_of",
  "inverted",
  "contains",
  "exact",
  "filename",
  "pattern",
  "parent_path_suffix",
  "parent_path_prefix",
] as const;

export const CONFIG_PATH_MATCHER_TYPE_DETAILS = {
  any_of: Messages.src.config.schema.configFile.text0031,
  all_of: Messages.src.config.schema.configFile.text0032,
  inverted: Messages.src.config.schema.configFile.text0033,
  contains: Messages.src.config.schema.configFile.text0034,
  exact: Messages.src.config.schema.configFile.text0035,
  filename: Messages.src.config.schema.configFile.text0036,
  pattern: Messages.src.config.schema.configFile.text0037,
  parent_path_suffix: Messages.src.config.schema.configFile.text0038,
  parent_path_prefix: Messages.src.config.schema.configFile.text0039,
} satisfies Readonly<
  Record<(typeof CONFIG_PATH_MATCHER_TYPES)[number], string>
>;

export const CONFIG_CONFLICT_RESOLUTION_TYPES = [
  "retain_matching",
  "merge_json",
  "merge_atlas",
  "merge_font",
  "merge_pack_mcmeta",
  "merge_legacy_model",
  "conditional",
] as const;

export const CONFIG_CONFLICT_RESOLUTION_TYPE_DETAILS = {
  retain_matching: Messages.src.config.schema.configFile.text0040,
  merge_json: Messages.src.config.schema.configFile.text0041,
  merge_atlas: Messages.src.config.schema.configFile.text0042,
  merge_font: Messages.src.config.schema.configFile.text0043,
  merge_pack_mcmeta: Messages.src.config.schema.configFile.text0044,
  merge_legacy_model: Messages.src.config.schema.configFile.text0045,
  conditional: Messages.src.config.schema.configFile.text0046,
} satisfies Readonly<
  Record<(typeof CONFIG_CONFLICT_RESOLUTION_TYPES)[number], string>
>;

const BOOLEAN_FIELDS = (
  names: readonly string[],
  suffix = "",
): readonly SchemaField[] =>
  names.map((name) =>
    bool(name, Messages.src.config.schema.configFile.text0047(name, suffix)),
  );

const RESOURCE_PACK_FIELDS: readonly SchemaField[] = [
  mapping(
    "workflows",
    "命名工作流集合；用 /ce workflow <name> 手动运行, 或由 trigger 触发",
  ),
  mapping(
    "packs",
    "以资源包 ID 为键的托管配置；选中的包按配置顺序发送",
  ),
  mapping(
    "presets",
    "以预设名为键的资源包 ID 列表；玩家用 /pack preset <name> 应用",
  ),
  mapping("self-host", "self 类型资源包的内置 HTTP 服务器设置"),
  mapping("supported-version", Messages.src.config.schema.configFile.text0049),
  field("description", Messages.src.config.schema.configFile.text0050),
  field("overlay-format", Messages.src.config.schema.configFile.text0051),
  bool("generate-mod-assets", Messages.src.config.schema.configFile.text0052),
  list(
    "merge-external-folders",
    Messages.src.config.schema.configFile.text0053,
  ),
  list(
    "merge-external-zip-files",
    Messages.src.config.schema.configFile.text0054,
  ),
  list(
    "exclude-files",
    "按相对路径完整匹配要排除文件的 Java 正则列表；路径用 / 分隔, 同时作用于资源包目录与合并的外部目录/ZIP",
    { snippet: "exclude-files:\n  - '${0:assets/minecraft/textures/block/.*[.]png}'" },
  ),
  list(
    "exclude-file-extensions",
    Messages.src.config.schema.configFile.text0055,
  ),
  bool(
    "cache-resource-files",
    "在内存中缓存资源文件以加速资源包生成",
  ),
  bool(
    "remove-tinted-leaves-particle",
    Messages.src.config.schema.configFile.text0056,
  ),
  bool("override-uniform-font", Messages.src.config.schema.configFile.text0057),
  bool("exclude-core-shaders", Messages.src.config.schema.configFile.text0058),
  mapping("validation", Messages.src.config.schema.configFile.text0059),
  mapping("optimization", Messages.src.config.schema.configFile.text0060),
  mapping("pack-squash", Messages.src.config.schema.configFile.text0062),
  mapping("protection", Messages.src.config.schema.configFile.text0063, {
    optionalDependency: "Premium",
  }),
  mapping("delivery", Messages.src.config.schema.configFile.text0064),
  list(
    "duplicated-files-handler",
    Messages.src.config.schema.configFile.text0065,
  ),
];

const DELIVERY_FIELDS: readonly SchemaField[] = [
  field("prompt", Messages.src.config.schema.configFile.text0066),
  bool("send-on-join", Messages.src.config.schema.configFile.text0067),
  bool("kick-if-declined", Messages.src.config.schema.configFile.text0068),
  bool(
    "kick-if-failed-to-apply",
    Messages.src.config.schema.configFile.text0069,
  ),
  bool(
    "strict-player-uuid-validation",
    Messages.src.config.schema.configFile.text0070,
  ),
  mapping("proxy", Messages.src.config.schema.configFile.text0074),
];

const PROTECTION_FIELDS: readonly SchemaField[] = [
  mapping("crash-tools", Messages.src.config.schema.configFile.text0077),
  bool("incorrect-crc", Messages.src.config.schema.configFile.text0078),
  bool("fake-file-size", Messages.src.config.schema.configFile.text0079),
  bool("escape-json", Messages.src.config.schema.configFile.text0080),
  bool("fake-directory", Messages.src.config.schema.configFile.text0081),
  bool("break-texture", Messages.src.config.schema.configFile.text0082),
  mapping("obfuscation", Messages.src.config.schema.configFile.text0083, {
    optionalDependency: "Premium",
  }),
];

const OBFUSCATION_FIELDS: readonly SchemaField[] = [
  bool("enable", Messages.src.config.schema.configFile.text0084),
  number("seed", Messages.src.config.schema.configFile.text0085),
  mapping("item-model", Messages.src.config.schema.configFile.text0086),
  mapping("overlay", Messages.src.config.schema.configFile.text0087),
  mapping("namespace", Messages.src.config.schema.configFile.text0088),
  mapping("path", Messages.src.config.schema.configFile.text0089),
  mapping("atlas", Messages.src.config.schema.configFile.text0090),
  list("bypass-textures", Messages.src.config.schema.configFile.text0091),
  list("bypass-models", Messages.src.config.schema.configFile.text0092),
  list("bypass-sounds", Messages.src.config.schema.configFile.text0093),
  list("bypass-item-models", Messages.src.config.schema.configFile.text0094),
  list("bypass-equipments", Messages.src.config.schema.configFile.text0095),
];

const ITEM_FIELDS: readonly SchemaField[] = [
  bool("client-bound-model", Messages.src.config.schema.configFile.text0096),
  bool("always-use-item-model", Messages.src.config.schema.configFile.text0097),
  bool(
    "always-use-custom-model-data",
    Messages.src.config.schema.configFile.text0098,
  ),
  bool(
    "always-generate-model-overrides",
    Messages.src.config.schema.configFile.text0099,
  ),
  bool(
    "collect-legacy-custom-model-data",
    "从合并资源包的 assets/minecraft/models/item/*.json 收集只含数字 custom_model_data 谓词的旧版 overrides, 转成 1.21.4+ 物品模型；默认配置为 true, 缺键回退 false",
  ),
  bool("non-italic-tag", Messages.src.config.schema.configFile.text0100),
  field("default-material", Messages.src.config.schema.configFile.text0101, {
    valueProvider: "material",
  }),
  mapping("break-power", "按物品 ID 覆盖原版物品的方块破坏等级"),
  mapping("update-triggers", Messages.src.config.schema.configFile.text0102),
  mapping(
    "custom-model-data-starting-value",
    Messages.src.config.schema.configFile.text0103,
  ),
  mapping(
    "default-drop-display",
    Messages.src.config.schema.configFile.text0104,
  ),
  mapping("data-fixer-upper", Messages.src.config.schema.configFile.text0105),
  list(
    "global-network-processors",
    "全局应用到发往客户端物品的网络物品处理器；priority 越小越先执行, 内置处理器为 0",
    {
      snippet:
        "global-network-processors:\n  - priority: ${1:100}\n    data:\n      ${0}",
    },
  ),
];

const GLOBAL_NETWORK_PROCESSOR_FIELDS: readonly SchemaField[] = [
  number(
    "priority",
    "执行优先级；越小越先执行, 内置处理器为 0, 同优先级按配置顺序, 缺键回退 100",
  ),
  mapping(
    "data",
    "全局应用的物品数据处理器；只能使用支持网络发送的处理器",
    { required: true },
  ),
];

// item.global-network-processors[].data 只接受实现了 NetworkItemProcessor 的处理器
// (GlobalNetworkItemProcessors.java:36-53 → ItemProcessors.collectNetworkProcessors)
const NETWORK_ITEM_DATA_FIELDS: readonly SchemaField[] = ITEM_DATA_FIELDS.filter(
  (candidate) => !NON_NETWORK_ITEM_PROCESSORS.has(candidate.semantic),
);

const BLOCK_FIELDS: readonly SchemaField[] = [
  number("serverside-blocks", Messages.src.config.schema.configFile.text0106),
  mapping("sound-system", Messages.src.config.schema.configFile.text0107),
  bool(
    "simplify-adventure-break-check",
    Messages.src.config.schema.configFile.text0108,
  ),
  bool(
    "simplify-adventure-place-check",
    Messages.src.config.schema.configFile.text0109,
  ),
  mapping("light-system", Messages.src.config.schema.configFile.text0110),
  mapping(
    "deceive-bukkit-material",
    Messages.src.config.schema.configFile.text0111,
  ),
  bool(
    "inject-bukkit-material",
    Messages.src.config.schema.configFile.text0112,
  ),
  mapping("predict-breaking", Messages.src.config.schema.configFile.text0113),
];

const OFFSET_CHARACTER_FIELDS: readonly SchemaField[] = [
  bool("enable", Messages.src.config.schema.configFile.text0114),
  field("font", Messages.src.config.schema.configFile.text0115),
  ...[
    "-1",
    "-2",
    "-3",
    "-4",
    "-5",
    "-6",
    "-7",
    "-8",
    "-9",
    "-10",
    "-11",
    "-12",
    "-13",
    "-14",
    "-15",
    "-16",
    "-32",
    "-48",
    "-64",
    "-128",
    "-256",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10",
    "11",
    "12",
    "13",
    "14",
    "15",
    "16",
    "32",
    "48",
    "64",
    "128",
    "256",
  ].map((key) =>
    field(key, Messages.src.config.schema.configFile.text0116(key)),
  ),
];

const GUI_PAGE_NAVIGATION_FIELDS: readonly SchemaField[] = [
  requiredMapping("next", Messages.src.config.schema.configFile.text0117),
  requiredMapping("previous", Messages.src.config.schema.configFile.text0118),
];
const GUI_AVAILABLE_FIELDS: readonly SchemaField[] = [
  requiredString("available", Messages.src.config.schema.configFile.text0119),
  requiredString(
    "not-available",
    Messages.src.config.schema.configFile.text0120,
  ),
];

const GUI_RECIPE_KINDS = [
  "none",
  "blasting",
  "smelting",
  "smoking",
  "campfire-cooking",
  "crafting",
  "stonecutting",
  "smithing-transform",
  "brewing",
] as const;

const STORAGE_FIELDS: readonly SchemaField[] = [
  enumField("type", "数据存储后端类型；修改后需要重启", CONFIG_STORAGE_TYPES, {
    valueDetails: CONFIG_STORAGE_TYPE_DETAILS,
    snippet: `type: \${1|${CONFIG_STORAGE_TYPES.join(",")}|}`,
  }),
  field("url", "JDBC 连接 URL；相对路径以服务器工作目录为基准", {
    snippet: 'url: "jdbc:sqlite:./plugins/CraftEngine/data.db"',
  }),
  field("username", "数据库用户名；H2 缺键回退 sa"),
  field("password", "数据库密码；缺键回退空字符串"),
  number("pool_size", "连接池大小；SQLite 强制为 1, 缺键回退 4", {
    aliases: ["pool-size"],
  }),
  field(
    "directory",
    "仅 json 后端使用；相对路径以插件数据目录为基准, 缺键回退 data/json",
  ),
];

const SELF_RATE_LIMIT_FIELDS: readonly SchemaField[] = [
  field("qps_per_ip", Messages.src.config.schema.configFile.text0347, {
    aliases: ["qps-per-ip"],
  }),
  number(
    "max_bandwidth_per_second",
    Messages.src.config.schema.configFile.text0348,
    {
      aliases: ["max-bandwidth-per-second"],
    },
  ),
  number(
    "min_download_speed_per_player",
    Messages.src.config.schema.configFile.text0349,
    {
      aliases: ["min-download-speed-per-player"],
    },
  ),
];

const SELF_HOST_FIELDS: readonly SchemaField[] = [
  field("ip", Messages.src.config.schema.configFile.text0295, {
    snippet: "ip: ${1:auto}",
  }),
  enumField("port", Messages.src.config.schema.configFile.text0296, ["auto"]),
  field("url", Messages.src.config.schema.configFile.text0297),
  // CraftEngine 只按字符串读取, 不做取值校验, 因此这里不限定候选取值
  field("protocol", Messages.src.config.schema.configFile.text0298),
  bool(
    "deny_non_minecraft_request",
    Messages.src.config.schema.configFile.text0299,
    ["deny-non-minecraft-request"],
  ),
  bool("one_time_token", Messages.src.config.schema.configFile.text0300, [
    "one-time-token",
  ]),
  bool("strict_validation", Messages.src.config.schema.configFile.text0301, [
    "strict-validation",
  ]),
  field("forward_secret", "由反向代理转发并校验的共享密钥"),
  mapping("rate_limiting", Messages.src.config.schema.configFile.text0302, {
    aliases: ["rate-limiting"],
  }),
];

const WORKFLOW_FIELDS: readonly SchemaField[] = [
  field(
    "trigger",
    "触发该工作流的事件名；只有 reload_pack 会被真正触发, 可写单个字符串或字符串列表",
    {
      values: ["reload_pack"],
      snippet: "trigger: ${1|reload_pack|}",
    },
  ),
  list("steps", "按顺序执行的工作流步骤；元素可以是步骤名或步骤映射", {
    snippet: `steps:\n  - ${WORKFLOW_STEP_TYPE_SNIPPET}\n    \${0}`,
  }),
];

const WORKFLOW_STEP_FIELDS: readonly SchemaField[] = [
  enumField("type", "工作流步骤类型", CONFIG_WORKFLOW_STEP_TYPES, {
    required: true,
    valueDetails: CONFIG_WORKFLOW_STEP_TYPE_DETAILS,
    snippet: WORKFLOW_STEP_TYPE_SNIPPET,
  }),
  field("description", "generate 步骤写入 pack.mcmeta 的资源包描述"),
  bool(
    "map_compatibility",
    "generate 步骤额外生成地图插件兼容资源包",
    ["map-compatibility"],
  ),
  field(
    "path",
    "load_zip、export、zip、upload 步骤使用的 ZIP 路径；相对路径以插件数据目录为基准",
    { snippet: 'path: "./generated/resource_pack.zip"' },
  ),
  bool(
    "protection",
    "zip 与 generate_bedrock_pack 步骤生成受保护的输出（Premium）；缺键回退 false",
  ),
  field(
    "input",
    "generate_bedrock_pack 步骤读取的 Java 资源包 ZIP；相对路径以插件数据目录为基准, 运行时必须是已存在的文件",
    { snippet: 'input: "./generated/resource_pack.zip"' },
  ),
  field(
    "output",
    "generate_bedrock_pack 步骤写出的基岩版数据文件；必须以 .cedata 结尾且不能与 input 相同, 相对路径以插件数据目录为基准",
    {
      snippet:
        'output: "../Geyser-Spigot/extensions/craftengine/data/craftengine.cedata"',
    },
  ),
  bool(
    "store-png",
    "zip 步骤跳过 PNG 的外层压缩；画质不变, ZIP 体积可能变大",
  ),
  field("pack", "upload 与 send_pack 步骤使用的资源包 ID", {
    aliases: ["host"],
    snippet: "pack: default",
  }),
  field(
    "executable",
    "packsquash 步骤的可执行文件；缺键回退 PATH 中的 packsquash",
    { snippet: "executable: packsquash" },
  ),
  field(
    "config",
    "packsquash 步骤的配置文件路径；相对路径以插件数据目录为基准",
    { snippet: 'config: "./packsquash/config.toml"' },
  ),
  number("timeout", "packsquash 步骤的超时秒数；缺键回退 1800"),
];

// GenerateBedrockPackWorkflow.java:6-10: input 与 output 都用 getNonEmptyString 读取
const GENERATE_BEDROCK_PACK_STEP_FIELDS: readonly SchemaField[] =
  WORKFLOW_STEP_FIELDS.map((candidate) =>
    candidate.label === "input" || candidate.label === "output"
      ? { ...candidate, required: true }
      : candidate,
  );

const STATIC_FIELDS = new Map<string, readonly SchemaField[]>([
  ["", CONFIG_FILE_TOP_LEVEL_FIELDS],
  ["storage", STORAGE_FIELDS],
  ["resource_pack", RESOURCE_PACK_FIELDS],
  [
    "resource_pack.workflows",
    [
      mapping("<name>", "工作流名称；只允许字母、数字、下划线和连字符", {
        snippet:
          "<name>:\n  trigger: reload_pack\n  steps:\n    - type: generate\n    - ${0}",
      }),
    ],
  ],
  [
    "resource_pack.packs",
    [
      mapping("<id>", "资源包 ID；只允许字母、数字、下划线和连字符", {
        snippet:
          "<id>:\n  type: ${1|none,self,external,lobfile,mcpacks,s3,openlist,alist,dropbox,onedrive,gitlab,self_forward|}\n  ${0}",
      }),
    ],
  ],
  [
    "resource_pack.presets",
    [list("<name>", "预设名称；只允许字母、数字、下划线和连字符")],
  ],
  ["resource_pack.self_host", SELF_HOST_FIELDS],
  [
    "resource_pack.self_host.rate_limiting",
    SELF_RATE_LIMIT_FIELDS,
  ],
  [
    "resource_pack.supported_version",
    [
      enumField("min", Messages.src.config.schema.configFile.text0121, [
        "server",
        "server_version",
        "latest",
        "latest_version",
      ]),
      enumField("max", Messages.src.config.schema.configFile.text0122, [
        "server",
        "server_version",
        "latest",
        "latest_version",
      ]),
    ],
  ],
  [
    "resource_pack.validation",
    [
      bool("fix-atlas", Messages.src.config.schema.configFile.text0124),
      bool(
        "fix-missing-texture",
        Messages.src.config.schema.configFile.text0125,
      ),
      bool(
        "fix-missing-particle-texture",
        "用其他已解析的贴图槽位补全缺失或无法解析的 particle 贴图；缺键回退 true",
      ),
      mapping(
        "fallback-models",
        Messages.src.config.schema.configFile.text0126,
      ),
      bool(
        "fix-model-uv-out-of-bounds",
        "把越界的模型 UV 直接夹到 [0, 16]；默认配置为 true, 缺键回退 false",
      ),
      bool(
        "fix-model-display-out-of-bounds",
        "把模型 display 的 translation 夹到 [-80, 80]、scale 夹到 [-4, 4]；默认配置为 true, 缺键回退 false",
      ),
    ],
  ],
  [
    "resource_pack.validation.fallback_models",
    [
      bool(
        "fix-textures-format",
        Messages.src.config.schema.configFile.text0127,
      ),
      bool(
        "fix-element-rotation-angle",
        Messages.src.config.schema.configFile.text0128,
      ),
    ],
  ],
  [
    "resource_pack.optimization",
    [
      number(
        "cache-size",
        "内存中保留的优化结果条目数（MiB）；0 在下次优化时清空内存与磁盘缓存",
      ),
      mapping("texture", Messages.src.config.schema.configFile.text0130),
      mapping("json", Messages.src.config.schema.configFile.text0131),
    ],
  ],
  [
    "resource_pack.optimization.texture",
    [
      bool("enable", Messages.src.config.schema.configFile.text0132),
      number(
        "zopfli-iterations",
        Messages.src.config.schema.configFile.text0133,
      ),
      list("exclude", Messages.src.config.schema.configFile.text0134),
    ],
  ],
  [
    "resource_pack.optimization.json",
    [
      bool("enable", Messages.src.config.schema.configFile.text0135),
      list("exclude", Messages.src.config.schema.configFile.text0136),
    ],
  ],
  [
    "resource_pack.pack_squash",
    [
      bool("enable", Messages.src.config.schema.configFile.text0139),
      field("software-path", Messages.src.config.schema.configFile.text0140),
      field("config-path", Messages.src.config.schema.configFile.text0141),
    ],
  ],
  ["resource_pack.protection", PROTECTION_FIELDS],
  [
    "resource_pack.protection.crash_tools",
    [
      ...BOOLEAN_FIELDS(
        [
          "method-1",
          "method-2",
          "method-3",
          "method-4",
          "method-5",
          "method-6",
          "method-7",
          "method-8",
        ],
        Messages.src.config.schema.configFile.text0144,
      ),
      bool("method-9", Messages.src.config.schema.configFile.text0145),
    ],
  ],
  ["resource_pack.protection.obfuscation", OBFUSCATION_FIELDS],
  [
    "resource_pack.protection.obfuscation.item_model",
    [
      bool("enable", Messages.src.config.schema.configFile.text0146),
      bool("use-cache", Messages.src.config.schema.configFile.text0147),
    ],
  ],
  [
    "resource_pack.protection.obfuscation.overlay",
    [
      field("length", Messages.src.config.schema.configFile.text0148, {
        snippet: "length: ${1:3~6}",
      }),
    ],
  ],
  [
    "resource_pack.protection.obfuscation.namespace",
    [
      number("amount", Messages.src.config.schema.configFile.text0149),
      field("length", Messages.src.config.schema.configFile.text0150, {
        snippet: "length: ${1:2~6}",
      }),
    ],
  ],
  [
    "resource_pack.protection.obfuscation.path",
    [
      field("depth", Messages.src.config.schema.configFile.text0151, {
        snippet: "depth: ${1:2~6}",
      }),
      field("length", Messages.src.config.schema.configFile.text0152, {
        snippet: "length: ${1:1~4}",
      }),
      bool("anti-unzip", Messages.src.config.schema.configFile.text0153),
      field("block-source", Messages.src.config.schema.configFile.text0154),
      field("item-source", Messages.src.config.schema.configFile.text0155),
    ],
  ],
  [
    "resource_pack.protection.obfuscation.atlas",
    [
      field("prefix", Messages.src.config.schema.configFile.text0156),
      number(
        "images-per-canvas",
        Messages.src.config.schema.configFile.text0157,
      ),
    ],
  ],
  ["resource_pack.delivery", DELIVERY_FIELDS],
  [
    "resource_pack.delivery.proxy",
    [
      bool("enable", Messages.src.config.schema.configFile.text0158),
      field("host", Messages.src.config.schema.configFile.text0159),
      number("port", Messages.src.config.schema.configFile.text0160),
      field("username", Messages.src.config.schema.configFile.text0161),
      field("password", Messages.src.config.schema.configFile.text0162),
      field("scheme", Messages.src.config.schema.configFile.text0163),
    ],
  ],
  ["item", ITEM_FIELDS],
  [
    "item.break_power",
    [
      number("<item>", "动态物品 ID 对应的破坏等级", {
        snippet: "${1:minecraft:golden_pickaxe}: ${0:3}",
      }),
    ],
  ],
  [
    "item.update_triggers",
    [
      bool(
        "click-in-inventory",
        Messages.src.config.schema.configFile.text0164,
      ),
      bool("drop", Messages.src.config.schema.configFile.text0165),
      bool("pick-up", Messages.src.config.schema.configFile.text0166),
      bool("attack", Messages.src.config.schema.configFile.text0167),
      number(
        "join",
        "玩家进服后延迟多少 tick 更新背包物品；-1 禁用, 0 立即更新, 缺键回退 -1",
      ),
      bool("quit", "玩家退出时更新背包物品；缺键回退 false"),
    ],
  ],
  [
    "item.custom_model_data_starting_value",
    [
      number("default", Messages.src.config.schema.configFile.text0168),
      mapping("overrides", Messages.src.config.schema.configFile.text0169),
    ],
  ],
  [
    "item.custom_model_data_starting_value.overrides",
    [number("<material>", Messages.src.config.schema.configFile.text0170)],
  ],
  [
    "item.default_drop_display",
    [
      bool("enable", Messages.src.config.schema.configFile.text0171),
      field("format", Messages.src.config.schema.configFile.text0172),
    ],
  ],
  [
    "item.data_fixer_upper",
    [
      bool("enable", Messages.src.config.schema.configFile.text0173),
      field(
        "fallback-version",
        Messages.src.config.schema.configFile.text0174,
        { values: ["server"] },
      ),
    ],
  ],
  [
    "equipment",
    [
      mapping(
        "sacrificed-vanilla-armor",
        Messages.src.config.schema.configFile.text0175,
      ),
      mapping("lod", "按距离切换 3D 盔甲模型；修改后需要重启"),
    ],
  ],
  [
    "equipment.sacrificed_vanilla_armor",
    [
      enumField("type", Messages.src.config.schema.configFile.text0176, [
        "chainmail",
        "diamond",
        "gold",
        "iron",
        "netherite",
      ]),
      field("asset-id", Messages.src.config.schema.configFile.text0177),
      field("humanoid", Messages.src.config.schema.configFile.text0178, {
        valueProvider: "texture",
      }),
      field(
        "humanoid-leggings",
        Messages.src.config.schema.configFile.text0179,
        { valueProvider: "texture" },
      ),
    ],
  ],
  [
    "equipment.lod",
    [bool("enable", "启用 3D 盔甲模型的距离切换；修改后需要重启")],
  ],
  ["block", BLOCK_FIELDS],
  [
    "block.sound_system",
    [
      bool("enable", Messages.src.config.schema.configFile.text0180),
      mapping(
        "process-cancelled-events",
        Messages.src.config.schema.configFile.text0181,
      ),
      field(
        "silent-sound-path",
        Messages.src.config.schema.configFile.text0182,
      ),
    ],
  ],
  [
    "block.sound_system.process_cancelled_events",
    [
      bool("step", Messages.src.config.schema.configFile.text0183),
      bool("break", Messages.src.config.schema.configFile.text0184),
    ],
  ],
  [
    "block.light_system",
    [
      bool("enable", Messages.src.config.schema.configFile.text0185),
      bool("async", Messages.src.config.schema.configFile.text0186),
    ],
  ],
  [
    "block.deceive_bukkit_material",
    [
      field("default", Messages.src.config.schema.configFile.text0187, {
        valueProvider: "material",
      }),
      mapping("overrides", Messages.src.config.schema.configFile.text0188),
    ],
  ],
  [
    "block.deceive_bukkit_material.overrides",
    [
      field("<id-or-range>", Messages.src.config.schema.configFile.text0189, {
        valueProvider: "material",
      }),
    ],
  ],
  [
    "block.predict_breaking",
    [
      bool("enable", Messages.src.config.schema.configFile.text0190),
      number("interval", Messages.src.config.schema.configFile.text0191),
      number(
        "extended-interaction-range",
        Messages.src.config.schema.configFile.text0192,
      ),
    ],
  ],
  [
    "furniture",
    [
      bool("hide-base-entity", Messages.src.config.schema.configFile.text0193),
      enumField(
        "collision-entity-type",
        Messages.src.config.schema.configFile.text0194,
        ["interaction", "boat"],
      ),
      mapping("light-system", Messages.src.config.schema.configFile.text0195),
    ],
  ],
  [
    "furniture.light_system",
    [bool("enable", Messages.src.config.schema.configFile.text0196)],
  ],
  [
    "emoji",
    [
      mapping("contexts", Messages.src.config.schema.configFile.text0197),
      number(
        "max-emojis-per-parse",
        Messages.src.config.schema.configFile.text0198,
      ),
    ],
  ],
  ["emoji.contexts", BOOLEAN_FIELDS(["chat", "book", "anvil", "sign"])],
  [
    "image",
    [
      mapping(
        "illegal-characters-filter",
        Messages.src.config.schema.configFile.text0200,
      ),
      mapping(
        "codepoint-starting-value",
        Messages.src.config.schema.configFile.text0201,
      ),
      mapping(
        "offset-characters",
        Messages.src.config.schema.configFile.text0202,
      ),
    ],
  ],
  [
    "image.illegal_characters_filter",
    BOOLEAN_FIELDS(["anvil", "book", "chat", "command", "sign"]),
  ],
  [
    "image.codepoint_starting_value",
    [
      number("default", Messages.src.config.schema.configFile.text0203),
      mapping("overrides", Messages.src.config.schema.configFile.text0204),
    ],
  ],
  [
    "image.codepoint_starting_value.overrides",
    [number("<font>", Messages.src.config.schema.configFile.text0205)],
  ],
  ["image.offset_characters", OFFSET_CHARACTER_FIELDS],
]);

// bedrock: 段 (CE 26.11 Config.java:814-855, BedrockEntitySettings / BedrockEntityDye /
// BedrockSidebarConfig / GuiGlyphSelector)
export const BEDROCK_MODEL_INTEGRATIONS = [
  "disabled",
  "display_entity",
  "native_entity",
] as const;

const BEDROCK_MODEL_INTEGRATION_DETAILS = {
  disabled: "不转换该插件的模型",
  display_entity: "用展示实体完整还原 Java 版动作, 支持变速播放与暂停",
  native_entity: "注册为基岩版原生实体；性能更好, 但表现可能与 Java 版略有差异",
} satisfies Readonly<
  Record<(typeof BEDROCK_MODEL_INTEGRATIONS)[number], string>
>;

export const BEDROCK_SIDEBAR_ANCHORS = [
  "top_left",
  "top_middle",
  "top_right",
  "left_middle",
  "center",
  "right_middle",
  "bottom_left",
  "bottom_middle",
  "bottom_right",
] as const;

const bedrockIntegration = (label: string, detail: string): SchemaField =>
  enumField(label, detail, BEDROCK_MODEL_INTEGRATIONS, {
    valueDetails: BEDROCK_MODEL_INTEGRATION_DETAILS,
  });

const BEDROCK_STATIC_FIELDS: readonly (readonly [
  string,
  readonly SchemaField[],
])[] = [
  [
    "bedrock",
    [
      bool(
        "enable",
        "启用基岩版支持；只在首次加载时读取, 修改后需要重启, 缺键回退 true",
      ),
      mapping("main-pack", "由 Java 资源包转换出的基岩版主资源包信息"),
      mapping("player-pack", "按玩家基岩版客户端版本动态生成的资源包信息"),
      mapping("ui", "基岩版界面贴图设置"),
      mapping("item", "基岩版物品图标、创造物品栏与外部物品模型"),
      mapping("font", "基岩版字体转换设置"),
      mapping("custom-entity", "BetterModel 与 ModelEngine 模型的基岩版转换"),
      mapping("display-entity", "物品展示实体与家具的基岩版转换"),
      mapping("container", "基岩版容器界面布局"),
      mapping("title", "基岩版标题与副标题面板"),
      mapping("bossbar", "基岩版 Boss 栏设置"),
      mapping("scoreboard", "基岩版计分板侧边栏设置"),
      mapping(
        "additional-identification",
        "Geyser/Floodgate API 检测之外的基岩版玩家识别方式；API 检测始终生效",
      ),
    ],
  ],
  [
    "bedrock.main_pack",
    [
      field("name", "主资源包名称；缺键回退 CraftEngine ResourcePack"),
      field(
        "description",
        "主资源包描述；缺键回退 Generated from the Java resource pack",
      ),
    ],
  ],
  [
    "bedrock.player_pack",
    [
      field("name", "玩家资源包名称；缺键回退 CraftEngine Player Pack"),
      field(
        "description",
        "玩家资源包描述；缺键回退 Dynamically generated for your Bedrock client version",
      ),
    ],
  ],
  [
    "bedrock.ui",
    [bool("convert-java-textures", "转换 Java 版界面贴图；缺键回退 false")],
  ],
  [
    "bedrock.item",
    [
      number(
        "icon-size",
        "生成图标的宽高像素（目前用于可染色物品）；必须 >= 1, 缺键回退 64",
      ),
      mapping(
        "creative-inventory-packet",
        "把 CraftEngine 自定义物品发送到基岩版创造物品栏",
      ),
      list(
        "external",
        "为外部物品模型注册基岩版转换, 无需定义 CraftEngine 物品",
        {
          snippet:
            "external:\n  - base_item: ${1:minecraft:paper}\n    item_model: ${0}",
        },
      ),
    ],
  ],
  [
    "bedrock.item.creative_inventory_packet",
    [
      bool("enable", "启用基岩版创造物品栏数据包；缺键回退 true"),
      bool(
        "async",
        "异步构建数据包；物品处理器或占位符需要主线程时设为 false, 缺键回退 true",
      ),
    ],
  ],
  [
    "bedrock.font",
    [
      list(
        "exclude",
        "完整字体 ID 的正则列表；命中的字体（含通过引用使用时）改用基岩版原生字形, 排版仍保留 Java 字距",
      ),
      mapping(
        "gui-only-glyphs",
        "按字体 ID 选择只在 CraftEngine 容器标题与 HUD 中按原色独立绘制的位图字形",
      ),
      mapping(
        "vertical-offsets",
        "按字体 ID 设置 Boss 栏、动作栏、容器标题、标题与文本展示中的竖直偏移（Java 字体像素）",
      ),
    ],
  ],
  [
    "bedrock.font.gui_only_glyphs",
    [
      field(
        "<font>",
        '字体 ID；值为单个或列表形式的选择器: 整数码点、单个字符、U+XXXX、0xXXXX、\\uXXXX 或闭区间 "A..B"',
        { snippet: '"${1:minecraft:gui}": ["${0:U+E001..U+E010}"]' },
      ),
    ],
  ],
  [
    "bedrock.font.vertical_offsets",
    [
      number(
        "<font>",
        "该字体的竖直偏移（Java 字体像素）；负值向下, 正值向上",
        { snippet: '"${1:nameplates:shift_0}": ${0:0}' },
      ),
    ],
  ],
  [
    "bedrock.custom_entity",
    [
      mapping("integrations", "BetterModel 与 ModelEngine 模型的基岩版集成方式"),
      number(
        "bone-visibility-check-interval",
        "native_entity 模型的骨骼可见性检查间隔（毫秒）；向上取整到 50ms 的倍数且至少 50ms, 缺键回退 100",
      ),
      number(
        "dye-max-layers",
        "每种可染色材质的动态染色遮罩层数上限；-1 禁用动态染色, 否则必须 >= 1, 缺键回退 -1",
      ),
      list(
        "prebaked-colors",
        '精确匹配这些 RGB 颜色（十六进制）时直接使用预烘焙贴图；缺键回退 ["#FF8080"]',
      ),
      list(
        "overrides",
        "按模型 ID 覆盖集成方式与染色设置；命中时同时替换两项染色设置",
        {
          snippet:
            "overrides:\n  - model: ${1:bettermodel:demon_knight}\n    mode: ${2|disabled,display_entity,native_entity|}\n    ${0}",
        },
      ),
    ],
  ],
  [
    "bedrock.custom_entity.integrations",
    [
      bedrockIntegration(
        "bettermodel",
        "BetterModel 模型的基岩版集成方式；缺键回退 disabled",
      ),
      bedrockIntegration(
        "modelengine",
        "ModelEngine 模型的基岩版集成方式；缺键回退 disabled",
      ),
    ],
  ],
  [
    "bedrock.display_entity",
    [
      number(
        "dye-max-layers",
        "物品展示实体与家具上可染色材质的动态染色层数上限；-1 禁用, 否则必须 >= 1, 缺键回退 10",
      ),
      list("overrides", "按 Java 版 minecraft:item_model ID 覆盖动态染色层数", {
        snippet:
          "overrides:\n  - item_model: ${1:myserver:sofa}\n    dye_max_layers: ${0:4}",
      }),
      list(
        "vanilla-items",
        "按 Java 版模型转换给物品展示实体使用的原版物品 ID；未列出的物品使用近似的基岩版手持渲染",
      ),
      list(
        "vanilla-blocks",
        "按 Java 版模型转换给方块展示实体使用的方块状态；省略的属性匹配全部合法值, 只写方块 ID 选中全部状态",
      ),
    ],
  ],
  [
    "bedrock.container",
    [
      enumField(
        "pocket-layout",
        "基岩版手机端容器布局；缺键回退 classic",
        ["classic", "native"],
        {
          valueDetails: {
            classic: "强制使用经典容器布局",
            native: "使用原生双栏布局并移除图片",
          },
        },
      ),
    ],
  ],
  [
    "bedrock.title",
    [
      number(
        "layer",
        "生成资源包中自定义标题面板的绘制层级；缺键回退 1",
      ),
      bool(
        "force-java-layout",
        "即使标题与副标题可用基岩版原生布局也使用 Java 布局；缺键回退 false",
      ),
    ],
  ],
  [
    "bedrock.bossbar",
    [
      bool(
        "use-java-layout",
        "由 CraftEngine Geyser 扩展处理 Boss 栏并生成基岩版 HUD；缺键回退 true",
      ),
    ],
  ],
  [
    "bedrock.scoreboard",
    [
      bool(
        "use-java-layout",
        "由扩展按 Java 布局渲染侧边栏, 包括没有匹配配置的侧边栏；缺键回退 true",
      ),
      list(
        "profiles",
        "按计分板匹配侧边栏并添加图片装饰与水平偏移；只应用第一个匹配的配置",
        {
          snippet:
            "profiles:\n  - objective-id: ${1}\n    offset-x: ${2:0}\n    elements:\n      - id: ${3:panel}\n        texture: ${4}\n        width: ${5:160}\n        height: ${0:180}",
        },
      ),
    ],
  ],
  [
    "bedrock.additional_identification",
    [
      field(
        "name-prefix",
        '区分大小写的玩家名前缀, 例如 Floodgate 配置的 "!"；空字符串禁用, 缺键回退空字符串',
      ),
      bool(
        "floodgate-uuid",
        "把高 64 位为 0 的 UUID（Floodgate 格式）识别为基岩版玩家；不识别已绑定的 Java UUID, 缺键回退 false",
      ),
      bool(
        "geyser-brand",
        "把配置阶段上报客户端品牌为 Geyser 的玩家识别为基岩版；需要后端 1.20.2+, 品牌由客户端自报, 缺键回退 true",
      ),
    ],
  ],
];

const BEDROCK_EXTERNAL_ITEM_FIELDS: readonly SchemaField[] = [
  field("base_item", "物品堆使用的原版物品类型", {
    aliases: ["base-item"],
    required: true,
    valueProvider: "material",
  }),
  field(
    "item_model",
    "物品的 minecraft:item_model 组件值, 不是 models 目录下的路径；物品定义及其依赖必须在合并后的 Java 资源包中",
    { aliases: ["item-model"], required: true, valueProvider: "item-model" },
  ),
];

const BEDROCK_CUSTOM_ENTITY_OVERRIDE_FIELDS: readonly SchemaField[] = [
  field(
    "model",
    "要覆盖的模型 ID, 或非空的模型 ID 列表；同一模型不能重复覆盖",
    { required: true },
  ),
  bedrockIntegration(
    "mode",
    "该模型的集成方式；缺省时继承模型命名空间对应插件的设置",
  ),
  number(
    "dye_max_layers",
    "动态染色遮罩层数上限；-1 禁用, 否则必须 >= 1, 缺键回退 -1",
  ),
  list("prebaked_colors", "预烘焙的 RGB 颜色（十六进制）；缺键回退 []"),
];

const BEDROCK_DISPLAY_OVERRIDE_FIELDS: readonly SchemaField[] = [
  field("item_model", "Java 版 minecraft:item_model ID", {
    aliases: ["item-model"],
    required: true,
    valueProvider: "item-model",
  }),
  number(
    "dye_max_layers",
    "该模型的动态染色层数上限；-1 禁用, 否则必须 >= 1",
    { required: true },
  ),
];

const BEDROCK_SIDEBAR_PROFILE_FIELDS: readonly SchemaField[] = [
  field(
    "objective-id",
    "精确匹配计分板目标的内部 ID（不是显示标题）；与 title-contains 至少写一个",
  ),
  field(
    "title-contains",
    "区分大小写地匹配纯文本标题中的子串（不是正则）；与 objective-id 至少写一个",
  ),
  number("offset-x", "UI 像素水平偏移；正值向左, 负值向右, 缺键回退 0"),
  list("elements", "侧边栏图片元素", {
    snippet:
      "elements:\n  - id: ${1:panel}\n    texture: ${2}\n    width: ${3:160}\n    height: ${0:180}",
  }),
];

const BEDROCK_SIDEBAR_ELEMENT_FIELDS: readonly SchemaField[] = [
  field(
    "id",
    "元素 ID；只能使用 ASCII 字母、数字、下划线和连字符, 同一配置内不能重复",
    { required: true },
  ),
  field(
    "texture",
    "贴图 ID, 例如 myserver:sidebar/panel 对应 assets/myserver/textures/sidebar/panel.png",
    { required: true, valueProvider: "texture" },
  ),
  number("width", "图片宽度；必须 >= 1", { required: true }),
  number("height", "图片高度；必须 >= 1", { required: true }),
  enumField(
    "anchor",
    "图片锚点, 与文本区域的同名锚点对齐；缺键回退 top_left",
    BEDROCK_SIDEBAR_ANCHORS,
  ),
  number("x", "水平偏移；缺键回退 0"),
  number("y", "竖直偏移；缺键回退 0"),
  number(
    "layer",
    "绘制层级；文本位于第 2 层, 更低的层绘制在文本后面, 缺键回退 1",
  ),
];

// bedrock 段里列表元素 (以及 custom-entity.overrides 的单个映射写法) 的字段;
// 返回 undefined 表示不是这些列表, 交给静态表处理
function bedrockListEntryFields(
  path: readonly string[],
): readonly SchemaField[] | undefined {
  if (path[0] !== "bedrock") return undefined;
  const entry = isListIndex(path.at(-1));
  const compact = path.filter((segment) => !isListIndex(segment)).join(".");
  switch (compact) {
    case "bedrock.item.external":
      return entry ? BEDROCK_EXTERNAL_ITEM_FIELDS : [];
    case "bedrock.custom_entity.overrides":
      // getSectionList 也接受单个映射
      return BEDROCK_CUSTOM_ENTITY_OVERRIDE_FIELDS;
    case "bedrock.display_entity.overrides":
      return entry ? BEDROCK_DISPLAY_OVERRIDE_FIELDS : [];
    case "bedrock.scoreboard.profiles":
      return entry ? BEDROCK_SIDEBAR_PROFILE_FIELDS : [];
    case "bedrock.scoreboard.profiles.elements":
      return entry ? BEDROCK_SIDEBAR_ELEMENT_FIELDS : [];
  }
  return path.some(isListIndex) ? [] : undefined;
}

function globalNetworkProcessorFields(
  context: SchemaContext,
  path: readonly string[],
): readonly SchemaField[] | undefined {
  if (!pathStartsWith(path, ["item", "global_network_processors"]))
    return undefined;
  if (path.length === 2) return undefined;
  if (!isListIndex(path[2])) return [];
  if (path.length === 3) return GLOBAL_NETWORK_PROCESSOR_FIELDS;
  if (path[3] !== "data") return [];
  if (path.length === 4) return NETWORK_ITEM_DATA_FIELDS;
  // data 里面的结构与物品 client-bound-data 相同, 交给物品 schema
  return itemFieldsForContext({
    ...context,
    path: ["global-network-processors", "client_bound_data", ...path.slice(4)],
  });
}

const ADDITIONAL_STATIC_FIELDS = new Map<string, readonly SchemaField[]>([
  [
    "entity",
    [
      list("id-sources", "提供自定义实体 ID 的外部来源"),
      mapping("tracking", "实体装备、套装、药水与动态属性追踪"),
    ],
  ],
  [
    "entity.tracking",
    [
      bool("enable", "启用实时实体追踪"),
      enumField("mode", "实体追踪名单模式", ["whitelist", "blacklist"]),
      list("list", "追踪名单中的实体 ID"),
    ],
  ],
  [
    "attribute",
    [
      bool("enable", "启用自定义属性系统；修改后需要重启"),
      mapping("health-scaling", "玩家生命值条显示缩放"),
    ],
  ],
  [
    "attribute.health_scaling",
    [
      bool("enable", "启用玩家生命值条缩放"),
      number("threshold", "开始缩放的真实最大生命值阈值"),
      number("visual-max-health", "客户端显示的最大生命值"),
    ],
  ],
  [
    "damage_indicator",
    [
      bool("enable", "启用浮动伤害数字"),
      enumField("default-visibility", "默认伤害数字可见范围", [
        "none",
        "self",
        "all",
      ]),
      bool("disable-vanilla-particles", "取消原版伤害指示粒子"),
      list("schemes", "按顺序执行的伤害数字显示方案"),
    ],
  ],
  ["scripting", [mapping("js", "JavaScript 脚本系统")]],
  [
    "scripting.js",
    [
      bool("enable", "启用 JavaScript 脚本系统；修改后需要重启"),
      enumField("engine", "JavaScript 引擎实现", ["graaljs", "nashorn"]),
      bool("strict", "启用 JavaScript 严格模式"),
      bool("nashorn-compat", "GraalJS 的 Nashorn 兼容模式"),
    ],
  ],
  [
    "network",
    [
      bool(
        "disable-chat-report",
        Messages.src.config.schema.configFile.text0206,
      ),
      bool(
        "disable-item-operations",
        Messages.src.config.schema.configFile.text0207,
      ),
      mapping(
        "performance-mode",
        "在 NMS 数据包阶段而不是 ByteBuffer 阶段处理数据包",
      ),
      bool(
        "minimize-item-packets",
        "移除仅用于展示的物品组件以减少数据包体积",
      ),
      mapping(
        "intercept-packets",
        Messages.src.config.schema.configFile.text0209,
      ),
      mapping("mod-channel", Messages.src.config.schema.configFile.text0210),
      mapping("item-crypto", Messages.src.config.schema.configFile.text0211),
    ],
  ],
  [
    "network.performance_mode",
    [
      bool("item", "在 NMS 数据包阶段处理物品组件；修改后需要重启"),
      bool("entity", "在 NMS 数据包阶段处理实体数据；修改后需要重启"),
      bool("text", "在 NMS 数据包阶段处理文本组件；修改后需要重启"),
    ],
  ],
  [
    "network.intercept_packets",
    [
      "system-chat",
      "tab-list",
      "player-info",
      "set-score",
      "actionbar",
      "title",
      "bossbar",
      "container",
      "team",
      "scoreboard",
      "entity-data",
      "item",
      "advancement",
      "player-chat",
      "combat-kill",
      "dialog",
    ].map((name) =>
      bool(name, Messages.src.config.schema.configFile.text0212(name)),
    ),
  ],
  [
    "network.mod_channel",
    [
      bool(
        "requires-permission",
        Messages.src.config.schema.configFile.text0213,
      ),
      bool(
        "logging-permission-denied",
        Messages.src.config.schema.configFile.text0214,
      ),
      number(
        "creative-tab-max-items-per-packet",
        Messages.src.config.schema.configFile.text0215,
      ),
      number(
        "visual-block-states-max-per-packet",
        "每个 mod channel 数据包发送的最大可视方块状态数",
      ),
    ],
  ],
  [
    "network.item_crypto",
    [
      bool("enable", Messages.src.config.schema.configFile.text0216),
      enumField("algorithm", Messages.src.config.schema.configFile.text0217, [
        "xor",
        "aes-gcm",
        "aes_gcm",
        "chacha20",
      ]),
      field("key", Messages.src.config.schema.configFile.text0218),
    ],
  ],
  [
    "recipe",
    [
      bool("enable", Messages.src.config.schema.configFile.text0219),
      bool(
        "force-sync-reload",
        "在服务端主线程构建实际物品并注册配方；缺键回退 false",
      ),
      bool(
        "reload-on-all",
        "/ce reload all 同时重载配方；关闭后需用 /ce reload recipe, 缺键回退 true",
      ),
      mapping(
        "disable-vanilla-recipes",
        Messages.src.config.schema.configFile.text0220,
      ),
      list(
        "ingredient-sources",
        Messages.src.config.schema.configFile.text0221,
      ),
      bool(
        "unlock-on-ingredient-obtained",
        Messages.src.config.schema.configFile.text0222,
      ),
      mapping("unlock-on-join", Messages.src.config.schema.configFile.text0223),
      bool(
        "inject-block-entities",
        Messages.src.config.schema.configFile.text0224,
      ),
    ],
  ],
  [
    "recipe.disable_vanilla_recipes",
    [
      bool("all", Messages.src.config.schema.configFile.text0226),
      list("list", Messages.src.config.schema.configFile.text0227),
    ],
  ],
  [
    "recipe.unlock_on_join",
    [
      bool("all", Messages.src.config.schema.configFile.text0228),
      list("list", Messages.src.config.schema.configFile.text0229),
    ],
  ],
  ["gui", [mapping("browser", Messages.src.config.schema.configFile.text0230)]],
  [
    "gui.browser",
    [
      requiredMapping("sounds", Messages.src.config.schema.configFile.text0231),
      requiredMapping("main", Messages.src.config.schema.configFile.text0232),
      requiredMapping(
        "category",
        Messages.src.config.schema.configFile.text0233,
      ),
      requiredMapping("recipe", Messages.src.config.schema.configFile.text0234),
    ],
  ],
  [
    "gui.browser.sounds",
    [
      requiredString(
        "change-page",
        Messages.src.config.schema.configFile.text0235,
      ),
      requiredString(
        "return-page",
        Messages.src.config.schema.configFile.text0236,
      ),
      requiredString(
        "pick-item",
        Messages.src.config.schema.configFile.text0237,
      ),
      requiredString(
        "click-button",
        Messages.src.config.schema.configFile.text0238,
      ),
    ],
  ],
  [
    "gui.browser.main",
    [
      requiredString("title", Messages.src.config.schema.configFile.text0239),
      requiredMapping(
        "page-navigation",
        Messages.src.config.schema.configFile.text0240,
      ),
    ],
  ],
  ["gui.browser.main.page_navigation", GUI_PAGE_NAVIGATION_FIELDS],
  ["gui.browser.main.page_navigation.next", GUI_AVAILABLE_FIELDS],
  ["gui.browser.main.page_navigation.previous", GUI_AVAILABLE_FIELDS],
  [
    "gui.browser.category",
    [
      requiredString("title", Messages.src.config.schema.configFile.text0241),
      requiredMapping(
        "page-navigation",
        Messages.src.config.schema.configFile.text0242,
      ),
    ],
  ],
  [
    "gui.browser.category.page_navigation",
    [
      ...GUI_PAGE_NAVIGATION_FIELDS,
      requiredString("return", Messages.src.config.schema.configFile.text0243),
      requiredString("exit", Messages.src.config.schema.configFile.text0244),
    ],
  ],
  ["gui.browser.category.page_navigation.next", GUI_AVAILABLE_FIELDS],
  ["gui.browser.category.page_navigation.previous", GUI_AVAILABLE_FIELDS],
  [
    "gui.browser.recipe",
    [
      requiredString(
        "get-item-icon",
        Messages.src.config.schema.configFile.text0245,
      ),
      requiredString(
        "cooking-information-icon",
        Messages.src.config.schema.configFile.text0246,
      ),
      requiredMapping(
        "page-navigation",
        Messages.src.config.schema.configFile.text0247,
      ),
      ...GUI_RECIPE_KINDS.map((kind) =>
        requiredMapping(
          kind,
          Messages.src.config.schema.configFile.text0248(kind),
        ),
      ),
    ],
  ],
  [
    "gui.browser.recipe.page_navigation",
    [
      ...GUI_PAGE_NAVIGATION_FIELDS,
      requiredString("return", Messages.src.config.schema.configFile.text0249),
      requiredString("exit", Messages.src.config.schema.configFile.text0250),
    ],
  ],
  ["gui.browser.recipe.page_navigation.next", GUI_AVAILABLE_FIELDS],
  ["gui.browser.recipe.page_navigation.previous", GUI_AVAILABLE_FIELDS],
  ...GUI_RECIPE_KINDS.map(
    (kind) =>
      [
        `gui.browser.recipe.${kind.replaceAll("-", "_")}`,
        [
          requiredString(
            "title",
            Messages.src.config.schema.configFile.text0251(kind),
          ),
        ],
      ] as const,
  ),
  [
    "chunk_system",
    [
      enumField(
        "storage-type",
        Messages.src.config.schema.configFile.text0252,
        ["mca", "linear", "pdc", "none"],
      ),
      list("blacklisted-worlds", "始终使用 none 存储的世界名称正则列表"),
      enumField(
        "compression-method",
        Messages.src.config.schema.configFile.text0254,
        ["1", "2", "3", "4", "5"],
        {
          valueProvider: "number",
          valueDetails: {
            "1": "NONE",
            "2": "DEFLATE",
            "3": "GZIP",
            "4": "LZ4",
            "5": "ZSTD",
          },
        },
      ),
      mapping("injection", Messages.src.config.schema.configFile.text0255),
      bool(
        "restore-vanilla-blocks-on-chunk-unload",
        Messages.src.config.schema.configFile.text0256,
      ),
      bool(
        "restore-custom-blocks-on-chunk-load",
        Messages.src.config.schema.configFile.text0257,
      ),
      bool(
        "sync-custom-blocks-on-chunk-load",
        Messages.src.config.schema.configFile.text0258,
      ),
      mapping(
        "process-invalid-blocks",
        Messages.src.config.schema.configFile.text0259,
      ),
      mapping(
        "process-invalid-furniture",
        Messages.src.config.schema.configFile.text0260,
      ),
      mapping("generation", Messages.src.config.schema.configFile.text0261),
    ],
  ],
  [
    "chunk_system.injection",
    [
      enumField("target", Messages.src.config.schema.configFile.text0262, [
        "section",
        "palette",
      ]),
    ],
  ],
  [
    "chunk_system.process_invalid_blocks",
    [
      bool("enable", Messages.src.config.schema.configFile.text0263),
      list("remove", Messages.src.config.schema.configFile.text0264),
      mapping("convert", Messages.src.config.schema.configFile.text0265),
    ],
  ],
  [
    "chunk_system.process_invalid_blocks.convert",
    [field("<from>", Messages.src.config.schema.configFile.text0266)],
  ],
  [
    "chunk_system.process_invalid_furniture",
    [
      bool("enable", Messages.src.config.schema.configFile.text0267),
      list("remove", Messages.src.config.schema.configFile.text0268),
      mapping("convert", Messages.src.config.schema.configFile.text0269),
    ],
  ],
  [
    "chunk_system.process_invalid_furniture.convert",
    [field("<from>", Messages.src.config.schema.configFile.text0270)],
  ],
  [
    "chunk_system.generation",
    BOOLEAN_FIELDS(["noise", "surface", "structure", "carver", "feature"]),
  ],
  [
    "client_optimization",
    [
      mapping(
        "entity-culling",
        Messages.src.config.schema.configFile.text0271,
        { optionalDependency: "Premium" },
      ),
    ],
  ],
  [
    "client_optimization.entity_culling",
    [
      bool("enable", Messages.src.config.schema.configFile.text0272),
      bool("ray-tracing", Messages.src.config.schema.configFile.text0273),
      bool(
        "update-display-view-range",
        "剔除 display 实体时把可视范围设为 0, 而不是移除实体",
      ),
      bool(
        "keep-invisible-hitboxes",
        "被剔除时保留带 invisible 标记的碰撞箱实体",
      ),
      number("view-distance", Messages.src.config.schema.configFile.text0274),
      number("threads", Messages.src.config.schema.configFile.text0275),
      number(
        "check-interval",
        "可见性检查间隔 tick；小于 1 按 1 处理, 缺键回退 1",
      ),
      mapping("rate-limiting", Messages.src.config.schema.configFile.text0276),
    ],
  ],
  [
    "client_optimization.entity_culling.rate_limiting",
    [
      bool("enable", Messages.src.config.schema.configFile.text0277),
      number("bucket-size", Messages.src.config.schema.configFile.text0278),
      number(
        "restore-per-tick",
        Messages.src.config.schema.configFile.text0279,
      ),
    ],
  ],
  [
    "misc",
    [
      bool(
        "filter-configuration-phase-disconnect",
        Messages.src.config.schema.configFile.text0280,
      ),
      bool(
        "delay-configuration-load",
        Messages.src.config.schema.configFile.text0281,
      ),
      bool(
        "multi-threaded-configuration-load",
        Messages.src.config.schema.configFile.text0282,
      ),
      bool(
        "inject-packetevents",
        Messages.src.config.schema.configFile.text0283,
      ),
      bool("hook-axiompaper", Messages.src.config.schema.configFile.text0284),
    ],
  ],
  [
    "debug",
    [
      ...BOOLEAN_FIELDS([
        "common",
        "furniture",
        "item",
        "resource-pack",
        "block",
        "entity-culling",
        "chunk",
        "packet",
      ]),
      list("ignored-packets", Messages.src.config.schema.configFile.text0285),
      bool("print-stack-trace", Messages.src.config.schema.configFile.text0286),
    ],
  ],
  ...BEDROCK_STATIC_FIELDS,
]);

const PACK_TYPE_FIELD = enumField(
  "type",
  Messages.src.config.schema.configFile.text0289,
  CONFIG_PACK_TYPES,
  { required: true, valueDetails: CONFIG_PACK_TYPE_DETAILS },
);

const PACK_DEFAULT_FIELD = bool(
  "default",
  "把该资源包加入默认发送集合；缺键回退 true",
);

// AbstractPackManager.java:1042-1043 用 getStringList 读取, 单个字符串也接受
const PACK_DEPENDENCIES_FIELD = list(
  "dependencies",
  "随该资源包一起启用的资源包 ID（含传递依赖）；禁用依赖时依赖它的资源包也会被禁用, 引用必须存在且不能成环",
  { snippet: "dependencies: [${0}]" },
);

const PACK_CONFLICTS_FIELD = list(
  "conflicts",
  "互斥的资源包 ID（双向生效）；启用任一方会禁用另一方及依赖它的资源包, 依赖闭包里不能出现互斥的资源包",
  { snippet: "conflicts: [${0}]" },
);

const HOST_ENVIRONMENT_FIELD = bool(
  "use_environment_variables",
  Messages.src.config.schema.configFile.text0290,
  ["use-environment-variables"],
);

const HOST_CACHE_FIELD = field(
  "cache_file_name",
  Messages.src.config.schema.configFile.text0291,
  { aliases: ["cache-file-name"] },
);

const PACK_TYPE_FIELDS = new Map<string, readonly SchemaField[]>([
  ["none", []],
  [
    "self",
    [
      field(
        "storage_path",
        "self 类型资源包 ZIP 的目标路径；相对路径以插件数据目录为基准, 缺键回退 ./cache/hosted/<资源包 ID>/resource_pack.zip",
        { aliases: ["storage-path"] },
      ),
    ],
  ],
  [
    "external",
    [
      requiredString("url", Messages.src.config.schema.configFile.text0292),
      field("uuid", Messages.src.config.schema.configFile.text0293),
      field("sha1", Messages.src.config.schema.configFile.text0294),
    ],
  ],
  [
    "mcpacks",
    [HOST_CACHE_FIELD],
  ],
  [
    "lobfile",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "api_key",
        Messages.src.config.schema.configFile.text0305,
        ["api-key"],
      ),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "openlist",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "api_url",
        Messages.src.config.schema.configFile.text0306,
        ["api-url"],
      ),
      requiredString(
        "username",
        Messages.src.config.schema.configFile.text0307,
      ),
      requiredString(
        "password",
        Messages.src.config.schema.configFile.text0308,
      ),
      field("file_password", Messages.src.config.schema.configFile.text0309),
      field("otp_code", Messages.src.config.schema.configFile.text0310, {
        aliases: ["otp-code"],
      }),
      number(
        "jwt_token_expiration",
        Messages.src.config.schema.configFile.text0311,
        { aliases: ["jwt-token-expiration"] },
      ),
      requiredString(
        "upload_path",
        Messages.src.config.schema.configFile.text0312,
        ["upload-path"],
      ),
      bool("disable_upload", Messages.src.config.schema.configFile.text0313, [
        "disable-upload",
      ]),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "alist",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "api_url",
        Messages.src.config.schema.configFile.text0314,
        ["api-url"],
      ),
      requiredString(
        "username",
        Messages.src.config.schema.configFile.text0315,
      ),
      requiredString(
        "password",
        Messages.src.config.schema.configFile.text0316,
      ),
      field("file_password", Messages.src.config.schema.configFile.text0317),
      field("otp_code", Messages.src.config.schema.configFile.text0318, {
        aliases: ["otp-code"],
      }),
      number(
        "jwt_token_expiration",
        Messages.src.config.schema.configFile.text0319,
        { aliases: ["jwt-token-expiration"] },
      ),
      requiredString(
        "upload_path",
        Messages.src.config.schema.configFile.text0320,
        ["upload-path"],
      ),
      bool("disable_upload", Messages.src.config.schema.configFile.text0321, [
        "disable-upload",
      ]),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "dropbox",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "app_key",
        Messages.src.config.schema.configFile.text0322,
        ["app-key"],
      ),
      requiredString(
        "app_secret",
        Messages.src.config.schema.configFile.text0323,
        ["app-secret"],
      ),
      requiredString(
        "refresh_token",
        Messages.src.config.schema.configFile.text0324,
        ["refresh-token"],
      ),
      requiredString(
        "upload_path",
        Messages.src.config.schema.configFile.text0325,
        ["upload-path"],
      ),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "onedrive",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "client_id",
        Messages.src.config.schema.configFile.text0326,
        ["client-id"],
      ),
      requiredString(
        "client_secret",
        Messages.src.config.schema.configFile.text0327,
        ["client-secret"],
      ),
      requiredString(
        "refresh_token",
        Messages.src.config.schema.configFile.text0328,
        ["refresh-token"],
      ),
      field("upload_path", Messages.src.config.schema.configFile.text0329, {
        aliases: ["upload-path"],
      }),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "gitlab",
    [
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "gitlab_url",
        Messages.src.config.schema.configFile.text0330,
        ["gitlab-url"],
      ),
      requiredString(
        "access_token",
        Messages.src.config.schema.configFile.text0331,
        ["access-token"],
      ),
      requiredString(
        "project_id",
        Messages.src.config.schema.configFile.text0332,
        ["project-id"],
      ),
      HOST_CACHE_FIELD,
    ],
  ],
  [
    "s3",
    [
      requiredString(
        "endpoint",
        Messages.src.config.schema.configFile.text0333,
      ),
      field("protocol", Messages.src.config.schema.configFile.text0334, {
        values: ["https", "http"],
      }),
      bool("path_style", Messages.src.config.schema.configFile.text0335, [
        "path-style",
      ]),
      requiredString("bucket", Messages.src.config.schema.configFile.text0336),
      field("region", Messages.src.config.schema.configFile.text0337, {
        values: ["auto"],
      }),
      HOST_ENVIRONMENT_FIELD,
      requiredString(
        "access_key_id",
        Messages.src.config.schema.configFile.text0338,
        ["access-key-id"],
      ),
      requiredString(
        "access_key_secret",
        Messages.src.config.schema.configFile.text0339,
        ["access-key-secret"],
      ),
      field("upload_path", Messages.src.config.schema.configFile.text0340, {
        aliases: ["upload-path"],
      }),
      bool(
        "disable_calculate_sha256",
        Messages.src.config.schema.configFile.text0341,
        ["disable-calculate-sha256"],
      ),
      number("validity", Messages.src.config.schema.configFile.text0342),
      mapping("cdn", Messages.src.config.schema.configFile.text0343),
      field("timeout", Messages.src.config.schema.configFile.text0344, {
        snippet: "timeout:\n  connect: ${1:30}\n  socket: ${0:30}",
      }),
      mapping("rate_map", Messages.src.config.schema.configFile.text0345, {
        aliases: ["rate_limit", "rate-map", "rate-limit"],
      }),
      mapping(
        "multipart_upload",
        Messages.src.config.schema.configFile.text0346,
        {
          aliases: ["multipart-upload"],
        },
      ),
    ],
  ],
  [
    "self_forward",
    [
      requiredString("server", "转发目标 CraftEngine 服务器地址"),
      requiredString(
        "secret",
        "转发请求使用的共享密钥；必须与目标端 self-host.forward_secret 一致",
      ),
      requiredString("pack", "在目标服务器上使用的资源包 ID"),
    ],
  ],
]);

const S3_CDN_FIELDS: readonly SchemaField[] = [
  requiredString("domain", Messages.src.config.schema.configFile.text0350),
  field("protocol", Messages.src.config.schema.configFile.text0351, {
    values: ["https", "http"],
  }),
];
const S3_TIMEOUT_FIELDS: readonly SchemaField[] = [
  number("connect", Messages.src.config.schema.configFile.text0352),
  number("socket", Messages.src.config.schema.configFile.text0353),
  number("api_call", Messages.src.config.schema.configFile.text0354, {
    aliases: ["api-call"],
  }),
  number("api_call_attempt", Messages.src.config.schema.configFile.text0355, {
    aliases: ["api-call-attempt"],
  }),
  number(
    "connection_acquisition",
    Messages.src.config.schema.configFile.text0356,
    { aliases: ["connection-acquisition"] },
  ),
];
const S3_RATE_FIELDS: readonly SchemaField[] = [
  number("max_requests", Messages.src.config.schema.configFile.text0357, {
    aliases: ["max-requests"],
  }),
  number("reset_interval", Messages.src.config.schema.configFile.text0358, {
    aliases: ["reset-interval"],
  }),
];
const S3_MULTIPART_FIELDS: readonly SchemaField[] = [
  number("max_concurrency", Messages.src.config.schema.configFile.text0359, {
    aliases: ["max-concurrency"],
    required: true,
  }),
  number("part_size", Messages.src.config.schema.configFile.text0360, {
    aliases: ["part-size"],
  }),
  number("max_retries", Messages.src.config.schema.configFile.text0361, {
    aliases: ["max-retries"],
  }),
];

const MATCHER_TYPE_FIELD = enumField(
  "type",
  Messages.src.config.schema.configFile.text0363,
  [
    ...CONFIG_PATH_MATCHER_TYPES,
    ...CONFIG_PATH_MATCHER_TYPES.map((type) => `!${type}`),
  ],
  {
    required: true,
    valueDetails: Object.fromEntries([
      ...CONFIG_PATH_MATCHER_TYPES.map(
        (type) => [type, CONFIG_PATH_MATCHER_TYPE_DETAILS[type]] as const,
      ),
      ...CONFIG_PATH_MATCHER_TYPES.map(
        (type) =>
          [
            `!${type}`,
            Messages.src.config.schema.configFile.text0362(
              CONFIG_PATH_MATCHER_TYPE_DETAILS[type],
            ),
          ] as const,
      ),
    ]),
  },
);

const MATCHER_FIELDS = new Map<string, readonly SchemaField[]>([
  [
    "any_of",
    [
      list("terms", Messages.src.config.schema.configFile.text0364, {
        aliases: ["term"],
      }),
    ],
  ],
  [
    "all_of",
    [
      list("terms", Messages.src.config.schema.configFile.text0365, {
        aliases: ["term"],
      }),
    ],
  ],
  [
    "inverted",
    [
      list("terms", Messages.src.config.schema.configFile.text0366, {
        aliases: ["term"],
      }),
    ],
  ],
  [
    "contains",
    [requiredString("path", Messages.src.config.schema.configFile.text0367)],
  ],
  [
    "exact",
    [requiredString("path", Messages.src.config.schema.configFile.text0368)],
  ],
  [
    "filename",
    [requiredString("name", Messages.src.config.schema.configFile.text0369)],
  ],
  [
    "pattern",
    [requiredString("pattern", Messages.src.config.schema.configFile.text0370)],
  ],
  [
    "parent_path_suffix",
    [requiredString("suffix", Messages.src.config.schema.configFile.text0371)],
  ],
  [
    "parent_path_prefix",
    [requiredString("prefix", Messages.src.config.schema.configFile.text0372)],
  ],
]);

const RESOLUTION_TYPE_FIELD = enumField(
  "type",
  Messages.src.config.schema.configFile.text0373,
  CONFIG_CONFLICT_RESOLUTION_TYPES,
  { required: true, valueDetails: CONFIG_CONFLICT_RESOLUTION_TYPE_DETAILS },
);

const RESOLUTION_FIELDS = new Map<string, readonly SchemaField[]>([
  [
    "retain_matching",
    [requiredMapping("term", Messages.src.config.schema.configFile.text0374)],
  ],
  [
    "merge_json",
    [bool("deeply", Messages.src.config.schema.configFile.text0375)],
  ],
  ["merge_atlas", []],
  ["merge_font", []],
  ["merge_pack_mcmeta", []],
  ["merge_legacy_model", []],
  [
    "conditional",
    [
      requiredMapping("term", Messages.src.config.schema.configFile.text0376),
      requiredMapping(
        "resolution",
        Messages.src.config.schema.configFile.text0377,
      ),
    ],
  ],
]);

const DUPLICATED_HANDLER_ITEM_FIELDS: readonly SchemaField[] = [
  requiredMapping("term", Messages.src.config.schema.configFile.text0378),
  requiredMapping("resolution", Messages.src.config.schema.configFile.text0379),
];

const DAMAGE_INDICATOR_SCHEME_FIELDS: readonly SchemaField[] = [
  enumField("type", "伤害数字显示方案类型", ["text"], { required: true }),
  field("text", "伤害数字 MiniMessage 文本", { required: true }),
  mapping("position", "伤害数字生成位置的随机散布"),
  mapping("animation", "伤害数字缩放和移除动画"),
  list("condition", "显示方案生效条件", { aliases: ["conditions"] }),
];

function damageIndicatorSchemeFields(
  path: readonly string[],
): readonly SchemaField[] | undefined {
  if (!pathStartsWith(path, ["damage_indicator", "schemes"]))
    return undefined;
  const relative = path
    .slice(2)
    .filter((segment) => !isListIndex(segment));
  if (relative.length === 0) return DAMAGE_INDICATOR_SCHEME_FIELDS;
  switch (relative.join(".")) {
    case "position":
      return [
        number("angle_spread", "水平方向随机散布角度", {
          aliases: ["angle-spread"],
        }),
        number("height_spread", "相对实体高度的垂直随机散布", {
          aliases: ["height-spread"],
        }),
      ];
    case "animation":
      return [
        number("spawn_scale", "生成时缩放", { aliases: ["spawn-scale"] }),
        number("pop_scale", "弹出阶段缩放", { aliases: ["pop-scale"] }),
        number("settle_scale", "稳定阶段缩放", {
          aliases: ["settle-scale"],
        }),
        number("pop_delay", "弹出阶段延迟 tick", {
          aliases: ["pop-delay"],
        }),
        number("settle_delay", "稳定阶段延迟 tick", {
          aliases: ["settle-delay"],
        }),
        number("shrink_delay", "缩小阶段延迟 tick", {
          aliases: ["shrink-delay"],
        }),
        number("remove_delay", "移除延迟 tick", {
          aliases: ["remove-delay"],
        }),
      ];
    default:
      return [];
  }
}

function siblingValue(
  context: SchemaContext,
  key: string,
  aliases: readonly string[] = [],
): string | undefined {
  const semantics = new Set([key, ...aliases].map(normalizeConfigPathSegment));
  for (const [candidate, value] of context.siblingValues) {
    if (semantics.has(normalizeConfigPathSegment(candidate))) return value;
  }
  return undefined;
}

const NUMBER_PROVIDER_ROOTS: readonly (readonly string[])[] = [
  ["resource_pack", "protection", "obfuscation", "overlay", "length"],
  ["resource_pack", "protection", "obfuscation", "namespace", "length"],
  ["resource_pack", "protection", "obfuscation", "path", "depth"],
  ["resource_pack", "protection", "obfuscation", "path", "length"],
];

function numberProviderRelativePath(
  context: SchemaContext,
  path: readonly string[],
): readonly string[] | undefined {
  for (const root of NUMBER_PROVIDER_ROOTS) {
    if (!pathStartsWith(path, root)) continue;
    const relative = path.slice(root.length);
    if (relative.length === 0) return relative;

    for (let offset = 0; offset < relative.length; offset += 1) {
      const relativeIndex = relative.length - offset - 1;
      const segment = relative[relativeIndex];
      const parentType = context.ancestorTypes?.[offset];
      if (segment === undefined) return undefined;

      if (segment === "weights") {
        // weights 只结束内置加权配置, 动态字段不是新的随机值配置
        const resolved = resolveNumberProviderType(parentType);
        if (
          relativeIndex !== relative.length - 1 ||
          !resolved ||
          resolved.external ||
          resolved.name !== "weighted"
        )
          return undefined;
        continue;
      }

      if (!numberProviderAllowsNestedField(parentType, segment))
        return undefined;
    }
    return relative;
  }
  return undefined;
}

function duplicateFields(
  context: SchemaContext,
  path: readonly string[],
): readonly SchemaField[] | undefined {
  if (!pathStartsWith(path, ["resource_pack", "duplicated_files_handler"]))
    return undefined;
  const relative = path.slice(2);
  if (relative.length === 1 && isListIndex(relative[0]))
    return DUPLICATED_HANDLER_ITEM_FIELDS;
  const last = relative.at(-1);
  const beforeLast = relative.at(-2);
  if (
    last === "term" ||
    last === "terms" ||
    (isListIndex(last) && (beforeLast === "term" || beforeLast === "terms"))
  ) {
    const rawType = siblingValue(context, "type");
    const withoutInversion = rawType?.startsWith("!")
      ? rawType.slice(1)
      : rawType;
    const type = withoutInversion?.startsWith("craftengine:")
      ? withoutInversion.slice("craftengine:".length)
      : withoutInversion;
    return [
      MATCHER_TYPE_FIELD,
      ...(type === undefined ? [] : (MATCHER_FIELDS.get(type) ?? [])),
    ];
  }
  if (last === "resolution") {
    const rawType = siblingValue(context, "type");
    const type = rawType?.startsWith("craftengine:")
      ? rawType.slice("craftengine:".length)
      : rawType;
    return [
      RESOLUTION_TYPE_FIELD,
      ...(type === undefined ? [] : (RESOLUTION_FIELDS.get(type) ?? [])),
    ];
  }
  return undefined;
}

export function configFileFieldsForContext(
  context: SchemaContext,
): readonly SchemaField[] {
  const path = normalizeConfigPath(
    context.path[0]?.toLowerCase() === "config.yml"
      ? context.path.slice(1)
      : context.path,
  );

  const indicatorFields = damageIndicatorSchemeFields(path);
  if (indicatorFields !== undefined) return indicatorFields;

  const networkProcessorFields = globalNetworkProcessorFields(context, path);
  if (networkProcessorFields !== undefined) return networkProcessorFields;

  const bedrockFields = bedrockListEntryFields(path);
  if (bedrockFields !== undefined) return bedrockFields;

  if (pathStartsWith(path, ["resource_pack", "workflows"]) && path.length > 2) {
    const relative = path.slice(2);
    if (relative.length === 1) return WORKFLOW_FIELDS;
    if (relative[1] === "steps") {
      if (relative.length > 3) return [];
      const rawType = siblingValue(context, "type");
      const type = rawType?.startsWith("craftengine:")
        ? rawType.slice("craftengine:".length)
        : rawType;
      return type === "generate_bedrock_pack"
        ? GENERATE_BEDROCK_PACK_STEP_FIELDS
        : WORKFLOW_STEP_FIELDS;
    }
    return [];
  }

  if (pathStartsWith(path, ["resource_pack", "packs"]) && path.length > 2) {
    const relative = path.slice(2);
    if (relative.length === 1) {
      const rawType = siblingValue(context, "type");
      const type = rawType?.startsWith("craftengine:")
        ? rawType.slice("craftengine:".length)
        : rawType;
      return [
        PACK_TYPE_FIELD,
        PACK_DEFAULT_FIELD,
        PACK_DEPENDENCIES_FIELD,
        PACK_CONFLICTS_FIELD,
        ...(type === undefined ? [] : (PACK_TYPE_FIELDS.get(type) ?? [])),
      ];
    }
    switch (relative.slice(1).join(".")) {
      case "cdn":
        return S3_CDN_FIELDS;
      case "timeout":
        return S3_TIMEOUT_FIELDS;
      case "rate_map":
      case "rate_limit":
        return S3_RATE_FIELDS;
      case "multipart_upload":
        return S3_MULTIPART_FIELDS;
      default:
        return [];
    }
  }

  const conflictFields = duplicateFields(context, path);
  if (conflictFields !== undefined) return conflictFields;

  const providerRelative = numberProviderRelativePath(context, path);
  if (providerRelative !== undefined) {
    if (providerRelative.at(-1) === "weights") {
      return [
        number("<result>", Messages.src.config.schema.configFile.text0380),
      ];
    }
    const type = siblingValue(context, "type");
    const fields = sharedNumberProviderFields(type);
    const resolved = resolveNumberProviderType(type);
    if (resolved?.external || resolved?.name !== "exponential") return fields;
    const hasMean = siblingValue(context, "mean") !== undefined;
    return fields.map((candidate) =>
      candidate.label === "lambda" && !hasMean
        ? { ...candidate, required: true }
        : candidate,
    );
  }

  const key = path.join(".");
  return STATIC_FIELDS.get(key) ?? ADDITIONAL_STATIC_FIELDS.get(key) ?? [];
}
