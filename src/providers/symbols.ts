import { promises as fs } from "node:fs";

import * as vscode from "vscode";

import { Messages } from "../messages.js";
import {
  buildSymbolIndex,
  isIdentifierSymbolKind,
  symbolGroupFor,
  symbolKey,
  symbolSiteAt,
  symbolTextEdit,
  type SymbolGroup,
  type SymbolIndex,
  type SymbolKind,
  type SymbolSite,
} from "../references/symbols.js";
import {
  isValidIdentifier,
  makeIdentifier,
  splitIdentifier,
} from "../util/identifiers.js";
import type { TextRange } from "../diagnostics/model.js";
import { rangeAt, TextPositions } from "../util/vscode/range.js";
import type { LanguageEntry } from "../config/text/languageCatalog.js";
import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";
import type { WorkspaceTextCatalog } from "./text/workspaceCatalog.js";

export function symbolKindLabel(kind: SymbolKind): string {
  return Messages.src.providers.refactor.kinds[kind];
}

export interface ResolvedSymbol {
  readonly index: SymbolIndex;
  readonly site: SymbolSite;
  readonly group: SymbolGroup;
}

interface SiteDocument {
  readonly uri: vscode.Uri;
  rangeAt(range: TextRange): vscode.Range;
  slice(range: TextRange): string;
}

function openSiteDocument(document: vscode.TextDocument): SiteDocument {
  return {
    uri: document.uri,
    rangeAt: (range) => rangeAt(document, range),
    slice: (range) => document.getText(rangeAt(document, range)),
  };
}

function textSiteDocument(uri: vscode.Uri, text: string): SiteDocument {
  const positions = new TextPositions(text);
  return {
    uri,
    rangeAt: (range) => positions.rangeAt(range),
    slice: (range) => positions.slice(range),
  };
}

// 引用、重命名、引用计数与未使用诊断共用的一份按代际缓存的符号索引
export class CraftEngineSymbolService
  implements vscode.ReferenceProvider, vscode.RenameProvider
{
  private cachedGeneration = -1;
  private cached: Promise<SymbolIndex> | undefined;
  private cachedEntries: Promise<readonly LanguageEntry[]> | undefined;
  // 当前代际已经建好的索引; 还在构建或构建失败时为 undefined
  private settled: { generation: number; index: SymbolIndex } | undefined;
  // 最近一次成功的索引, 当前代际构建失败时兜底
  private lastGood: SymbolIndex | undefined;
  private failedGeneration = -1;

  public constructor(
    private readonly workspaceIndex: CraftEngineWorkspaceIndex,
    private readonly textCatalogs: WorkspaceTextCatalog,
  ) {}

  public index(): Promise<SymbolIndex> {
    const snapshot = this.workspaceIndex.index;
    if (
      this.cached &&
      snapshot.generation > 0 &&
      snapshot.generation === this.cachedGeneration
    )
      return this.cached;
    // 同一代际已经失败过就不再反复重试 (CodeLens 刷新会不停触发), 等下一次重建
    if (this.failedGeneration === snapshot.generation && this.lastGood)
      return Promise.resolve(this.lastGood);
    const entries = this.textCatalogs
      .workspaceLanguageEntries()
      .catch((): readonly LanguageEntry[] => []);
    const generation = snapshot.generation;
    // 构建失败不能把失败结果缓存下来 (否则引用、重命名、计数会一直失效到下次编辑);
    // 有上一次建好的索引就先用它, 下次调用再重试
    const promise = entries
      .then((languageEntries) =>
        buildSymbolIndex({ index: snapshot, languageEntries }),
      )
      .then(
        (index) => {
          if (this.cachedGeneration === generation) {
            this.settled = { generation, index };
            this.lastGood = index;
          }
          return index;
        },
        (error: unknown) => {
          console.error("[CraftEngine] 引用索引构建失败", error);
          if (this.cachedGeneration === generation) {
            this.cached = undefined;
            this.cachedGeneration = -1;
            this.failedGeneration = generation;
          }
          if (this.lastGood) return this.lastGood;
          throw error;
        },
      );
    this.cachedGeneration = generation;
    this.cachedEntries = entries;
    this.cached = promise;
    return promise;
  }

  // 不等待: 当前代际的索引已经建好就返回, 否则返回 undefined (需要时调用 index() 触发构建)
  public readyIndex(): SymbolIndex | undefined {
    const settled = this.settled;
    return settled && settled.generation === this.workspaceIndex.index.generation
      ? settled.index
      : undefined;
  }

  // 给单个文档用: 当前代际还没建好时, 只要这个文件的内容与上一次成功的索引一致就继续用旧索引,
  // 避免每次重建 (打开文件、打开预览等) 期间引用计数整体消失
  public readyIndexFor(document: vscode.TextDocument): SymbolIndex | undefined {
    const ready = this.readyIndex();
    if (ready) return ready;
    const stale = this.lastGood;
    return stale?.texts?.get(document.uri.toString())?.text === document.getText()
      ? stale
      : undefined;
  }

  // 与符号索引同一代的翻译条目 (含 locale 与所在段, 供快速修复定位插入点)
  public async languageEntries(): Promise<readonly LanguageEntry[]> {
    await this.index();
    return (await this.cachedEntries) ?? [];
  }

  public async symbolAt(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<ResolvedSymbol | undefined> {
    const index = await this.index();
    const site = symbolSiteAt(
      index,
      document.uri.toString(),
      document.offsetAt(position),
    );
    if (!site) return undefined;
    const group = symbolGroupFor(index, site);
    return group ? { index, site, group } : undefined;
  }

  // 引用所在文件: 已打开的用编辑器文档, 其余用索引里的文本或直接读盘, 不调用 openTextDocument
  private async documentFor(
    uri: string,
    cache: Map<string, SiteDocument | undefined>,
  ): Promise<SiteDocument | undefined> {
    if (cache.has(uri)) return cache.get(uri);
    let result: SiteDocument | undefined;
    const open = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === uri,
    );
    if (open) result = openSiteDocument(open);
    else {
      const parsed = vscode.Uri.parse(uri);
      const indexed = this.workspaceIndex.index.parsedFiles.get(uri)?.text;
      if (indexed !== undefined) result = textSiteDocument(parsed, indexed);
      else if (parsed.scheme === "file") {
        try {
          let text = await fs.readFile(parsed.fsPath, "utf8");
          if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
          result = textSiteDocument(parsed, text);
        } catch {
          result = undefined;
        }
      }
    }
    cache.set(uri, result);
    return result;
  }

  public async locations(
    sites: readonly SymbolSite[],
  ): Promise<vscode.Location[]> {
    const documents = new Map<string, SiteDocument | undefined>();
    const seen = new Set<string>();
    const locations: vscode.Location[] = [];
    for (const site of sites) {
      const key = `${site.uri}\u0000${site.range.start}\u0000${site.range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const document = await this.documentFor(site.uri, documents);
      if (!document) continue;
      locations.push(new vscode.Location(document.uri, document.rangeAt(site.range)));
    }
    return locations;
  }

  public async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
  ): Promise<vscode.Location[] | undefined> {
    const symbol = await this.symbolAt(document, position);
    if (!symbol) return undefined;
    return this.locations([
      ...(context.includeDeclaration ? symbol.group.definitions : []),
      ...symbol.group.references,
    ]);
  }

  public async showReferences(argument?: {
    readonly uri: string;
    readonly offset: number;
  }): Promise<void> {
    if (!argument) return;
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(argument.uri),
    );
    const position = document.positionAt(argument.offset);
    const symbol = await this.symbolAt(document, position);
    if (!symbol) return;
    await vscode.commands.executeCommand(
      "editor.action.showReferences",
      document.uri,
      position,
      await this.locations(symbol.group.references),
    );
  }

  public async prepareRename(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<{ range: vscode.Range; placeholder: string }> {
    const symbol = await this.symbolAt(document, position);
    if (!symbol) throw new Error(Messages.src.providers.refactor.noSymbol);
    this.renamableDefinitions(symbol.group);
    const base = symbol.site.range.start;
    const text = document.getText(rangeAt(document, symbol.site.range));
    // 用原 ID 自身做一次定位, 得到光标所在位置里真正属于 ID 的那一段
    const located = symbolTextEdit(symbol.site, text, symbol.site.id);
    if (!located)
      throw new Error(
        Messages.src.providers.refactor.generatedDefinition(
          symbolKindLabel(symbol.site.kind),
          symbol.site.id,
        ),
      );
    const range = rangeAt(document, {
      start: base + located.start,
      end: base + located.end,
    });
    return { range, placeholder: document.getText(range) };
  }

  public async provideRenameEdits(
    document: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
  ): Promise<vscode.WorkspaceEdit> {
    const symbol = await this.symbolAt(document, position);
    if (!symbol) throw new Error(Messages.src.providers.refactor.noSymbol);
    const { group, index } = symbol;
    const label = symbolKindLabel(group.kind);
    const definitions = this.renamableDefinitions(group);
    const newId = this.newIdentifier(group, newName.trim());
    if (symbolKey(group.kind, group.root, newId) ===
        symbolKey(group.kind, group.root, group.id))
      throw new Error(Messages.src.providers.refactor.unchanged);
    if (
      (index.groups.get(symbolKey(group.kind, group.root, newId))?.definitions
        .length ?? 0) > 0
    )
      throw new Error(Messages.src.providers.refactor.conflict(label, newId));

    const edit = new vscode.WorkspaceEdit();
    const documents = new Map<string, SiteDocument | undefined>();
    const edited = new Set<string>();
    let skipped = 0;
    const apply = async (site: SymbolSite): Promise<boolean> => {
      const key = `${site.uri}\u0000${site.range.start}\u0000${site.range.end}`;
      if (edited.has(key)) return true;
      if (site.readonly) return false;
      const target = await this.documentFor(site.uri, documents);
      if (!target) return false;
      const text = target.slice(site.range);
      const replacement = symbolTextEdit(site, text, newId);
      if (!replacement) return false;
      edited.add(key);
      edit.replace(
        target.uri,
        target.rangeAt({
          start: site.range.start + replacement.start,
          end: site.range.start + replacement.end,
        }),
        replacement.text,
      );
      return true;
    };
    for (const definition of definitions)
      if (!(await apply(definition)))
        throw new Error(
          Messages.src.providers.refactor.generatedDefinition(label, group.id),
        );
    for (const reference of group.references)
      if (!(await apply(reference))) skipped += 1;
    if (skipped > 0)
      void vscode.window.showWarningMessage(
        Messages.src.providers.refactor.skipped(skipped),
      );
    return edit;
  }

  // 只有工作区里直接声明、且不在只读资源包里的定义才允许改写
  private renamableDefinitions(group: SymbolGroup): readonly SymbolSite[] {
    const label = symbolKindLabel(group.kind);
    const definitions = group.definitions.filter(
      (site) => site.role === "definition",
    );
    if (definitions.length === 0)
      throw new Error(
        Messages.src.providers.refactor.noDefinition(label, group.id),
      );
    if (definitions.some((site) => site.readonly))
      throw new Error(
        Messages.src.providers.refactor.readonlyDefinition(label, group.id),
      );
    if (
      definitions.some(
        (site) => site.sourceKind !== undefined && site.sourceKind !== "direct",
      )
    )
      throw new Error(
        Messages.src.providers.refactor.generatedDefinition(label, group.id),
      );
    return definitions;
  }

  private newIdentifier(group: SymbolGroup, newName: string): string {
    if (!isIdentifierSymbolKind(group.kind)) {
      if (!/^[^\s<>:"']+$/u.test(newName))
        throw new Error(
          Messages.src.providers.refactor.invalidLanguageKey(newName),
        );
      return newName;
    }
    const [oldNamespace] = splitIdentifier(group.id, "minecraft");
    const candidate = makeIdentifier(newName, oldNamespace);
    const [namespace, value] = splitIdentifier(candidate, oldNamespace);
    if (
      namespace === "" ||
      value === "" ||
      candidate.split(":").length !== 2 ||
      !isValidIdentifier(candidate)
    )
      throw new Error(Messages.src.providers.refactor.invalidIdentifier(newName));
    return candidate;
  }
}
