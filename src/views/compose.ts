import * as vscode from "vscode";

import type { ItemDefinition } from "../config/item/model.js";
import type { VanillaAssetStore } from "../minecraft/assets/store.js";
import { VanillaFontStore } from "../minecraft/font/store.js";
import { InlineImageCollector } from "../preview/item/inlineImages.js";
import { readPngDataUrl } from "../preview/shared/assets.js";
import { escapeHtml, nonce } from "../preview/shared/html.js";
import { resolveTextComponent } from "../text/componentResolver.js";
import { BASE_STYLE, ViewPanel, type ViewSupport } from "./support.js";

export interface ComposedText {
  readonly type: "composed";
  readonly lines: readonly string[];
  readonly inlineImages: Readonly<Record<string, unknown>>;
  readonly translations: Readonly<Record<string, string>>;
  readonly issues: readonly string[];
}

// 从光标所在行取出 YAML 标量, 作为合成预览的初始文本
export function scalarAtLine(line: string): string {
  let text = line.trim();
  if (text.startsWith("#")) return "";
  if (text.startsWith("- ")) text = text.slice(2).trim();
  const key = /^(?:"[^"]*"|'[^']*'|[^\s:'"][^:]*):\s+(.*)$/u.exec(text);
  if (key && !/^<[a-z!#]/iu.test(text)) text = (key[1] ?? "").trim();
  else if (/^[^\s:]+:$/u.test(text)) return "";
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'"))
    return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

export class CraftEngineComposePreview extends ViewPanel {
  private readonly font: VanillaFontStore;
  private root: string | undefined;
  private initialText = "";
  private generic54: string | undefined;

  public constructor(
    support: ViewSupport,
    private readonly extensionUri: vscode.Uri,
    private readonly assets: VanillaAssetStore,
  ) {
    super(support, "craftengineYaml.composePreview", "GUI / 聊天栏合成预览");
    this.font = new VanillaFontStore(assets);
  }

  protected override localRoots(): vscode.Uri[] {
    return [vscode.Uri.joinPath(this.extensionUri, "target", "dist")];
  }

  protected override resourcesRoot(): string | undefined {
    return this.root;
  }

  public async show(argument?: { readonly text?: string }): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const manager = this.support.manager;
    this.root =
      (editor ? manager.rootForDocument(editor.document) : undefined) ??
      manager.packs.find((pack) => pack.active)?.resourcesRoot ??
      manager.packs[0]?.resourcesRoot;
    let text = argument?.text;
    if (text === undefined && editor && editor.document.languageId === "yaml") {
      text = editor.selection.isEmpty
        ? scalarAtLine(editor.document.lineAt(editor.selection.active.line).text)
        : editor.document.getText(editor.selection);
      // 光标所在行不像文本组件时不覆盖面板里已有的内容
      if (!/[<§]|[^ -~]/u.test(text)) text = undefined;
    }
    this.initialText = text ?? "";
    if (this.panel && text !== undefined) {
      this.panel.reveal(undefined, true);
      this.post({ type: "setText", text });
      return;
    }
    await this.reveal();
  }

  public async compose(text: string): Promise<ComposedText> {
    const manager = this.support.manager;
    const root = this.root ?? "";
    const languages = await this.support.languages(this.root);
    const collector = new InlineImageCollector(manager, {
      source: { pack: { resourcesRoot: root } },
    } as unknown as ItemDefinition);
    const issues: string[] = [];
    const lines = text
      .replace(/\r\n?/gu, "\n")
      .split("\n")
      .slice(0, 40)
      .map((line) => {
        try {
          const resolved = resolveTextComponent(line, languages, {
            imageResolver: collector.resolver,
          });
          return typeof resolved === "string" ? resolved : line;
        } catch (error) {
          issues.push(error instanceof Error ? error.message : String(error));
          return line;
        }
      });
    const images = await collector.build();
    return {
      type: "composed",
      lines,
      inlineImages: images.glyphs,
      translations: languages.translations("zh_cn", "client"),
      issues: [...issues, ...images.issues],
    };
  }

  protected async html(webview: vscode.Webview): Promise<string> {
    if (this.generic54 === undefined) {
      try {
        this.generic54 = await readPngDataUrl(
          await this.assets.resource("minecraft:gui/container/generic_54", "texture"),
        );
      } catch {
        // 原版资源还没下载时用纯色面板代替
        this.generic54 = "";
      }
    }
    const index = this.support.manager.index;
    const images = [
      ...new Set(
        index.images
          .filter(
            (image) =>
              image.source.pack.active &&
              (this.root === undefined || image.source.pack.resourcesRoot === this.root),
          )
          .map((image) => image.id),
      ),
    ].sort();
    const token = nonce();
    const script = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "target", "dist", "compose-preview.js"),
    );
    const data = JSON.stringify({
      text: this.initialText,
      images,
      generic54: this.generic54,
    }).replace(/</gu, "\\u003c");
    this.initialText = "";
    const shifts = [-64, -16, -8, -1, 1, 8, 16, 64];
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${token}';">
<title>GUI / 聊天栏合成预览</title><style>${BASE_STYLE}
#text{min-height:110px;resize:vertical;font:13px/1.5 var(--vscode-editor-font-family);padding:6px 8px}
.shift-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:11px}
.shift-grid button{padding:3px 0;font-variant-numeric:tabular-nums}
#image-list{display:flex;flex-wrap:wrap;gap:4px;max-height:160px;overflow:auto}
#image-list button{font-family:var(--vscode-editor-font-family);font-size:12px;min-height:23px;padding:2px 7px}
.canvas-center{display:grid;place-items:center;min-width:100%;min-height:100%;width:max-content;height:max-content}
canvas{image-rendering:pixelated;display:block;box-shadow:0 8px 28px color-mix(in srgb,#000 38%,transparent)}
#issues{white-space:pre-wrap;color:var(--vscode-editorWarning-foreground)}
</style></head><body>
<header class="top"><div><strong>GUI / 聊天栏合成预览</strong><span class="meta">支持 &lt;image:命名空间:ID&gt;、&lt;shift:像素&gt;、&lt;l10n:键&gt;、&lt;i18n:键&gt; 以及颜色与样式标签, 一行对应一条消息</span></div></header>
<main class="shell"><aside>
<h3>场景</h3>
<label class="control-field">显示位置<select id="scene"><option value="container">箱子界面标题</option><option value="chat">聊天栏</option><option value="actionbar">动作栏</option><option value="plain">纯文本</option></select></label>
<label class="control-field" id="rows-field">行数<input id="rows" type="number" min="1" max="6" value="6"></label>
<label class="control-field">缩放<select id="zoom"><option value="1">1x</option><option value="2">2x</option><option value="3">3x</option><option value="4">4x</option></select></label>
<h3>MiniMessage 文本</h3>
<label class="control-field"><textarea id="text" spellcheck="false" placeholder="&lt;shift:-8&gt;&lt;image:default:example_gui&gt;&lt;shift:-170&gt;我的界面"></textarea></label>
<h3>插入</h3>
<div class="hint">像素偏移</div>
<div class="shift-grid">${shifts
      .map(
        (shift) =>
          `<button class="secondary" data-insert="&lt;shift:${shift}&gt;">${shift > 0 ? "+" : ""}${shift}</button>`,
      )
      .join("")}</div>
<label class="control-field">图片<input id="image-search" type="search" placeholder="搜索图片 ID 并点击插入"></label>
<div id="image-list"></div>
</aside>
<div class="view-stage"><div class="viewport"><div class="canvas-center"><canvas id="canvas"></canvas></div></div>
<div class="status-bar"><span id="metrics"></span><span id="issues"></span></div></div></main>
<footer class="ce-footer">${escapeHtml(`CraftEngine ${this.support.extensionVersion}`)}</footer>
<script nonce="${token}" id="ce-data" type="application/json">${data}</script>
<script nonce="${token}" src="${script.toString()}"></script></body></html>`;
  }

  protected override async render(): Promise<void> {
    // 索引变化时不重建页面 (会丢失正在输入的文本), 让页面用最新索引重新合成
    if (this.panel?.webview.html) {
      this.post({ type: "recompose" });
      return;
    }
    await super.render();
  }

  protected async onMessage(message: Record<string, unknown>): Promise<void> {
    if (message.type === "compose" && typeof message.text === "string")
      this.post(await this.compose(message.text));
    else if (message.type === "glyphs" && Array.isArray(message.codepoints))
      this.post({
        type: "glyphs",
        glyphs: await this.font.glyphs(
          message.codepoints
            .filter((value): value is number => typeof value === "number")
            .slice(0, 4000),
        ),
      });
  }
}
