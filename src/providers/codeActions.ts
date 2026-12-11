import path from "node:path";
import { fileURLToPath } from "node:url";

import { PNG } from "pngjs";
import * as vscode from "vscode";

import { LEGACY_KEYS } from "../config/registry/legacyKeys.js";
import type {
  LanguageDomain,
  LanguageEntry,
} from "../config/text/languageCatalog.js";
import { Messages } from "../messages.js";
import {
  isIdentifierSymbolKind,
  type SymbolIndex,
  type SymbolKind,
} from "../references/symbols.js";
import {
  isValidIdentifier,
  makeIdentifier,
  splitIdentifier,
} from "../util/identifiers.js";
import { canonicalPath, isPathInside } from "../util/paths.js";
import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";
import type { CraftEngineSymbolService } from "./symbols.js";

// 「找不到某个 ID」类诊断的 code → 该位置期望的符号种类
const UNKNOWN_REFERENCE_KINDS: Readonly<Record<string, SymbolKind>> = {
  "unknown-item-reference": "item",
  "unknown-block-reference": "block",
  "unknown-recipe-reference": "recipe",
  "unknown-category-reference": "category",
  "unknown-painting-reference": "painting",
  "unknown-image-reference": "image",
  "unknown-configured-feature-reference": "configured-feature",
  "unknown-placed-feature-reference": "placed-feature",
  "unknown-template": "template",
  "missing-loot-reference": "loot",
  "missing-sound-event": "sound-event",
  "unknown-loot-item-id": "item",
  "unknown-furniture-settings-item": "item",
  "unknown-furniture-element-item": "item",
  "unknown-furniture-element-block": "block",
  "unknown-furniture-item-reference": "furniture",
  "unknown-block-item-reference": "block",
  "unknown-minimessage-image": "image",
  "unknown-minimessage-attribute": "attribute",
  "unknown-minimessage-language": "language",
  "unknown-minimessage-server-language": "server-language",
};

const MAX_SUGGESTIONS = 3;

function diagnosticCode(diagnostic: vscode.Diagnostic): string | undefined {
  const code = diagnostic.code;
  if (typeof code === "string") return code;
  if (typeof code === "object" && typeof code.value === "string")
    return code.value;
  return undefined;
}

// 带上限的编辑距离: 超过 limit 时提前返回 limit + 1
function editDistance(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let best = row;
    for (let column = 1; column <= right.length; column += 1) {
      const value = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! +
          (left[row - 1] === right[column - 1] ? 0 : 1),
      );
      current.push(value);
      if (value < best) best = value;
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[right.length]!;
}

interface ScalarText {
  readonly text: string;
  readonly range: vscode.Range;
}

// 诊断范围里的标量原文: 去掉成对引号, 保留对应的文档范围
function scalarAt(
  document: vscode.TextDocument,
  range: vscode.Range,
): ScalarText | undefined {
  if (!range.isSingleLine) return undefined;
  let text = document.getText(range);
  let start = range.start.character;
  let end = range.end.character;
  const trimmedStart = text.length - text.trimStart().length;
  start += trimmedStart;
  end -= text.length - text.trimEnd().length;
  text = text.trim();
  const quote = text[0];
  if (
    text.length >= 2 &&
    (quote === '"' || quote === "'") &&
    text.at(-1) === quote
  ) {
    text = text.slice(1, -1);
    start += 1;
    end -= 1;
  }
  if (text === "" || end <= start) return undefined;
  return {
    text,
    range: new vscode.Range(range.start.line, start, range.end.line, end),
  };
}

function suggestions(
  index: SymbolIndex,
  kind: SymbolKind,
  root: string,
  typed: string,
): readonly string[] {
  const identifier = isIdentifierSymbolKind(kind);
  const caseSensitive = !identifier || kind === "template";
  const wanted = caseSensitive ? typed : typed.toLowerCase();
  const wantedFull = identifier ? makeIdentifier(wanted, "minecraft") : wanted;
  const [wantedNamespace, wantedPath] = identifier
    ? splitIdentifier(wantedFull, "minecraft")
    : ["", wanted];
  const limit = Math.max(2, Math.floor(wantedPath.length / 3));
  const scored: { readonly id: string; readonly score: number }[] = [];
  for (const group of index.groups.values()) {
    if (group.kind !== kind || group.root !== root) continue;
    if (!group.definitions.some((site) => site.active)) continue;
    if (group.id === wantedFull) continue;
    let score = editDistance(wantedFull, group.id, limit);
    if (identifier) {
      const [namespace, value] = splitIdentifier(group.id, "minecraft");
      // 只写错命名空间是最常见的情况, 路径完全一致时优先给出
      score = Math.min(
        score,
        editDistance(wantedPath, value, limit) +
          (namespace === wantedNamespace ? 0 : 1),
      );
    }
    if (score <= limit) scored.push({ id: group.id, score });
  }
  return scored
    .sort(
      (left, right) =>
        left.score - right.score || left.id.localeCompare(right.id),
    )
    .slice(0, MAX_SUGGESTIONS)
    .map((entry) => entry.id);
}

function yamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/u.test(key) ? key : JSON.stringify(key);
}

interface PlaceholderTextureArgument {
  readonly path: string;
}

export class CraftEngineCodeActionProvider
  implements vscode.CodeActionProvider
{
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
  ];

  public constructor(
    private readonly workspaceIndex: CraftEngineWorkspaceIndex,
    private readonly symbols: CraftEngineSymbolService,
  ) {}

  public async provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): Promise<vscode.CodeAction[]> {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== Messages.common.diagnosticSource) continue;
      const code = diagnosticCode(diagnostic);
      if (!code) continue;
      const kind = UNKNOWN_REFERENCE_KINDS[code];
      if (kind) {
        actions.push(...(await this.didYouMean(document, diagnostic, kind)));
        if (kind === "language" || kind === "server-language") {
          const action = await this.createTranslation(
            document,
            diagnostic,
            kind === "language" ? "client" : "server",
          );
          if (action) actions.push(action);
        }
      }
      if (code === "missing-texture") {
        const action = this.createTexture(document, diagnostic);
        if (action) actions.push(action);
      }
      if (code.startsWith("unknown-")) {
        const action = this.renameLegacyKey(document, diagnostic);
        if (action) actions.push(action);
      }
    }
    return actions;
  }

  private root(document: vscode.TextDocument): string | undefined {
    const root = this.workspaceIndex.rootForDocument(document);
    return root === undefined ? undefined : canonicalPath(root);
  }

  private async didYouMean(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
    kind: SymbolKind,
  ): Promise<vscode.CodeAction[]> {
    const root = this.root(document);
    const scalar = scalarAt(document, diagnostic.range);
    if (root === undefined || !scalar) return [];
    // 分类成员用 #分类 引用另一个分类
    const prefixed = kind === "category" && scalar.text.startsWith("#");
    let typed = prefixed ? scalar.text.slice(1) : scalar.text;
    // <image:ns:id:行:列> 的范围带着行列参数, 只改前面的 ID
    if (kind === "image")
      typed =
        /^[A-Za-z0-9_.\-/]+:[A-Za-z0-9_.\-/]+(?=:)/u.exec(typed)?.[0] ?? typed;
    if (
      isIdentifierSymbolKind(kind)
        ? !/^[A-Za-z0-9_.\-/]+(?::[A-Za-z0-9_.\-/]+)?$/u.test(typed)
        : /[\s<>]/u.test(typed)
    )
      return [];
    const start = scalar.range.start.translate(0, prefixed ? 1 : 0);
    const range = new vscode.Range(start, start.translate(0, typed.length));
    const index = await this.symbols.index();
    return suggestions(index, kind, root, typed).map((id, position) => {
      const action = new vscode.CodeAction(
        Messages.src.providers.refactor.didYouMean(id),
        vscode.CodeActionKind.QuickFix,
      );
      action.diagnostics = [diagnostic];
      action.isPreferred = position === 0;
      action.edit = new vscode.WorkspaceEdit();
      action.edit.replace(document.uri, range, id);
      return action;
    });
  }

  // 在每种语言条目最多的那个 YAML 文件里, 于首个条目之前插入同缩进的新键
  private async createTranslation(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
    domain: LanguageDomain,
  ): Promise<vscode.CodeAction | undefined> {
    const root = this.root(document);
    const scalar = scalarAt(document, diagnostic.range);
    if (root === undefined || !scalar || /[\s<>:"']/u.test(scalar.text))
      return undefined;
    const key = scalar.text;
    const candidates: LanguageEntry[] = [];
    for (const entry of await this.symbols.languageEntries()) {
      const pack = entry.source.pack;
      if (
        entry.domain !== domain ||
        entry.source.kind !== "yaml" ||
        entry.source.keyRange === undefined ||
        !pack ||
        !pack.active ||
        pack.archive !== undefined ||
        canonicalPath(pack.resourcesRoot) !== root
      )
        continue;
      candidates.push(entry);
    }
    // 资源包自己的语言文件优先; 只有它们都没有时才写进 CraftEngine 的 translations 目录
    const inPack = candidates.filter((entry) => {
      try {
        return isPathInside(
          fileURLToPath(entry.source.uri),
          entry.source.pack!.resourcesRoot,
        );
      } catch {
        return false;
      }
    });
    const groups = new Map<string, LanguageEntry[]>();
    for (const entry of inPack.length > 0 ? inPack : candidates) {
      const groupKey = `${entry.locale}\u0000${entry.source.uri}`;
      const bucket = groups.get(groupKey);
      if (bucket) bucket.push(entry);
      else groups.set(groupKey, [entry]);
    }
    const byLocale = new Map<string, LanguageEntry[]>();
    for (const [groupKey, entries] of groups) {
      const locale = groupKey.split("\u0000", 1)[0]!;
      if ((byLocale.get(locale)?.length ?? 0) < entries.length)
        byLocale.set(locale, entries);
    }

    const edit = new vscode.WorkspaceEdit();
    let count = 0;
    for (const entries of byLocale.values()) {
      const anchor = entries.reduce((first, entry) =>
        entry.source.keyRange!.start < first.source.keyRange!.start
          ? entry
          : first,
      );
      let target: vscode.TextDocument;
      try {
        target = await vscode.workspace.openTextDocument(
          vscode.Uri.parse(anchor.source.uri),
        );
      } catch {
        continue;
      }
      const keyRange = anchor.source.keyRange!;
      const start = target.positionAt(keyRange.start);
      const line = target.lineAt(start.line).text;
      const indent = line.slice(0, start.character);
      const written = target.getText(
        new vscode.Range(start, target.positionAt(keyRange.end)),
      );
      // 只处理「每行一个完整键」的平铺写法; 嵌套映射或流式写法不自动改
      if (
        indent.trim() !== "" ||
        (written !== anchor.key &&
          written !== JSON.stringify(anchor.key) &&
          written !== `'${anchor.key}'`)
      )
        continue;
      edit.insert(
        target.uri,
        new vscode.Position(start.line, 0),
        `${indent}${yamlKey(key)}: ${JSON.stringify(key)}${
          target.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n"
        }`,
      );
      count += 1;
    }
    if (count === 0) return undefined;
    const action = new vscode.CodeAction(
      Messages.src.providers.refactor.createTranslation(key, count),
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = [diagnostic];
    action.edit = edit;
    return action;
  }

  // 只有同级改名的旧键可以直接改; 需要搬到别的层级的旧键不自动处理
  private renameLegacyKey(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
  ): vscode.CodeAction | undefined {
    const scalar = scalarAt(document, diagnostic.range);
    if (!scalar) return undefined;
    const normalized = scalar.text.replaceAll("-", "_");
    const rule = LEGACY_KEYS.find(
      (candidate) =>
        candidate.replacement !== undefined &&
        /^[a-z0-9_-]+$/u.test(candidate.replacement) &&
        !candidate.path.includes(".") &&
        candidate.path.replaceAll("-", "_") === normalized,
    );
    if (!rule?.replacement) return undefined;
    // 确认诊断落在键上而不是同名的值上
    if (
      !/^["']?\s*:/u.test(
        document
          .lineAt(scalar.range.end.line)
          .text.slice(scalar.range.end.character),
      )
    )
      return undefined;
    const replacement = scalar.text.includes("-")
      ? rule.replacement.replaceAll("_", "-")
      : rule.replacement;
    const action = new vscode.CodeAction(
      Messages.src.providers.refactor.renameLegacyKey(scalar.text, replacement),
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = [diagnostic];
    action.isPreferred = true;
    action.edit = new vscode.WorkspaceEdit();
    action.edit.replace(document.uri, scalar.range, replacement);
    return action;
  }

  private createTexture(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic,
  ): vscode.CodeAction | undefined {
    const image = this.workspaceIndex.imageAt(document, diagnostic.range.start);
    if (!image || image.source.pack.archive !== undefined) return undefined;
    const rawFile =
      typeof image.raw.file === "string"
        ? image.raw.file.trim().replaceAll("\\", "/")
        : "";
    if (!rawFile || rawFile.includes("${")) return undefined;
    // 与 CE 一致: 直接拼 assets/<ns>/textures/<value>, 缺扩展名时补 .png
    const [namespace, unnormalized] = splitIdentifier(rawFile, "minecraft");
    const filePath = unnormalized.endsWith(".png")
      ? unnormalized
      : `${unnormalized}.png`;
    if (
      namespace === "" ||
      !isValidIdentifier(`${namespace}:${filePath}`) ||
      filePath.split("/").some((segment) => segment === "" || segment === "..")
    )
      return undefined;
    const target = path.join(
      image.source.pack.resourcePackRoot,
      "assets",
      namespace,
      "textures",
      ...filePath.split("/"),
    );
    const action = new vscode.CodeAction(
      Messages.src.providers.refactor.createTexture(`${namespace}:${filePath}`),
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = [diagnostic];
    action.command = {
      command: "craftengineYaml.createPlaceholderTexture",
      title: action.title,
      arguments: [{ path: target } satisfies PlaceholderTextureArgument],
    };
    return action;
  }
}

// 16x16 紫黑棋盘格, 与原版缺失贴图同款, 一眼能看出是占位
function placeholderTexture(): Buffer {
  const size = 16;
  const png = new PNG({ width: size, height: size });
  for (let y = 0; y < size; y += 1)
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4;
      const magenta = x < size / 2 !== y < size / 2;
      png.data[offset] = magenta ? 248 : 0;
      png.data[offset + 1] = 0;
      png.data[offset + 2] = magenta ? 248 : 0;
      png.data[offset + 3] = 255;
    }
  return PNG.sync.write(png);
}

export async function createPlaceholderTexture(
  workspaceIndex: CraftEngineWorkspaceIndex,
  argument: PlaceholderTextureArgument | undefined,
): Promise<void> {
  if (!argument || typeof argument.path !== "string") return;
  // 只允许写进已发现的资源包目录, 命令参数不可信
  const target = path.resolve(argument.path);
  const allowed = workspaceIndex.packs.some((pack) => {
    if (pack.archive !== undefined) return false;
    const relative = path.relative(
      path.join(pack.resourcePackRoot, "assets"),
      target,
    );
    return (
      relative !== "" &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative)
    );
  });
  if (!allowed || !target.toLowerCase().endsWith(".png")) return;
  const uri = vscode.Uri.file(target);
  try {
    await vscode.workspace.fs.stat(uri);
    void vscode.window.showInformationMessage(
      Messages.src.providers.refactor.textureExists(target),
    );
    return;
  } catch {
    // 文件不存在, 继续创建
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target)));
  await vscode.workspace.fs.writeFile(uri, placeholderTexture());
  void vscode.window.showInformationMessage(
    Messages.src.providers.refactor.textureCreated(target),
  );
}
