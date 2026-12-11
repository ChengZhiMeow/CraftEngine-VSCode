import * as path from "node:path";

import * as vscode from "vscode";

import type { ItemDefinition } from "../config/item/model.js";
import type { PackSource } from "../config/model.js";
import type { TextRange } from "../diagnostics/model.js";
import { Messages } from "../messages.js";
import type { WorkspaceIndex } from "../workspace/model.js";
import { rangeInFile, type ViewSupport } from "./support.js";

export type ResourceEntryKind =
  keyof typeof Messages.src.providers.refactor.kinds;

export interface ResourceEntry {
  readonly kind: ResourceEntryKind;
  readonly id: string;
  readonly uri: string;
  readonly idRange: TextRange;
  readonly entryRange: TextRange;
  readonly pack: PackSource;
  readonly direct: boolean;
  readonly item?: ItemDefinition;
}

const KIND_ORDER: readonly ResourceEntryKind[] = [
  "item",
  "block",
  "furniture",
  "image",
  "template",
  "recipe",
  "loot",
  "category",
  "equipment",
  "equipment-set",
  "sound-event",
  "jukebox-song",
  "emoji",
  "painting",
  "advancement",
  "entity",
  "attribute",
  "attribute-operation",
  "configured-feature",
  "placed-feature",
  "atlas",
];

const KIND_ICONS: Partial<Record<ResourceEntryKind, string>> = {
  item: "package",
  block: "symbol-constructor",
  furniture: "home",
  image: "file-media",
  template: "symbol-snippet",
  recipe: "beaker",
  loot: "gift",
  category: "library",
  equipment: "shield",
  "equipment-set": "shield",
  "sound-event": "unmute",
  "jukebox-song": "play-circle",
  emoji: "smiley",
  painting: "device-camera",
  advancement: "star-empty",
  entity: "person",
  attribute: "symbol-numeric",
  "attribute-operation": "symbol-operator",
  "configured-feature": "symbol-misc",
  "placed-feature": "symbol-misc",
  atlas: "layers",
};

const SYMBOL_KINDS: Partial<Record<ResourceEntryKind, vscode.SymbolKind>> = {
  item: vscode.SymbolKind.Object,
  block: vscode.SymbolKind.Class,
  furniture: vscode.SymbolKind.Struct,
  image: vscode.SymbolKind.File,
  template: vscode.SymbolKind.Function,
  recipe: vscode.SymbolKind.Method,
  loot: vscode.SymbolKind.Event,
  category: vscode.SymbolKind.Namespace,
  "sound-event": vscode.SymbolKind.Event,
};

export function kindLabel(kind: ResourceEntryKind): string {
  return Messages.src.providers.refactor.kinds[kind];
}

const entryCache = new WeakMap<WorkspaceIndex, readonly ResourceEntry[]>();

// 把索引里各类定义摊平成统一条目, 侧边栏、符号搜索、大纲都用它
export function resourceEntries(index: WorkspaceIndex): readonly ResourceEntry[] {
  const cached = entryCache.get(index);
  if (cached) return cached;
  const entries: ResourceEntry[] = [];
  const seen = new Set<string>();
  const add = (
    kind: ResourceEntryKind,
    definition: {
      readonly id: string;
      readonly source: {
        readonly uri: string;
        readonly idRange: TextRange;
        readonly entryRange: TextRange;
        readonly pack: PackSource;
        readonly kind: string;
      };
    },
    item?: ItemDefinition,
  ): void => {
    const source = definition.source;
    if (!source.uri.startsWith("file:")) return;
    const key = `${kind}\u0000${definition.id}\u0000${source.uri}\u0000${source.idRange.start}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({
      kind,
      id: definition.id,
      uri: source.uri,
      idRange: source.idRange,
      entryRange: source.entryRange,
      pack: source.pack,
      direct: source.kind === "direct",
      ...(item ? { item } : {}),
    });
  };
  for (const item of index.items) add("item", item, item);
  for (const block of index.blocks) add("block", block);
  for (const furniture of index.furniture) add("furniture", furniture);
  for (const image of index.images) add("image", image);
  for (const loot of index.lootTables) add("loot", loot);
  for (const equipment of index.equipments) add("equipment", equipment);
  for (const song of index.jukeboxSongs) add("jukebox-song", song);
  for (const sound of index.soundEvents)
    if (sound.origin === "craftengine-yaml") add("sound-event", sound);
  for (const resource of index.genericResources) add(resource.kind, resource);
  for (const template of index.templates) {
    if (!template.uri.startsWith("file:")) continue;
    const key = `template\u0000${template.id}\u0000${template.uri}\u0000${template.keyRange.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      kind: "template",
      id: template.id,
      uri: template.uri,
      idRange: template.keyRange,
      entryRange: template.entryRange,
      pack: template.pack,
      direct: true,
    });
  }
  entries.sort(
    (left, right) =>
      left.id.localeCompare(right.id) || left.uri.localeCompare(right.uri),
  );
  entryCache.set(index, entries);
  return entries;
}

function packKey(pack: PackSource): string {
  return `${pack.resourcesRoot}\u0000${pack.name}\u0000${pack.subpack ?? ""}`;
}

function packLabel(pack: PackSource): string {
  return pack.subpack ? `${pack.name} / ${pack.subpack}` : pack.name;
}

type Node =
  | { readonly type: "pack"; readonly key: string; readonly pack: PackSource; readonly count: number }
  | {
      readonly type: "kind";
      readonly packKey: string;
      readonly kind: ResourceEntryKind;
      readonly entries: readonly ResourceEntry[];
    }
  | { readonly type: "entry"; readonly entry: ResourceEntry };

export class CraftEngineResourceExplorer
  implements vscode.TreeDataProvider<Node>, vscode.Disposable
{
  public static readonly viewId = "craftengineYaml.resources";
  private readonly emitter = new vscode.EventEmitter<Node | Node[] | undefined>();
  // 条目节点按 id 保留同一个对象, 图标渲染完后才能只刷新这些节点
  private readonly entryNodes = new Map<string, Node>();
  private readonly requestedIcons = new Set<string>();
  private readonly readyIcons = new Set<string>();
  private readonly iconResults = new Map<string, { readonly item: object; readonly generation: number; readonly uri: vscode.Uri }>();
  private iconTimer: ReturnType<typeof setTimeout> | undefined;
  public readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: vscode.Disposable[];
  private filter = "";
  private view: vscode.TreeView<Node> | undefined;

  public constructor(private readonly support: ViewSupport) {
    this.view = vscode.window.createTreeView(CraftEngineResourceExplorer.viewId, {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    this.disposables = [
      this.view,
      this.emitter,
      support.manager.onDidChange(() => this.refresh()),
      vscode.commands.registerCommand("craftengineYaml.resources.filter", () =>
        this.promptFilter(),
      ),
      vscode.commands.registerCommand("craftengineYaml.resources.clearFilter", () =>
        this.setFilter(""),
      ),
      vscode.commands.registerCommand("craftengineYaml.resources.refresh", () =>
        this.refresh(),
      ),
      vscode.commands.registerCommand(
        "craftengineYaml.resources.open",
        (argument?: { readonly uri: string; readonly offset: number }) =>
          argument ? this.support.reveal(argument.uri, argument.offset) : undefined,
      ),
      vscode.commands.registerCommand(
        "craftengineYaml.resources.copyId",
        (node?: Node) =>
          node?.type === "entry"
            ? vscode.env.clipboard.writeText(node.entry.id)
            : undefined,
      ),
    ];
    this.updateDescription();
  }

  public refresh(): void {
    this.updateDescription();
    this.emitter.fire(undefined);
  }

  public filteredEntries(): readonly ResourceEntry[] {
    const entries = resourceEntries(this.support.manager.index);
    const terms = this.filter.toLowerCase().split(/\s+/u).filter(Boolean);
    if (terms.length === 0) return entries;
    return entries.filter((entry) => {
      const haystack = `${entry.id} ${kindLabel(entry.kind)} ${entry.kind} ${path.basename(entry.uri)}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  private async promptFilter(): Promise<void> {
    const value = await vscode.window.showInputBox({
      title: "筛选 CraftEngine 资源",
      prompt: "按 ID、类型或文件名筛选, 多个关键词用空格隔开; 留空清除筛选",
      value: this.filter,
    });
    if (value !== undefined) this.setFilter(value.trim());
  }

  private setFilter(value: string): void {
    this.filter = value;
    void vscode.commands.executeCommand(
      "setContext",
      "craftengineYaml.resourcesFiltered",
      value.length > 0,
    );
    this.refresh();
  }

  private updateDescription(): void {
    if (!this.view) return;
    const total = resourceEntries(this.support.manager.index).length;
    this.view.description = this.filter
      ? `筛选 "${this.filter}": ${this.filteredEntries().length} / ${total}`
      : `${total} 项`;
  }

  public getChildren(node?: Node): Node[] {
    const entries = this.filteredEntries();
    if (!node) {
      const packs = new Map<string, { pack: PackSource; count: number }>();
      for (const entry of entries) {
        const key = packKey(entry.pack);
        const existing = packs.get(key);
        if (existing) existing.count += 1;
        else packs.set(key, { pack: entry.pack, count: 1 });
      }
      return [...packs]
        .sort(
          ([, left], [, right]) =>
            Number(right.pack.active) - Number(left.pack.active) ||
            packLabel(left.pack).localeCompare(packLabel(right.pack)),
        )
        .map(([key, value]) => ({ type: "pack", key, ...value }));
    }
    if (node.type === "pack") {
      const inPack = entries.filter((entry) => packKey(entry.pack) === node.key);
      return KIND_ORDER.flatMap((kind): Node[] => {
        const matching = inPack.filter((entry) => entry.kind === kind);
        return matching.length > 0
          ? [{ type: "kind", packKey: node.key, kind, entries: matching }]
          : [];
      });
    }
    if (node.type === "kind")
      return node.entries.map((entry) => {
        const key = entryKey(entry);
        const existing = this.entryNodes.get(key);
        if (existing?.type === "entry" && existing.entry === entry) return existing;
        const created: Node = { type: "entry", entry };
        this.entryNodes.set(key, created);
        return created;
      });
    return [];
  }

  public getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === "pack") {
      const item = new vscode.TreeItem(
        packLabel(node.pack),
        this.filter
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `pack:${node.key}`;
      item.description = `${node.pack.active ? "" : "未启用 · "}${node.count}`;
      item.tooltip = `${node.pack.resourcesRoot}\n命名空间 ${node.pack.namespace}${node.pack.active ? "" : "\n这个包没有启用"}`;
      item.iconPath = new vscode.ThemeIcon(
        node.pack.archive ? "file-zip" : node.pack.active ? "folder-library" : "circle-slash",
      );
      item.contextValue = "pack";
      return item;
    }
    if (node.type === "kind") {
      const item = new vscode.TreeItem(
        kindLabel(node.kind),
        this.filter && node.entries.length <= 60
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `kind:${node.packKey}:${node.kind}`;
      item.description = String(node.entries.length);
      item.iconPath = new vscode.ThemeIcon(KIND_ICONS[node.kind] ?? "symbol-misc");
      item.contextValue = "kind";
      return item;
    }
    const entry = node.entry;
    const item = new vscode.TreeItem(entry.id, vscode.TreeItemCollapsibleState.None);
    item.id = `entry:${entryKey(entry)}`;
    item.description = `${path.basename(vscode.Uri.parse(entry.uri).fsPath)}${entry.direct ? "" : " · 模板生成"}`;
    item.tooltip = `${kindLabel(entry.kind)} ${entry.id}\n${vscode.Uri.parse(entry.uri).fsPath}`;
    item.contextValue = `entry.${entry.kind}`;
    item.command = {
      command: "craftengineYaml.resources.open",
      title: "打开定义",
      arguments: [{ uri: entry.uri, offset: entry.idRange.start }],
    };
    item.iconPath = new vscode.ThemeIcon(KIND_ICONS[entry.kind] ?? "symbol-misc");
    if (entry.item) {
      // 不在这里等图标渲染: 展开上百个物品时 VS Code 会同时请求全部条目, 等渲染会让整个扩展卡住。
      // 先用类型图标, 渲染好后只刷新对应条目
      const index = this.support.manager.index;
      const known = this.iconResults.get(entryKey(entry));
      const cached =
        this.support.icons.cachedIconForItem(entry.item, index.resources, 32, index.blocks) ??
        known?.uri;
      if (cached) item.iconPath = cached;
      // 没有结果, 或结果来自旧的定义/旧代际时, 在后台 (重新) 渲染; 旧图标先继续显示
      if (!known || (known.item !== entry.item && known.generation !== index.generation))
        this.requestIcon(entry);
    }
    return item;
  }

  private requestIcon(entry: ResourceEntry): void {
    const item = entry.item;
    if (!item) return;
    const key = entryKey(entry);
    if (this.requestedIcons.has(key)) return;
    this.requestedIcons.add(key);
    const index = this.support.manager.index;
    void this.support.icons
      .iconForItem(
        item,
        index.resources,
        index.generation,
        32,
        index.blocks,
        "background",
      )
      .then(
        (uri) => {
          this.iconResults.set(key, { item, generation: index.generation, uri });
          if (this.iconResults.size > 20000) this.iconResults.clear();
          this.readyIcons.add(key);
          this.iconTimer ??= setTimeout(() => this.flushIcons(), 150);
        },
        () => undefined,
      )
      .finally(() => this.requestedIcons.delete(key));
  }

  private flushIcons(): void {
    this.iconTimer = undefined;
    const nodes = [...this.readyIcons]
      .map((key) => this.entryNodes.get(key))
      .filter((node): node is Node => node !== undefined);
    this.readyIcons.clear();
    if (nodes.length > 0) this.emitter.fire(nodes);
  }

  public dispose(): void {
    if (this.iconTimer) clearTimeout(this.iconTimer);
    for (const disposable of this.disposables) disposable.dispose();
  }
}

function entryKey(entry: ResourceEntry): string {
  return `${entry.kind}:${entry.id}:${entry.uri}:${entry.idRange.start}`;
}

export class CraftEngineDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  public constructor(private readonly support: ViewSupport) {}

  public provideDocumentSymbols(document: vscode.TextDocument): vscode.DocumentSymbol[] {
    const index = this.support.manager.index;
    const uri = document.uri.toString();
    const parsed = index.parsedFiles.get(uri);
    if (!parsed) return [];
    const length = document.getText().length;
    // 索引可能比编辑器里的文本旧, 越界的范围直接跳过
    const range = (value: TextRange): vscode.Range | undefined =>
      value.start < 0 || value.end > length || value.end < value.start
        ? undefined
        : new vscode.Range(document.positionAt(value.start), document.positionAt(value.end));
    const entries = resourceEntries(index).filter((entry) => entry.uri === uri);
    const result: vscode.DocumentSymbol[] = [];
    const used = new Set<ResourceEntry>();
    for (const section of parsed.sections) {
      if (section.generated) continue;
      const full = range({ start: section.keyRange.start, end: section.valueRange.end });
      const selection = range(section.keyRange);
      if (!full || !selection) continue;
      const symbol = new vscode.DocumentSymbol(
        section.key,
        section.type === section.key ? "" : section.type,
        vscode.SymbolKind.Module,
        full,
        selection,
      );
      for (const entry of entries) {
        if (
          used.has(entry) ||
          entry.idRange.start < section.keyRange.start ||
          entry.idRange.start > section.valueRange.end
        )
          continue;
        const entryFull = range({
          start: Math.min(entry.idRange.start, entry.entryRange.start),
          end: Math.max(entry.idRange.end, entry.entryRange.end),
        });
        const entrySelection = range(entry.idRange);
        if (!entryFull || !entrySelection || !full.contains(entryFull)) continue;
        used.add(entry);
        symbol.children.push(
          new vscode.DocumentSymbol(
            entry.id,
            kindLabel(entry.kind),
            SYMBOL_KINDS[entry.kind] ?? vscode.SymbolKind.Key,
            entryFull,
            entrySelection,
          ),
        );
      }
      symbol.children.sort((left, right) => left.range.start.compareTo(right.range.start));
      result.push(symbol);
    }
    return result;
  }
}

export class CraftEngineWorkspaceSymbolProvider implements vscode.WorkspaceSymbolProvider {
  public constructor(private readonly support: ViewSupport) {}

  public provideWorkspaceSymbols(query: string): vscode.SymbolInformation[] {
    const index = this.support.manager.index;
    const needle = query.trim().toLowerCase();
    const scored: { readonly entry: ResourceEntry; readonly score: number }[] = [];
    for (const entry of resourceEntries(index)) {
      const id = entry.id.toLowerCase();
      let score: number;
      if (needle.length === 0) score = 3;
      else if (id === needle) score = 0;
      else if (id.slice(id.indexOf(":") + 1).startsWith(needle)) score = 1;
      else if (id.includes(needle)) score = 2;
      else if (subsequence(needle, id)) score = 4;
      else continue;
      scored.push({ entry, score });
    }
    scored.sort(
      (left, right) =>
        left.score - right.score ||
        Number(right.entry.pack.active) - Number(left.entry.pack.active) ||
        left.entry.id.length - right.entry.id.length,
    );
    return scored.slice(0, 400).flatMap(({ entry }) => {
      const parsed = index.parsedFiles.get(entry.uri);
      const uri = vscode.Uri.parse(entry.uri);
      const range = parsed
        ? rangeInFile(parsed, entry.idRange)
        : new vscode.Range(0, 0, 0, 0);
      return [
        new vscode.SymbolInformation(
          entry.id,
          SYMBOL_KINDS[entry.kind] ?? vscode.SymbolKind.Key,
          `${kindLabel(entry.kind)} · ${packLabel(entry.pack)}`,
          new vscode.Location(uri, range),
        ),
      ];
    });
  }
}

function subsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (const character of haystack) {
    if (character === needle[cursor]) cursor += 1;
    if (cursor === needle.length) return true;
  }
  return false;
}
