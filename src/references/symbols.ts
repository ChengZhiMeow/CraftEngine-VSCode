import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BlockDefinition } from "../config/block/model.js";
import type { FurnitureDefinition } from "../config/furniture/model.js";
import type { ItemDefinition } from "../config/item/model.js";
import type { LootDefinition } from "../config/loot/model.js";
import type {
  ConfigurationSource,
  ConfigurationSourceKind,
  PackSource,
  ParsedYamlFile,
  ResourceKind,
} from "../config/model.js";
import { parseLooseScalar } from "../config/parsing/craftEngineYaml.js";
import type { GenericResourceDefinition } from "../config/resource/model.js";
import type { LanguageEntry } from "../config/text/languageCatalog.js";
import { scanMiniMessageDocument } from "../config/text/miniMessageScanner.js";
import type { TextRange } from "../diagnostics/model.js";
import type { MiniMessageReference } from "../text/minimessage/parser.js";
import { makeIdentifier, splitIdentifier } from "../util/identifiers.js";
import { canonicalPath, isPathInside } from "../util/paths.js";
import type { WorkspaceIndex } from "../workspace/model.js";
import {
  configurationIdReferences,
  type ConfigurationIdReference,
} from "./configuration.js";

export type SymbolKind =
  | Exclude<ResourceKind, "vanilla-loot">
  | "template"
  | "language"
  | "server-language";

export type SymbolRole = "definition" | "alias" | "reference";

export interface SymbolSite {
  readonly kind: SymbolKind;
  // 归一化后的 ID: 标识符类统一小写, 模板与翻译键保留原文
  readonly id: string;
  // 归一化的 resources 根目录; 无法判定时为空串
  readonly root: string;
  readonly uri: string;
  readonly range: TextRange;
  readonly role: SymbolRole;
  readonly active: boolean;
  // ZIP 资源包的解压缓存与资源包 JSON 之外的只读来源不允许被重命名改写
  readonly readonly: boolean;
  readonly sourceKind?: ConfigurationSourceKind;
}

export interface SymbolGroup {
  readonly kind: SymbolKind;
  readonly id: string;
  readonly root: string;
  readonly definitions: readonly SymbolSite[];
  readonly references: readonly SymbolSite[];
}

export interface SymbolIndex {
  readonly generation: number;
  readonly groups: ReadonlyMap<string, SymbolGroup>;
  readonly byUri: ReadonlyMap<string, readonly SymbolSite[]>;
  readonly vanillaLanguageKeys: ReadonlySet<string>;
  // 建索引时各文件的文本: 判断旧索引对某个文件是否仍然有效
  readonly texts?: ReadonlyMap<string, { readonly text: string }>;
}

export interface SymbolIndexInput {
  readonly index: WorkspaceIndex;
  readonly languageEntries?: readonly LanguageEntry[];
}

const CASE_SENSITIVE_KINDS: ReadonlySet<SymbolKind> = new Set([
  "template",
  "language",
  "server-language",
]);

export function isIdentifierSymbolKind(kind: SymbolKind): boolean {
  return kind !== "language" && kind !== "server-language";
}

export function normalizeSymbolId(kind: SymbolKind, id: string): string {
  return CASE_SENSITIVE_KINDS.has(kind) ? id : id.toLowerCase();
}

export function symbolKey(kind: SymbolKind, root: string, id: string): string {
  return `${kind}\u0000${root}\u0000${normalizeSymbolId(kind, id)}`;
}

type ReferencingDefinition =
  | ItemDefinition
  | BlockDefinition
  | FurnitureDefinition
  | LootDefinition
  | GenericResourceDefinition;

// 定义对象在未改动的文件之间会被复用, 字段引用按定义对象记忆化
const ID_REFERENCE_CACHE = new WeakMap<
  ReferencingDefinition,
  readonly ConfigurationIdReference[]
>();

function idReferencesFor(
  bucket: 0 | 1 | 2 | 3 | 4,
  definition: ReferencingDefinition,
): readonly ConfigurationIdReference[] {
  const cached = ID_REFERENCE_CACHE.get(definition);
  if (cached) return cached;
  const result = configurationIdReferences(
    bucket === 0 ? [definition as ItemDefinition] : [],
    bucket === 1 ? [definition as BlockDefinition] : [],
    bucket === 2 ? [definition as FurnitureDefinition] : [],
    bucket === 3 ? [definition as LootDefinition] : [],
    bucket === 4 ? [definition as GenericResourceDefinition] : [],
  );
  ID_REFERENCE_CACHE.set(definition, result);
  return result;
}

interface TextReference {
  readonly kind: SymbolKind;
  readonly id: string;
  readonly range: TextRange;
}

// ParsedYamlFile 在文件未变化时由解析缓存复用, 文本扫描结果跟着它缓存
const TEXT_REFERENCE_CACHE = new WeakMap<
  ParsedYamlFile,
  Map<string, readonly TextReference[]>
>();

function miniMessageKind(
  kind: MiniMessageReference["kind"],
): SymbolKind | undefined {
  switch (kind) {
    case "language":
      return "language";
    case "server-language":
      return "server-language";
    case "image":
      return "image";
    case "attribute":
      return "attribute";
    default:
      return undefined;
  }
}

function textReferencesFor(
  parsed: ParsedYamlFile,
  defaultNamespace: string | undefined,
): readonly TextReference[] {
  let byNamespace = TEXT_REFERENCE_CACHE.get(parsed);
  if (!byNamespace) {
    byNamespace = new Map();
    TEXT_REFERENCE_CACHE.set(parsed, byNamespace);
  }
  const cacheKey = defaultNamespace ?? "";
  const cached = byNamespace.get(cacheKey);
  if (cached) return cached;

  const result: TextReference[] = [];
  let occurrences: ReturnType<typeof scanMiniMessageDocument>;
  try {
    occurrences = scanMiniMessageDocument(
      parsed,
      defaultNamespace === undefined ? {} : { defaultNamespace },
    );
  } catch {
    occurrences = [];
  }
  for (const occurrence of occurrences)
    for (const reference of occurrence.scan.references) {
      if (reference.dynamic || reference.id === "") continue;
      const kind = miniMessageKind(reference.kind);
      if (!kind) continue;
      result.push({
        kind,
        id: isIdentifierSymbolKind(kind)
          ? makeIdentifier(reference.id, "minecraft")
          : reference.id,
        range: reference.range,
      });
    }

  // 模板调用: template / templates 字段的每个标量值
  for (const section of parsed.sections) {
    if (section.generated !== undefined) continue;
    for (const [fieldPath, range] of section.ranges.values) {
      if (!/(?:^|\.)(?:template|templates)(?:\.\d+)?$/u.test(fieldPath))
        continue;
      const raw = parseLooseScalar(parsed.text.slice(range.start, range.end));
      // template 写成列表时, 列表自身的范围也会命中这里, 只保留单个标量
      if (
        typeof raw !== "string" ||
        raw === "" ||
        raw.includes("${") ||
        /[\r\n[\]{}]/u.test(raw) ||
        raw.startsWith("- ")
      )
        continue;
      result.push({
        kind: "template",
        id: makeIdentifier(raw, "minecraft"),
        range,
      });
    }
  }
  byNamespace.set(cacheKey, result);
  return result;
}

// 跨代际的按文档缓存: 工作区每次重建都会生成新的定义对象, 按对象缓存会全部失效.
// 定义内容只取决于文件自身文本、模板与所属包, 这三者都没变时直接复用上一次的字段引用
interface DocumentIdReferences {
  readonly text: string;
  readonly context: string;
  readonly references: readonly ConfigurationIdReference[];
}

const DOCUMENT_ID_REFERENCES = new Map<string, DocumentIdReferences>();
let templateTexts = new Map<string, string>();
let templateEpoch = 0;

function updateTemplateEpoch(index: WorkspaceIndex): void {
  // 只看模板本身的文本和位置: 模板文件里其他部分的改动不影响别的文件的引用
  const next = new Map<string, string>();
  for (const template of index.templates) {
    const text = index.parsedFiles.get(template.uri)?.text ?? "";
    next.set(
      `${template.uri}\u0000${template.keyRange.start}`,
      text.slice(template.keyRange.start, template.entryRange.end),
    );
  }
  let changed = next.size !== templateTexts.size;
  if (!changed)
    for (const [uri, text] of next)
      if (templateTexts.get(uri) !== text) {
        changed = true;
        break;
      }
  if (changed) {
    templateEpoch += 1;
    DOCUMENT_ID_REFERENCES.clear();
  }
  templateTexts = next;
}

function documentIdReferences(
  index: WorkspaceIndex,
  uri: string,
  buckets: readonly (readonly ReferencingDefinition[])[],
): readonly ConfigurationIdReference[] {
  const compute = (): ConfigurationIdReference[] =>
    buckets.flatMap((definitions, bucket) =>
      definitions.flatMap((definition) =>
        idReferencesFor(bucket as 0 | 1 | 2 | 3 | 4, definition),
      ),
    );
  const text = index.parsedFiles.get(uri)?.text;
  const first = buckets.find((definitions) => definitions.length > 0)?.[0];
  if (text === undefined || !first) return compute();
  const pack = first.source.pack;
  const context = `${templateEpoch}\u0000${pack.namespace}\u0000${pack.resourcesRoot}\u0000${pack.active}\u0000${buckets.map((definitions) => definitions.length).join(",")}`;
  const cached = DOCUMENT_ID_REFERENCES.get(uri);
  if (cached && cached.text === text && cached.context === context)
    return cached.references;
  const references = compute();
  DOCUMENT_ID_REFERENCES.set(uri, { text, context, references });
  return references;
}

function referenceKind(
  kind: ConfigurationIdReference["kind"],
): SymbolKind | undefined {
  // 模板调用统一由 textReferencesFor 收集
  return kind === "template" ? undefined : kind;
}

export function buildSymbolIndex(input: SymbolIndexInput): SymbolIndex {
  const { index } = input;
  updateTemplateEpoch(index);
  for (const uri of DOCUMENT_ID_REFERENCES.keys())
    if (!index.documents.has(uri)) DOCUMENT_ID_REFERENCES.delete(uri);
  const sites: SymbolSite[] = [];
  const seen = new Set<string>();
  const packByUri = new Map<string, PackSource>();
  const canonicalRoots = index.resourceRoots.map((root) => ({
    root: canonicalPath(root),
    raw: root,
    plugin: path.dirname(root),
  }));

  const rootCache = new Map<string, string>();
  const rootForUri = (uri: string): string => {
    const cached = rootCache.get(uri);
    if (cached !== undefined) return cached;
    const root = resolveRoot(uri);
    rootCache.set(uri, root);
    return root;
  };
  const resolveRoot = (uri: string): string => {
    const pack = packByUri.get(uri);
    if (pack) return canonicalPath(pack.resourcesRoot);
    let filePath: string;
    try {
      filePath = fileURLToPath(uri);
    } catch {
      return "";
    }
    const inside = canonicalRoots
      .filter((entry) => isPathInside(filePath, entry.raw))
      .sort((left, right) => right.raw.length - left.raw.length)[0];
    if (inside) return inside.root;
    // config.yml / translations 位于 resources 的上一级
    return (
      canonicalRoots.find((entry) => isPathInside(filePath, entry.plugin))
        ?.root ??
      (canonicalRoots.length === 1 ? canonicalRoots[0]!.root : "")
    );
  };

  const push = (site: SymbolSite): void => {
    const key = `${site.role === "reference" ? "r" : "d"}\u0000${site.kind}\u0000${site.root}\u0000${site.id}\u0000${site.uri}\u0000${site.range.start}\u0000${site.range.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    sites.push(site);
  };

  const define = (
    kind: SymbolKind,
    id: string,
    source: ConfigurationSource,
    role: "definition" | "alias" = "definition",
    readonlySource = false,
  ): void => {
    if (!packByUri.has(source.uri)) packByUri.set(source.uri, source.pack);
    push({
      kind,
      id: normalizeSymbolId(kind, id),
      root: canonicalPath(source.pack.resourcesRoot),
      uri: source.uri,
      range: source.idRange,
      role,
      active: source.pack.active,
      readonly: readonlySource || source.pack.archive !== undefined,
      sourceKind: source.kind,
    });
  };

  for (const image of index.images) define("image", image.id, image.source);
  for (const item of index.items) {
    define("item", item.id, item.source);
    for (const alias of item.aliases ?? [])
      define("item", alias, item.source, "alias");
  }
  for (const block of index.blocks) define("block", block.id, block.source);
  for (const furniture of index.furniture) {
    define("furniture", furniture.id, furniture.source);
    for (const alias of furniture.aliases ?? [])
      define("furniture", alias, furniture.source, "alias");
  }
  for (const loot of index.lootTables) define("loot", loot.id, loot.source);
  for (const equipment of index.equipments)
    define("equipment", equipment.id, equipment.source);
  for (const song of index.jukeboxSongs)
    define("jukebox-song", song.id, song.source);
  for (const event of index.soundEvents)
    define(
      "sound-event",
      event.id,
      event.source,
      "definition",
      event.origin !== "craftengine-yaml",
    );
  for (const resource of index.genericResources)
    define(resource.kind, resource.id, resource.source);
  for (const template of index.templates) {
    if (!packByUri.has(template.uri)) packByUri.set(template.uri, template.pack);
    push({
      kind: "template",
      id: template.id,
      root: canonicalPath(template.pack.resourcesRoot),
      uri: template.uri,
      range: template.keyRange,
      role: "definition",
      active: template.pack.active,
      readonly: template.pack.archive !== undefined,
      sourceKind: "direct",
    });
  }

  const vanillaLanguageKeys = new Set<string>();
  for (const entry of input.languageEntries ?? []) {
    if (entry.source.kind === "vanilla") {
      vanillaLanguageKeys.add(entry.key);
      continue;
    }
    const pack = entry.source.pack;
    if (pack && !packByUri.has(entry.source.uri))
      packByUri.set(entry.source.uri, pack);
    push({
      kind: entry.domain === "client" ? "language" : "server-language",
      id: entry.key,
      root: pack ? canonicalPath(pack.resourcesRoot) : rootForUri(entry.source.uri),
      uri: entry.source.uri,
      range: entry.source.keyRange ?? entry.source.range,
      role: "definition",
      active: pack?.active !== false,
      readonly: pack?.archive !== undefined,
      sourceKind: "direct",
    });
  }

  const refer = (
    kind: SymbolKind,
    id: string,
    uri: string,
    range: TextRange,
  ): void => {
    const pack = packByUri.get(uri);
    push({
      kind,
      id: normalizeSymbolId(kind, id),
      root: rootForUri(uri),
      uri,
      range,
      role: "reference",
      active: pack?.active !== false,
      readonly: pack?.archive !== undefined,
    });
  };

  for (const [uri, document] of index.documents) {
    const buckets: readonly (readonly ReferencingDefinition[])[] = [
      document.items,
      document.blocks,
      document.furniture,
      document.lootTables,
      document.genericResources,
    ];
    for (const reference of documentIdReferences(index, uri, buckets)) {
      const kind = referenceKind(reference.kind);
      if (kind) refer(kind, reference.identifier, uri, reference.range);
    }
    for (const song of document.jukeboxSongs) {
      const range = song.source.fieldValueRanges.get("sound");
      if (range && song.sound && !song.sound.includes("${"))
        refer(
          "sound-event",
          makeIdentifier(song.sound, "minecraft"),
          uri,
          range,
        );
    }
  }

  for (const reference of index.crossDomainReferences)
    if (reference.valid)
      refer(reference.kind, reference.identifier, reference.uri, reference.range);

  for (const reference of index.soundDataReferences)
    refer(
      "sound-event",
      makeIdentifier(reference.eventId, "minecraft"),
      reference.source.uri,
      reference.idRange,
    );
  for (const event of index.soundEvents)
    for (const entry of event.entries)
      if (entry.type === "event")
        refer(
          "sound-event",
          makeIdentifier(entry.name, "minecraft"),
          event.source.uri,
          entry.nameRange,
        );

  for (const image of index.images) {
    if (image.spec.kind !== "reference") continue;
    const range = image.source.fieldValueRanges.get("ref");
    if (!range || image.spec.ref.includes("${")) continue;
    refer(
      "image",
      image.spec.ref.includes(":")
        ? image.spec.ref
        : `${image.namespace}:${image.spec.ref}`,
      image.source.uri,
      range,
    );
  }

  for (const parsed of index.parsedFiles.values())
    for (const reference of textReferencesFor(
      parsed,
      packByUri.get(parsed.uri)?.namespace,
    ))
      refer(reference.kind, reference.id, parsed.uri, reference.range);

  const mutableGroups = new Map<
    string,
    {
      kind: SymbolKind;
      id: string;
      root: string;
      definitions: SymbolSite[];
      references: SymbolSite[];
    }
  >();
  const byUri = new Map<string, SymbolSite[]>();
  for (const site of sites) {
    const key = symbolKey(site.kind, site.root, site.id);
    let group = mutableGroups.get(key);
    if (!group) {
      group = {
        kind: site.kind,
        id: site.id,
        root: site.root,
        definitions: [],
        references: [],
      };
      mutableGroups.set(key, group);
    }
    (site.role === "reference" ? group.references : group.definitions).push(
      site,
    );
    const bucket = byUri.get(site.uri);
    if (bucket) bucket.push(site);
    else byUri.set(site.uri, [site]);
  }

  return {
    generation: index.generation,
    texts: index.parsedFiles,
    groups: mutableGroups,
    byUri,
    vanillaLanguageKeys,
  };
}

export function symbolGroupFor(
  index: SymbolIndex,
  site: Pick<SymbolSite, "kind" | "root" | "id">,
): SymbolGroup | undefined {
  return index.groups.get(symbolKey(site.kind, site.root, site.id));
}

// 光标处的符号: 范围最小者优先, 同范围时定义优先于引用
export function symbolSiteAt(
  index: SymbolIndex,
  uri: string,
  offset: number,
): SymbolSite | undefined {
  return (index.byUri.get(uri) ?? [])
    .filter((site) => offset >= site.range.start && offset <= site.range.end)
    .sort(
      (left, right) =>
        left.range.end -
          left.range.start -
          (right.range.end - right.range.start) ||
        Number(left.role === "reference") - Number(right.role === "reference"),
    )[0];
}

export interface SymbolTextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const ID_CHARACTER = /[A-Za-z0-9_.\-/]/u;

function findBounded(
  text: string,
  needle: string,
  caseSensitive: boolean,
  rejectColonBefore: boolean,
): number {
  if (needle === "") return -1;
  const haystack = caseSensitive ? text : text.toLowerCase();
  const wanted = caseSensitive ? needle : needle.toLowerCase();
  let from = 0;
  for (;;) {
    const found = haystack.indexOf(wanted, from);
    if (found < 0) return -1;
    const before = found === 0 ? "" : text[found - 1]!;
    const after = text[found + needle.length] ?? "";
    if (
      !ID_CHARACTER.test(before) &&
      (!rejectColonBefore || before !== ":") &&
      !ID_CHARACTER.test(after)
    )
      return found;
    from = found + 1;
  }
}

// 在一处符号的原文里定位旧 ID 并给出替换; 原文里找不到旧 ID (例如由模板参数拼出) 时返回 undefined
export function symbolTextEdit(
  site: SymbolSite,
  text: string,
  newId: string,
): SymbolTextEdit | undefined {
  if (!isIdentifierSymbolKind(site.kind)) {
    const found = findBounded(text, site.id, true, false);
    return found < 0
      ? undefined
      : { start: found, end: found + site.id.length, text: newId };
  }
  const caseSensitive = site.kind === "template";
  const full = findBounded(text, site.id, caseSensitive, true);
  if (full >= 0)
    return { start: full, end: full + site.id.length, text: newId };
  const [oldNamespace, oldPath] = splitIdentifier(site.id, "minecraft");
  // 省略命名空间的写法: 定义处由资源包命名空间补全, 引用处只有 minecraft 可以省略
  if (site.role === "reference" && oldNamespace !== "minecraft")
    return undefined;
  const short = findBounded(text, oldPath, caseSensitive, true);
  if (short < 0) return undefined;
  const [newNamespace, newPath] = splitIdentifier(newId, "minecraft");
  return {
    start: short,
    end: short + oldPath.length,
    text: newNamespace === oldNamespace ? newPath : newId,
  };
}
