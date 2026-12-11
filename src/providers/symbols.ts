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
import { rangeAt } from "../util/vscode/range.js";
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

async function documentFor(
  uri: string,
  cache: Map<string, vscode.TextDocument | undefined>,
): Promise<vscode.TextDocument | undefined> {
  if (cache.has(uri)) return cache.get(uri);
  let document = vscode.workspace.textDocuments.find(
    (candidate) => candidate.uri.toString() === uri,
  );
  if (!document) {
    try {
      document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    } catch {
      document = undefined;
    }
  }
  cache.set(uri, document);
  return document;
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
    const entries = this.textCatalogs
      .workspaceLanguageEntries()
      .catch((): readonly LanguageEntry[] => []);
    const promise = entries.then((languageEntries) =>
      buildSymbolIndex({ index: snapshot, languageEntries }),
    );
    this.cachedGeneration = snapshot.generation;
    this.cachedEntries = entries;
    this.cached = promise;
    const generation = snapshot.generation;
    promise.then(
      (index) => {
        if (this.cachedGeneration === generation) this.settled = { generation, index };
      },
      () => undefined,
    );
    return promise;
  }

  // 不等待: 当前代际的索引已经建好就返回, 否则返回 undefined (需要时调用 index() 触发构建)
  public readyIndex(): SymbolIndex | undefined {
    const settled = this.settled;
    return settled && settled.generation === this.workspaceIndex.index.generation
      ? settled.index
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

  public async locations(
    sites: readonly SymbolSite[],
  ): Promise<vscode.Location[]> {
    const documents = new Map<string, vscode.TextDocument | undefined>();
    const seen = new Set<string>();
    const locations: vscode.Location[] = [];
    for (const site of sites) {
      const key = `${site.uri}\u0000${site.range.start}\u0000${site.range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const document = await documentFor(site.uri, documents);
      if (!document) continue;
      locations.push(
        new vscode.Location(document.uri, rangeAt(document, site.range)),
      );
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
    const documents = new Map<string, vscode.TextDocument | undefined>();
    const edited = new Set<string>();
    let skipped = 0;
    const apply = async (site: SymbolSite): Promise<boolean> => {
      const key = `${site.uri}\u0000${site.range.start}\u0000${site.range.end}`;
      if (edited.has(key)) return true;
      if (site.readonly) return false;
      const target = await documentFor(site.uri, documents);
      if (!target) return false;
      const text = target.getText(rangeAt(target, site.range));
      const replacement = symbolTextEdit(site, text, newId);
      if (!replacement) return false;
      edited.add(key);
      edit.replace(
        target.uri,
        rangeAt(target, {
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
