import * as vscode from "vscode";

import { Messages } from "../messages.js";
import {
  symbolGroupFor,
  type SymbolIndex,
  type SymbolKind,
  type SymbolSite,
} from "../references/symbols.js";
import { splitIdentifier } from "../util/identifiers.js";
import { rangeAt } from "../util/vscode/range.js";
import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";
import { symbolKindLabel, type CraftEngineSymbolService } from "./symbols.js";

// 设置里的名称 → 符号种类
const UNUSED_KINDS: Readonly<Record<string, SymbolKind>> = {
  template: "template",
  image: "image",
  sound: "sound-event",
  translation: "server-language",
  lang: "language",
};

// 翻译键默认不检查: CraftEngine 自带的 translations 里绝大多数键由插件代码直接读取
const DEFAULT_UNUSED_KINDS = ["template", "image", "sound"];

function unusedSite(index: SymbolIndex, site: SymbolSite): boolean {
  if (
    site.role !== "definition" ||
    !site.active ||
    site.readonly ||
    (site.sourceKind !== undefined && site.sourceKind !== "direct")
  )
    return false;
  // 覆盖原版的音效与翻译键由客户端自己使用, 不算未引用
  if (
    site.kind === "sound-event" &&
    splitIdentifier(site.id, "minecraft")[0] === "minecraft"
  )
    return false;
  if (site.kind === "language" && index.vanillaLanguageKeys.has(site.id))
    return false;
  // internal 命名空间的图片 (偏移字符等) 由 CraftEngine 自己按 ID 取用
  if (
    site.kind === "image" &&
    splitIdentifier(site.id, "minecraft")[0] === "internal"
  )
    return false;
  return (symbolGroupFor(index, site)?.references.length ?? 0) === 0;
}

// 把工作区里没有任何引用的模板、图片、音效与翻译键标灰 (Hint + Unnecessary)
export class CraftEngineUnusedDiagnostics implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection(
    "craftengine-yaml-unused",
  );
  private readonly disposables: vscode.Disposable[];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private revision = 0;

  public constructor(
    workspaceIndex: CraftEngineWorkspaceIndex,
    private readonly symbols: CraftEngineSymbolService,
  ) {
    this.disposables = [
      this.collection,
      workspaceIndex.onDidChange(() => this.schedule()),
      vscode.workspace.onDidOpenTextDocument(() => this.schedule()),
      vscode.workspace.onDidCloseTextDocument((document) =>
        this.collection.delete(document.uri),
      ),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("craftengineYaml.diagnostics"))
          this.schedule();
      }),
    ];
  }

  // 索引在输入过程中会频繁重建, 这里合并成一次刷新
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, 400);
  }

  private async refresh(): Promise<void> {
    const revision = (this.revision += 1);
    const documents = vscode.workspace.textDocuments.filter(
      (document) =>
        document.uri.scheme === "file" &&
        (document.languageId === "yaml" ||
          document.languageId === "json" ||
          document.languageId === "jsonc"),
    );
    if (documents.length === 0) {
      this.collection.clear();
      return;
    }
    let index: SymbolIndex;
    try {
      index = await this.symbols.index();
    } catch {
      return;
    }
    if (revision !== this.revision) return;
    for (const document of documents) {
      const kinds = new Set(
        vscode.workspace
          .getConfiguration("craftengineYaml", document.uri)
          .get<readonly string[]>(
            "diagnostics.unusedDefinitions",
            DEFAULT_UNUSED_KINDS,
          )
          .flatMap((name) => {
            const kind = UNUSED_KINDS[name];
            return kind ? [kind] : [];
          }),
      );
      const diagnostics: vscode.Diagnostic[] = [];
      const seen = new Set<string>();
      for (const site of index.byUri.get(document.uri.toString()) ?? []) {
        if (!kinds.has(site.kind) || !unusedSite(index, site)) continue;
        const key = `${site.kind}:${site.range.start}:${site.range.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const diagnostic = new vscode.Diagnostic(
          rangeAt(document, site.range),
          Messages.src.providers.refactor.unused(
            symbolKindLabel(site.kind),
            site.id,
          ),
          vscode.DiagnosticSeverity.Hint,
        );
        diagnostic.source = Messages.common.diagnosticSource;
        diagnostic.code = `unused-${site.kind}`;
        diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
        diagnostics.push(diagnostic);
      }
      this.collection.set(document.uri, diagnostics);
    }
  }

  public dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const disposable of this.disposables) disposable.dispose();
  }
}
