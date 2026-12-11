import * as path from "node:path";

import * as vscode from "vscode";
import { stringify } from "yaml";

import type { ConfigurationSource, ConfigurationTemplateDefinition } from "../config/model.js";
import { findCraftEngineTemplatePlaceholders } from "../config/template/stringParser.js";
import { isRecord, isUnknownArray } from "../util/records.js";
import type { WorkspaceIndex } from "../workspace/model.js";
import type { ViewSupport } from "./support.js";

export const EXPANSION_SCHEME = "craftengine-expanded";

interface ExpandedEntry {
  readonly id: string;
  readonly section: string;
  readonly source: ConfigurationSource;
  readonly raw: Readonly<Record<string, unknown>>;
}

// 当前文件里所有带展开结果的定义 (物品、方块、家具、战利品表、配方……)
export function expandedEntries(index: WorkspaceIndex, uri: string): ExpandedEntry[] {
  const document = index.documents.get(uri);
  if (!document) return [];
  const result: ExpandedEntry[] = [];
  const seen = new Set<string>();
  const groups: readonly (readonly unknown[])[] = [
    document.items,
    document.blocks,
    document.furniture,
    document.images,
    document.lootTables,
    document.genericResources,
    document.equipments,
    document.jukeboxSongs,
  ];
  for (const group of groups)
    for (const definition of group) {
      if (!isRecord(definition) || typeof definition.id !== "string") continue;
      const source = definition.source as ConfigurationSource | undefined;
      if (!source || !isRecord(definition.raw)) continue;
      const key = `${source.sectionKey}\u0000${definition.id}\u0000${source.idRange.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ id: definition.id, section: source.sectionKey, source, raw: definition.raw });
    }
  return result.sort((left, right) => left.source.idRange.start - right.source.idRange.start);
}

export function renderExpansion(
  index: WorkspaceIndex,
  uri: string,
  offset: number | undefined,
): string {
  const all = expandedEntries(index, uri);
  const focused =
    offset === undefined
      ? []
      : all.filter(
          (entry) =>
            offset >= Math.min(entry.source.idRange.start, entry.source.entryRange.start) &&
            offset <= entry.source.entryRange.end,
        );
  const entries = focused.length > 0 ? focused : all;
  const file = path.basename(vscode.Uri.parse(uri).fsPath);
  const lines = [
    "# CraftEngine 模板展开预览 (只读)",
    `# 来源: ${file}${focused.length > 0 ? ` · ${[...new Set(focused.map((entry) => entry.id))].join(", ")}` : " · 整个文件"}`,
    "# 这里是模板、参数与版本条件全部代入之后, CraftEngine 实际读到的配置",
    "",
  ];
  if (entries.length === 0) {
    lines.push(
      "# 这个文件里没有可以展开的条目。",
      "# 请确认文件已经被索引 (位于 resources/<包>/configuration 下), 并且没有语法错误。",
    );
    return lines.join("\n");
  }
  const sections = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const section = sections.get(entry.section) ?? {};
    // 模板或工厂在同一位置生成多个条目时 ID 可能重复, 加序号区分
    let key = entry.id;
    for (let suffix = 2; Object.hasOwn(section, key); suffix += 1) key = `${entry.id} (${suffix})`;
    section[key] = entry.raw;
    sections.set(entry.section, section);
  }
  try {
    lines.push(
      stringify(Object.fromEntries(sections), {
        lineWidth: 0,
        aliasDuplicateObjects: false,
      }).trimEnd(),
    );
  } catch (error) {
    lines.push(`# 无法生成预览: ${error instanceof Error ? error.message : String(error)}`);
  }
  return `${lines.join("\n")}\n`;
}

export class CraftEngineExpansionPreview
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[];

  public constructor(private readonly support: ViewSupport) {
    this.disposables = [
      this.emitter,
      vscode.workspace.registerTextDocumentContentProvider(EXPANSION_SCHEME, this),
      support.manager.onDidChange(() => {
        for (const document of vscode.workspace.textDocuments)
          if (document.uri.scheme === EXPANSION_SCHEME) this.emitter.fire(document.uri);
      }),
    ];
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    let target: { uri?: unknown; offset?: unknown } = {};
    try {
      target = JSON.parse(uri.query) as typeof target;
    } catch {
      // 查询串损坏时按空目标处理
    }
    if (typeof target.uri !== "string") return "# 找不到要展开的文件\n";
    return renderExpansion(
      this.support.manager.index,
      target.uri,
      typeof target.offset === "number" ? target.offset : undefined,
    );
  }

  public async show(argument?: { readonly uri?: string; readonly offset?: number; readonly whole?: boolean }): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const uri = argument?.uri ?? editor?.document.uri.toString();
    if (!uri || (!argument?.uri && editor?.document.uri.scheme !== "file")) {
      void vscode.window.showWarningMessage("先打开一个 CraftEngine 配置文件");
      return;
    }
    const offset =
      argument?.whole === true
        ? undefined
        : (argument?.offset ??
          (editor ? editor.document.offsetAt(editor.selection.active) : undefined));
    const entries = expandedEntries(this.support.manager.index, uri);
    const focused =
      offset === undefined
        ? undefined
        : entries.find(
            (entry) =>
              offset >= Math.min(entry.source.idRange.start, entry.source.entryRange.start) &&
              offset <= entry.source.entryRange.end,
          );
    const name = `${path.basename(vscode.Uri.parse(uri).fsPath).replace(/\.ya?ml$/iu, "")}${focused ? `.${focused.id.replace(/[^a-z0-9_.-]+/giu, "_")}` : ""}.expanded.yml`;
    const target = vscode.Uri.from({
      scheme: EXPANSION_SCHEME,
      path: `/${name}`,
      query: JSON.stringify(focused ? { uri, offset: focused.source.idRange.start } : { uri }),
    });
    const document = await vscode.workspace.openTextDocument(target);
    await vscode.languages.setTextDocumentLanguage(document, "yaml");
    await vscode.window.showTextDocument(document, {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: true,
      preview: true,
    });
    this.emitter.fire(target);
  }

  public dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }
}

interface TemplateCall {
  readonly entry: string;
  readonly uri: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

const callCache = new WeakMap<WorkspaceIndex, ReadonlyMap<string, readonly TemplateCall[]>>();

function templateIds(value: unknown): string[] {
  if (typeof value === "string") return [value.trim()];
  if (isUnknownArray(value)) return value.flatMap(templateIds);
  return [];
}

// 模板 ID → 所有调用处传入的参数
export function templateCalls(index: WorkspaceIndex): ReadonlyMap<string, readonly TemplateCall[]> {
  const cached = callCache.get(index);
  if (cached) return cached;
  const calls = new Map<string, TemplateCall[]>();
  const visit = (value: unknown, entry: string, uri: string, depth: number): void => {
    if (depth > 24) return;
    if (isUnknownArray(value)) {
      for (const child of value) visit(child, entry, uri, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    if (value.template !== undefined) {
      const passed = isRecord(value.arguments) ? value.arguments : {};
      for (const id of templateIds(value.template)) {
        const list = calls.get(id) ?? [];
        list.push({ entry, uri, arguments: passed });
        calls.set(id, list);
      }
    }
    for (const child of Object.values(value)) visit(child, entry, uri, depth + 1);
  };
  for (const file of index.parsedFiles.values())
    for (const section of file.sections) {
      if (section.generated || !isRecord(section.value)) continue;
      for (const [key, value] of Object.entries(section.value))
        visit(value, `${section.key} › ${key}`, file.uri, 0);
    }
  callCache.set(index, calls);
  return calls;
}

function inline(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const single = (text ?? "null").replace(/\s+/gu, " ");
  return single.length > 80 ? `${single.slice(0, 77)}…` : single;
}

// 悬停在模板里的 ${参数} 上, 列出各调用处实际传入的值
export class CraftEngineTemplateParameterHover implements vscode.HoverProvider {
  public constructor(private readonly support: ViewSupport) {}

  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.Hover | undefined {
    const index = this.support.manager.index;
    const uri = document.uri.toString();
    const offset = document.offsetAt(position);
    const template = index.templates.find(
      (candidate: ConfigurationTemplateDefinition) =>
        candidate.uri === uri &&
        offset >= candidate.entryRange.start &&
        offset <= candidate.entryRange.end,
    );
    if (!template) return undefined;
    const line = document.lineAt(position.line);
    const placeholder = findCraftEngineTemplatePlaceholders(line.text).find(
      (candidate) => position.character >= candidate.start && position.character <= candidate.end,
    );
    if (!placeholder) return undefined;
    const match = /^([^:{}$\s]+)(?::-(.*))?$/su.exec(placeholder.body);
    if (!match) return undefined;
    const name = match[1]!;
    if (name.startsWith("__")) return undefined;
    const fallback = match[2];
    const calls = [
      ...(templateCalls(index).get(template.id) ?? []),
      ...(template.id.includes(":")
        ? (templateCalls(index).get(template.id.slice(template.id.indexOf(":") + 1)) ?? [])
        : []),
    ];
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(
      `**模板参数** \`${name}\`${fallback === undefined ? "" : ` · 默认值 \`${inline(fallback).replaceAll("`", "'")}\``}\n\n`,
    );
    if (calls.length === 0) {
      markdown.appendMarkdown("工作区里还没有地方直接使用这个模板。");
    } else {
      const groups = new Map<string, string[]>();
      let missing = 0;
      for (const call of calls) {
        if (!Object.hasOwn(call.arguments, name)) {
          missing += 1;
          continue;
        }
        const key = inline(call.arguments[name]);
        const list = groups.get(key) ?? [];
        list.push(call.entry);
        groups.set(key, list);
      }
      markdown.appendMarkdown(`${calls.length} 处使用了这个模板, 实际传入的值:\n\n`);
      const sorted = [...groups].sort(([, left], [, right]) => right.length - left.length);
      for (const [value, entries] of sorted.slice(0, 12))
        markdown.appendMarkdown(
          `- \`${value.replaceAll("`", "'")}\` × ${entries.length} — ${entries
            .slice(0, 3)
            .map((entry) => entry.replace(/[\\`*_[\]<>]/gu, "\\$&"))
            .join(", ")}${entries.length > 3 ? " 等" : ""}\n`,
        );
      if (sorted.length > 12) markdown.appendMarkdown(`- …另有 ${sorted.length - 12} 种取值\n`);
      if (missing > 0)
        markdown.appendMarkdown(
          `- ${missing} 处没有传这个参数${fallback === undefined ? " (没有默认值, 可能由上层模板或内置参数提供)" : ", 使用默认值"}\n`,
        );
    }
    return new vscode.Hover(
      markdown,
      new vscode.Range(position.line, placeholder.start, position.line, placeholder.end),
    );
  }
}
