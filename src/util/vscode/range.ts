import * as vscode from "vscode";

import type { TextRange } from "../../diagnostics/model.js";

// positionAt 本身会把越界偏移夹到文档范围内, 不必为取长度复制整篇文本
export function rangeAt(
  document: vscode.TextDocument,
  range: TextRange,
): vscode.Range {
  const start = document.positionAt(Math.max(0, range.start));
  const end = document.positionAt(Math.max(range.start, range.end));
  return new vscode.Range(start, end.isBefore(start) ? start : end);
}

// 未在编辑器中打开的文件按索引里的文本换算位置, 不为此去打开文档
// (打开文档会触发所有扩展的 onDidOpenTextDocument)
export class TextPositions {
  private starts: number[] | undefined;

  public constructor(public readonly text: string) {}

  public positionAt(offset: number): vscode.Position {
    if (!this.starts) {
      const starts = [0];
      for (let index = 0; index < this.text.length; index += 1)
        if (this.text.charCodeAt(index) === 10) starts.push(index + 1);
      this.starts = starts;
    }
    const starts = this.starts;
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= clamped) low = middle;
      else high = middle - 1;
    }
    return new vscode.Position(low, clamped - starts[low]!);
  }

  public rangeAt(range: TextRange): vscode.Range {
    const start = Math.max(0, Math.min(range.start, this.text.length));
    const end = Math.max(start, Math.min(range.end, this.text.length));
    return new vscode.Range(this.positionAt(start), this.positionAt(end));
  }

  public slice(range: TextRange): string {
    const start = Math.max(0, Math.min(range.start, this.text.length));
    return this.text.slice(start, Math.max(start, Math.min(range.end, this.text.length)));
  }
}
