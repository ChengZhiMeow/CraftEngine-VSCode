// 原版 net.minecraft.world.level.block.SoundType 的静态字段名 (按 Minecraft 26.3 源码声明顺序),
// 已覆盖 1.21.x 以来出现过的全部名称. CE 26.11 的 settings.sounds 写成字符串时,
// 会把名称转成大写后反射查找同名静态字段 (SoundUtils.blockSoundsByName / SoundTypeProxy.getByName),
// 所以能否解析取决于服务端版本, 这里只用于补全、提示和声音引用
export const VANILLA_BLOCK_SOUND_TYPES = [
  "empty", "wood", "gravel", "grass", "lily_pad", "stone", "metal", "glass",
  "wool", "sand", "snow", "powder_snow", "ladder", "anvil", "slime_block",
  "honey_block", "wet_grass", "coral_block", "bamboo", "bamboo_sapling",
  "scaffolding", "sweet_berry_bush", "crop", "hard_crop", "vine", "nether_wart",
  "lantern", "stem", "nylium", "fungus", "roots", "shroomlight",
  "weeping_vines", "twisting_vines", "soul_sand", "soul_soil", "basalt",
  "wart_block", "netherrack", "nether_bricks", "nether_sprouts", "nether_ore",
  "bone_block", "netherite_block", "ancient_debris", "lodestone", "chain",
  "nether_gold_ore", "gilded_blackstone", "candle", "amethyst",
  "amethyst_cluster", "small_amethyst_bud", "medium_amethyst_bud",
  "large_amethyst_bud", "tuff", "tuff_bricks", "polished_tuff", "calcite",
  "dripstone_block", "pointed_dripstone", "copper", "copper_bulb",
  "copper_grate", "copper_golem_statue", "cave_vines", "spore_blossom",
  "cactus_flower", "azalea", "flowering_azalea", "moss_carpet", "pink_petals",
  "leaf_litter", "moss", "big_dripleaf", "small_dripleaf", "rooted_dirt",
  "hanging_roots", "azalea_leaves", "sculk_sensor", "sculk_catalyst", "sculk",
  "sculk_vein", "sculk_shrieker", "glow_lichen", "deepslate",
  "deepslate_bricks", "deepslate_tiles", "polished_deepslate", "froglight",
  "frogspawn", "mangrove_roots", "muddy_mangrove_roots", "mud", "mud_bricks",
  "packed_mud", "hanging_sign", "nether_wood_hanging_sign",
  "bamboo_wood_hanging_sign", "bamboo_wood", "nether_wood", "cherry_wood",
  "cherry_sapling", "cherry_leaves", "cherry_wood_hanging_sign",
  "chiseled_bookshelf", "shelf", "suspicious_sand", "suspicious_gravel",
  "decorated_pot", "decorated_pot_cracked", "trial_spawner", "sponge",
  "wet_sponge", "vault", "creaking_heart", "heavy_core", "cobweb", "spawner",
  "resin", "resin_bricks", "iron", "dried_ghast", "sulfur", "potent_sulfur",
  "sulfur_spike", "cinnabar", "shelf_mushroom", "poplar_leaves", "straw_bed",
  "red_shrub",
  // Minecraft 26.4 把 SoundType 换成了数据驱动的 block_sound_set 注册表
  // (data/minecraft/block_sound_set/*.json), 以下是只在该注册表里出现的名称
  "amethyst_block", "blue_ice", "brittle_ice", "chiseled_soulshale", "fire",
  "frosted_ice", "ice", "ice_crystal", "icicle", "packed_ice",
] as const;

export type BlockSoundChannel = "break" | "step" | "place" | "hit" | "fall";

export const BLOCK_SOUND_CHANNELS: readonly BlockSoundChannel[] = [
  "break",
  "step",
  "place",
  "hit",
  "fall",
];

// SoundEvents.EMPTY, 不对应任何声音文件
const EMPTY = "intentionally_empty";

// 五个通道 (break/step/place/hit/fall) 不是 block.<名称>.<通道> 的类型;
// 字符串表示统一前缀 <前缀>.<通道>
const EVENT_OVERRIDES: Readonly<
  Record<string, string | readonly [string, string, string, string, string]>
> = {
  empty: [EMPTY, EMPTY, EMPTY, EMPTY, EMPTY],
  // 26.4 data/minecraft/block_sound_set/fire.json
  fire: [
    "block.fire.extinguish",
    "block.wool.step",
    "block.wool.place",
    "block.wool.hit",
    "block.wool.fall",
  ],
  lily_pad: [
    "block.big_dripleaf.break",
    "block.big_dripleaf.step",
    "block.lily_pad.place",
    "block.big_dripleaf.hit",
    "block.big_dripleaf.fall",
  ],
  bamboo_sapling: [
    "block.bamboo_sapling.break",
    "block.bamboo.step",
    "block.bamboo_sapling.place",
    "block.bamboo_sapling.hit",
    "block.bamboo.fall",
  ],
  sweet_berry_bush: [
    "block.sweet_berry_bush.break",
    "block.grass.step",
    "block.sweet_berry_bush.place",
    "block.grass.hit",
    "block.grass.fall",
  ],
  crop: [
    "block.crop.break",
    "block.grass.step",
    "item.crop.plant",
    "block.grass.hit",
    "block.grass.fall",
  ],
  hard_crop: [
    "block.wood.break",
    "block.wood.step",
    "item.crop.plant",
    "block.wood.hit",
    "block.wood.fall",
  ],
  nether_wart: [
    "block.nether_wart.break",
    "block.stone.step",
    "item.nether_wart.plant",
    "block.stone.hit",
    "block.stone.fall",
  ],
  twisting_vines: "block.weeping_vines",
  amethyst: "block.amethyst_block",
  small_amethyst_bud: [
    "block.small_amethyst_bud.break",
    "block.amethyst_cluster.step",
    "block.small_amethyst_bud.place",
    "block.amethyst_cluster.hit",
    "block.amethyst_cluster.fall",
  ],
  medium_amethyst_bud: [
    "block.medium_amethyst_bud.break",
    "block.amethyst_cluster.step",
    "block.medium_amethyst_bud.place",
    "block.amethyst_cluster.hit",
    "block.amethyst_cluster.fall",
  ],
  large_amethyst_bud: [
    "block.large_amethyst_bud.break",
    "block.amethyst_cluster.step",
    "block.large_amethyst_bud.place",
    "block.amethyst_cluster.hit",
    "block.amethyst_cluster.fall",
  ],
  cactus_flower: [
    "block.cactus_flower.break",
    EMPTY,
    "block.cactus_flower.place",
    EMPTY,
    EMPTY,
  ],
  glow_lichen: [
    "block.grass.break",
    "block.vine.step",
    "block.grass.place",
    "block.grass.hit",
    "block.grass.fall",
  ],
  decorated_pot_cracked: [
    "block.decorated_pot.shatter",
    "block.decorated_pot.step",
    "block.decorated_pot.place",
    "block.decorated_pot.hit",
    "block.decorated_pot.fall",
  ],
  resin: [
    "block.resin.break",
    "block.resin.step",
    "block.resin.place",
    EMPTY,
    "block.resin.fall",
  ],
  dried_ghast: [
    "block.dried_ghast.break",
    "block.dried_ghast.step",
    EMPTY,
    EMPTY,
    "block.dried_ghast.fall",
  ],
  shelf_mushroom: [
    "block.shelf_mushroom.break",
    "block.shelf_mushroom.step",
    "block.shelf_mushroom.place",
    EMPTY,
    "block.shelf_mushroom.fall",
  ],
  red_shrub: [
    "block.red_shrub.break",
    EMPTY,
    "block.red_shrub.place",
    EMPTY,
    EMPTY,
  ],
};

// SoundType 自身的 volume/pitch (未列出的均为 1/1)
const VOLUME_PITCH: Readonly<Record<string, readonly [number, number]>> = {
  metal: [1, 1.5],
  anvil: [0.3, 1],
  twisting_vines: [1, 0.5],
};

// SoundUtils.fromNMSSoundType: 各通道在 SoundType 的 volume/pitch 上再乘的系数
const CHANNEL_FACTORS: Readonly<
  Record<BlockSoundChannel, readonly [volume: number, pitch: number]>
> = {
  break: [1, 0.8],
  step: [0.15, 1],
  place: [1, 0.8],
  hit: [0.5, 0.5],
  fall: [0.5, 0.75],
};

export interface VanillaBlockSoundChannel {
  readonly channel: BlockSoundChannel;
  // 声音事件 ID (不含命名空间); SoundEvents.EMPTY 的通道不会列出
  readonly event: string;
  readonly volume: number;
  readonly pitch: number;
}

const KNOWN = new Set<string>(VANILLA_BLOCK_SOUND_TYPES);

export function isVanillaBlockSoundType(name: string): boolean {
  return KNOWN.has(name.toLowerCase());
}

// 按 CE 的方式 (忽略大小写) 查找原版 SoundType, 返回推导出的各通道声音; 未知名称返回 undefined
export function vanillaBlockSoundChannels(
  name: string,
): readonly VanillaBlockSoundChannel[] | undefined {
  const normalized = name.toLowerCase();
  if (!KNOWN.has(normalized)) return undefined;
  const override = EVENT_OVERRIDES[normalized];
  const [baseVolume, basePitch] = VOLUME_PITCH[normalized] ?? [1, 1];
  return BLOCK_SOUND_CHANNELS.flatMap((channel, index) => {
    const event =
      override === undefined
        ? `block.${normalized}.${channel}`
        : typeof override === "string"
          ? `${override}.${channel}`
          : override[index]!;
    if (event === EMPTY) return [];
    const [volumeFactor, pitchFactor] = CHANNEL_FACTORS[channel];
    return [
      {
        channel,
        event,
        volume: Number((baseVolume * volumeFactor).toFixed(4)),
        pitch: Number((basePitch * pitchFactor).toFixed(4)),
      },
    ];
  });
}
