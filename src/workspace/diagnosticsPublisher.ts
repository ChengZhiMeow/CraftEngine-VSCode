import { promises as fs } from "node:fs";

import * as vscode from "vscode";

import { Messages } from "../messages.js";

import type { CoreIssue, TextRange } from "../diagnostics/model.js";
import { rangeAt, TextPositions } from "../util/vscode/range.js";
import type { WorkspaceIndex } from "./model.js";

function diagnosticSeverity(
  severity: CoreIssue["severity"],
): vscode.DiagnosticSeverity {
  switch (severity) {
    case "error":
      return vscode.DiagnosticSeverity.Error;
    case "warning":
      return vscode.DiagnosticSeverity.Warning;
    case "information":
      return vscode.DiagnosticSeverity.Information;
  }
}

interface PositionSource {
  rangeAt(range: TextRange): vscode.Range;
}

// 换算诊断位置只用索引里的文本 (诊断偏移就是相对它的), 没有时直接读盘.
// 不能调用 openTextDocument: 打开文档会触发 onDidOpenTextDocument -> 全量重建 -> 再次发布诊断,
// 之后 VS Code 回收这些文档又触发 onDidCloseTextDocument -> 再重建, 形成后台无限重建
async function positionSource(
  uriText: string,
  index: WorkspaceIndex,
): Promise<PositionSource | undefined> {
  const indexed = index.parsedFiles.get(uriText)?.text;
  if (indexed !== undefined) return new TextPositions(indexed);
  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uriText,
  );
  if (open) return { rangeAt: (range) => rangeAt(open, range) };
  const uri = vscode.Uri.parse(uriText);
  if (uri.scheme !== "file") return undefined;
  try {
    let text = await fs.readFile(uri.fsPath, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return new TextPositions(text);
  } catch {
    return undefined;
  }
}

// 每个文件上一次发布的诊断签名. 每次编辑都会全量重建索引, 以前每次都先清空再把所有文件重新发布一遍
// (还要逐个打开文档换算位置); 现在只重新发布内容有变化的文件.
const publishedSignatures = new WeakMap<
  vscode.DiagnosticCollection,
  Map<string, string>
>();

// 外部清空诊断集合后必须调用, 否则下次只会发布有变化的文件
export function resetPublishedDiagnostics(
  collection: vscode.DiagnosticCollection,
): void {
  publishedSignatures.delete(collection);
  collection.clear();
}

// 偏移相同但换行位置变了时行列也会变, 所以签名里带上索引文本的长度与行数
const textShapes = new WeakMap<object, string>();

function issueSignature(issues: readonly CoreIssue[], index: WorkspaceIndex): string {
  const parsed = index.parsedFiles.get(issues[0]?.uri ?? "");
  let shape = parsed ? textShapes.get(parsed) : "disk";
  if (shape === undefined && parsed) {
    shape = `${parsed.text.length}:${parsed.text.split("\n").length}`;
    textShapes.set(parsed, shape);
  }
  return `${shape}\u0000${JSON.stringify(issues)}`;
}

export async function publishWorkspaceDiagnostics(
  collection: vscode.DiagnosticCollection,
  index: WorkspaceIndex,
): Promise<void> {
  let published = publishedSignatures.get(collection);
  if (!published) {
    collection.clear();
    published = new Map();
    publishedSignatures.set(collection, published);
  }
  const grouped = new Map<string, CoreIssue[]>();
  for (const issue of index.issues) {
    const values = grouped.get(issue.uri) ?? [];
    values.push(issue);
    grouped.set(issue.uri, values);
  }
  for (const uriText of [...published.keys()]) {
    if (grouped.has(uriText)) continue;
    collection.delete(vscode.Uri.parse(uriText));
    published.delete(uriText);
  }
  for (const [uriText, issues] of grouped) {
    const signature = issueSignature(issues, index);
    if (published.get(uriText) === signature) continue;
    published.set(uriText, signature);
    const uri = vscode.Uri.parse(uriText);
    const document = await positionSource(uriText, index);
    if (!document) {
      collection.delete(uri);
      continue;
    }
    const relatedDocuments = new Map<string, PositionSource>();
    for (const related of issues.flatMap((issue) => issue.related ?? [])) {
      if (relatedDocuments.has(related.uri)) continue;
      const target = await positionSource(related.uri, index);
      if (target) relatedDocuments.set(related.uri, target);
    }
    collection.set(
      uri,
      issues.map((core) => {
        const diagnostic = new vscode.Diagnostic(
          document.rangeAt(core.range),
          core.message,
          diagnosticSeverity(core.severity),
        );
        diagnostic.source = Messages.common.diagnosticSource;
        diagnostic.code = core.code;
        if (core.related) {
          diagnostic.relatedInformation = core.related.map((related) => {
            const targetUri = vscode.Uri.parse(related.uri);
            const targetDocument = relatedDocuments.get(related.uri);
            return new vscode.DiagnosticRelatedInformation(
              new vscode.Location(
                targetUri,
                targetDocument
                  ? targetDocument.rangeAt(related.range)
                  : new vscode.Range(0, 0, 0, 0),
              ),
              related.message,
            );
          });
        }
        return diagnostic;
      }),
    );
  }
}
