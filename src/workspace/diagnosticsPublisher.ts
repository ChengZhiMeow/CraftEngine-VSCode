import * as vscode from "vscode";

import { Messages } from "../messages.js";

import type { CoreIssue } from "../diagnostics/model.js";
import { rangeAt } from "../util/vscode/range.js";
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

async function documentForUri(
  uri: vscode.Uri,
): Promise<vscode.TextDocument | undefined> {
  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );
  if (open) return open;
  try {
    return await vscode.workspace.openTextDocument(uri);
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

function issueSignature(issues: readonly CoreIssue[]): string {
  const version =
    vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === issues[0]?.uri,
    )?.version ?? "closed";
  return `${version}\u0000${JSON.stringify(issues)}`;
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
    const signature = issueSignature(issues);
    if (published.get(uriText) === signature) continue;
    published.set(uriText, signature);
    const uri = vscode.Uri.parse(uriText);
    const document = await documentForUri(uri);
    if (!document) {
      collection.delete(uri);
      continue;
    }
    if (!document) continue;
    const relatedDocuments = new Map<string, vscode.TextDocument>();
    for (const related of issues.flatMap((issue) => issue.related ?? [])) {
      if (relatedDocuments.has(related.uri)) continue;
      const target = await documentForUri(vscode.Uri.parse(related.uri));
      if (target) relatedDocuments.set(related.uri, target);
    }
    collection.set(
      uri,
      issues.map((core) => {
        const diagnostic = new vscode.Diagnostic(
          rangeAt(document, core.range),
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
                  ? rangeAt(targetDocument, related.range)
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
