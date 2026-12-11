import { promises as fs } from "node:fs";

import * as vscode from "vscode";

import type { ItemDefinition } from "../config/item/model.js";
import type { ConfigurationSource, ParsedYamlFile } from "../config/model.js";
import {
  LanguageCatalog,
  type RootLanguageCatalog,
} from "../config/text/languageCatalog.js";
import type { TextRange } from "../diagnostics/model.js";
import type { MaterialIconService } from "../preview/item/materialIcons.js";
import { escapeHtml, nonce } from "../preview/shared/html.js";
import type { WorkspaceTextCatalog } from "../providers/text/workspaceCatalog.js";
import { resolveTextComponent } from "../text/componentResolver.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isRecord } from "../util/records.js";
import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";

// 新面板共用的一层: 图标、显示名、跳转、页面骨架

const lineStarts = new WeakMap<ParsedYamlFile, readonly number[]>();

export function positionInFile(
  file: ParsedYamlFile,
  offset: number,
): vscode.Position {
  let starts = lineStarts.get(file);
  if (!starts) {
    const computed = [0];
    for (let index = 0; index < file.text.length; index += 1)
      if (file.text.charCodeAt(index) === 10) computed.push(index + 1);
    starts = computed;
    lineStarts.set(file, starts);
  }
  const clamped = Math.max(0, Math.min(offset, file.text.length));
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= clamped) low = middle;
    else high = middle - 1;
  }
  return new vscode.Position(low, clamped - starts[low]!);
}

export function rangeInFile(file: ParsedYamlFile, range: TextRange): vscode.Range {
  return new vscode.Range(
    positionInFile(file, range.start),
    positionInFile(file, Math.max(range.start, range.end)),
  );
}

export function stripTags(value: string): string {
  return value
    .replace(/\\</gu, "\u0000")
    .replace(/<[^<>]*>/gu, "")
    .replaceAll("\u0000", "<")
    .replace(/[\u{f0000}-\u{fffff}]/gu, "")
    .trim();
}

export interface ItemSummary {
  readonly id: string;
  readonly name: string;
  readonly material?: string;
  readonly custom: boolean;
  readonly uri?: string;
  readonly offset?: number;
}

export class ViewSupport {
  private languageGeneration = -1;
  private languagePromise: Promise<LanguageCatalog> | undefined;
  private readonly iconData = new Map<string, Promise<string>>();
  private itemGeneration = -1;
  private itemsById = new Map<string, ItemDefinition[]>();

  public constructor(
    public readonly manager: CraftEngineWorkspaceIndex,
    public readonly icons: MaterialIconService,
    private readonly textCatalogs: WorkspaceTextCatalog,
    private readonly vanillaTranslations: Promise<Readonly<Record<string, string>>>,
    public readonly extensionVersion: string,
  ) {}

  public async languages(resourcesRoot?: string): Promise<RootLanguageCatalog> {
    const generation = this.manager.index.generation;
    if (!this.languagePromise || this.languageGeneration !== generation) {
      this.languageGeneration = generation;
      this.languagePromise = this.textCatalogs
        .workspaceLanguageEntries()
        .then((entries) => new LanguageCatalog(entries));
    }
    return (await this.languagePromise).forRoot(resourcesRoot);
  }

  // 把带 MiniMessage 标签与翻译占位的文本化成一行纯文字
  public async plainText(value: unknown, resourcesRoot?: string): Promise<string> {
    if (typeof value !== "string") return "";
    try {
      const resolved = resolveTextComponent(
        value,
        await this.languages(resourcesRoot),
        { imageResolver: () => "" },
      );
      return stripTags(typeof resolved === "string" ? resolved : value);
    } catch {
      return stripTags(value);
    }
  }

  public findItem(id: string, resourcesRoot?: string): ItemDefinition | undefined {
    const index = this.manager.index;
    if (this.itemGeneration !== index.generation) {
      this.itemGeneration = index.generation;
      this.itemsById = new Map();
      for (const item of index.items)
        for (const key of [item.id, ...(item.aliases ?? [])]) {
          const list = this.itemsById.get(key) ?? [];
          list.push(item);
          this.itemsById.set(key, list);
        }
    }
    const candidates = this.itemsById.get(id.toLowerCase()) ?? [];
    return (
      candidates.find(
        (item) =>
          item.source.pack.active &&
          (resourcesRoot === undefined ||
            item.source.pack.resourcesRoot === resourcesRoot),
      ) ??
      candidates.find((item) => item.source.pack.active) ??
      candidates[0]
    );
  }

  public async itemSummary(rawId: string, resourcesRoot?: string): Promise<ItemSummary> {
    const id = makeIdentifier(rawId.toLowerCase(), "minecraft");
    const item = this.findItem(id, resourcesRoot);
    if (!item) {
      const translations = await this.vanillaTranslations;
      const path = id.slice(id.indexOf(":") + 1);
      return {
        id,
        name:
          (id.startsWith("minecraft:")
            ? (translations[`item.minecraft.${path}`] ??
              translations[`block.minecraft.${path}`])
            : undefined) ?? path,
        custom: false,
      };
    }
    let name = "";
    for (const holder of [item.clientBoundData, item.data, item.raw])
      for (const key of ["item-name", "item_name", "custom-name", "custom_name"]) {
        const value = isRecord(holder) ? holder[key] : undefined;
        if (!name && typeof value === "string")
          name = await this.plainText(value, item.source.pack.resourcesRoot);
      }
    if (!name) {
      const [namespace, path] = item.id.split(":", 2);
      const languages = await this.languages(item.source.pack.resourcesRoot);
      name =
        languages.resolveClient(`item.${namespace}.${path}`) ??
        languages.resolveClient(`block.${namespace}.${path}`) ??
        path ??
        item.id;
    }
    return {
      id: item.id,
      name,
      material: item.material,
      custom: true,
      uri: item.source.uri,
      offset: item.source.idRange.start,
    };
  }

  // 面板图标按渲染出的图标文件缓存 data URL: 图标文件本身按内容命名,
  // 索引重建 (代际变化) 不会让没变的图标重新读盘/重新渲染
  public async iconDataUrl(rawId: string, resourcesRoot?: string, size = 32): Promise<string> {
    const id = makeIdentifier(rawId.toLowerCase(), "minecraft");
    const index = this.manager.index;
    const item = this.findItem(id, resourcesRoot);
    try {
      const uri = item
        ? await this.icons.iconForItem(item, index.resources, index.generation, size, index.blocks)
        : await this.icons.icon(id, size);
      let pending = this.iconData.get(uri.fsPath);
      if (!pending) {
        if (this.iconData.size > 4000) this.iconData.clear();
        pending = fs.readFile(uri.fsPath).then(
          (bytes) =>
            `data:${uri.fsPath.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "image/png"};base64,${bytes.toString("base64")}`,
          () => "",
        );
        this.iconData.set(uri.fsPath, pending);
      }
      return await pending;
    } catch {
      return "";
    }
  }

  private guiCssPromise: Promise<string> | undefined;

  // 容器界面用的原版素材 (槽位、工作台/熔炉等背景、火焰与箭头进度条), 拼成一段 CSS;
  // 素材缺失时对应规则不输出, 保留 BASE_STYLE 里的近似外观
  public guiCss(): Promise<string> {
    if (!this.guiCssPromise) {
      const promise = this.loadGuiCss();
      this.guiCssPromise = promise;
      void promise.then((css) => {
        if (!css && this.guiCssPromise === promise) this.guiCssPromise = undefined;
      });
    }
    return this.guiCssPromise;
  }

  private async loadGuiCss(): Promise<string> {
    const entries = await Promise.all(
      Object.entries(GUI_TEXTURES).map(
        async ([key, id]) => [key, await this.icons.vanillaTextureDataUrl(id)] as const,
      ),
    );
    const textures = new Map(entries.filter(([, url]) => url !== ""));
    if (textures.size === 0) return "";
    const url = (key: string): string | undefined => {
      const value = textures.get(key);
      return value ? `url("${value}")` : undefined;
    };
    const rules: string[] = [];
    const slot = url("slot");
    if (slot)
      rules.push(
        `.mc-slot{background:${slot} 0 0/36px 36px no-repeat;border:0;image-rendering:pixelated}`,
      );
    const crafting = url("crafting");
    if (crafting)
      rules.push(
        `.mc-slot.big{width:52px;height:52px;background:${crafting} -238px -60px/512px 512px no-repeat;border:0}`,
      );
    for (const container of ["crafting", "furnace", "smoker", "blast_furnace", "stonecutter", "smithing", "brewing"]) {
      const image = url(container);
      if (image) rules.push(`.gui-${container}>.bg{background-image:${image}}`);
    }
    for (const sprite of Object.keys(GUI_TEXTURES).filter((key) => key.includes("/"))) {
      const image = url(sprite);
      if (image) rules.push(`.sprite[data-sprite="${sprite}"]{background-image:${image}}`);
    }
    return rules.join("\n");
  }

  public async reveal(uri: string, offset: number, preserveFocus = false): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    const position = document.positionAt(Math.max(0, offset));
    await vscode.window.showTextDocument(document, {
      selection: new vscode.Range(position, position),
      preserveFocus,
      viewColumn: vscode.ViewColumn.One,
    });
  }

  public async revealSource(source: ConfigurationSource): Promise<void> {
    await this.reveal(source.uri, source.idRange.start);
  }

  public page(
    webview: vscode.Webview,
    options: {
      readonly title: string;
      readonly style: string;
      readonly body: string;
      readonly script: string;
      readonly data?: unknown;
    },
  ): string {
    const token = nonce();
    const data = JSON.stringify(options.data ?? null).replace(/</gu, "\\u003c");
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${token}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(options.title)}</title>
<style>${BASE_STYLE}${options.style}</style></head><body>${options.body}
<footer class="ce-footer">CraftEngine ${escapeHtml(this.extensionVersion)}</footer>
<script nonce="${token}" id="ce-data" type="application/json">${data}</script>
<script nonce="${token}">"use strict";const vscode=acquireVsCodeApi();const DATA=JSON.parse(document.getElementById("ce-data").textContent);
const esc=(v)=>String(v??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
${ICON_SCRIPT}
${options.script}</script></body></html>`;
  }

  // 面板里的图标都是按需向扩展要的, 这里统一应答
  public async answerIcons(
    webview: vscode.Webview,
    message: unknown,
    resourcesRoot?: string,
  ): Promise<boolean> {
    if (!isRecord(message) || message.type !== "icons" || !Array.isArray(message.ids))
      return false;
    const ids = message.ids.filter((id): id is string => typeof id === "string").slice(0, 400);
    const icons: Record<string, string> = {};
    await Promise.all(
      ids.map(async (id) => {
        icons[id] = await this.iconDataUrl(id, resourcesRoot);
      }),
    );
    await webview.postMessage({ type: "icons", icons });
    return true;
  }
}

const GUI_TEXTURES: Readonly<Record<string, string>> = {
  slot: "minecraft:gui/sprites/container/slot",
  crafting: "minecraft:gui/container/crafting_table",
  furnace: "minecraft:gui/container/furnace",
  smoker: "minecraft:gui/container/smoker",
  blast_furnace: "minecraft:gui/container/blast_furnace",
  stonecutter: "minecraft:gui/container/stonecutter",
  smithing: "minecraft:gui/container/smithing",
  brewing: "minecraft:gui/container/brewing_stand",
  "furnace/lit_progress": "minecraft:gui/sprites/container/furnace/lit_progress",
  "furnace/burn_progress": "minecraft:gui/sprites/container/furnace/burn_progress",
  "smoker/lit_progress": "minecraft:gui/sprites/container/smoker/lit_progress",
  "smoker/burn_progress": "minecraft:gui/sprites/container/smoker/burn_progress",
  "blast_furnace/lit_progress": "minecraft:gui/sprites/container/blast_furnace/lit_progress",
  "blast_furnace/burn_progress": "minecraft:gui/sprites/container/blast_furnace/burn_progress",
  "brewing_stand/brew_progress": "minecraft:gui/sprites/container/brewing_stand/brew_progress",
  "brewing_stand/bubbles": "minecraft:gui/sprites/container/brewing_stand/bubbles",
  "brewing_stand/fuel_length": "minecraft:gui/sprites/container/brewing_stand/fuel_length",
  "stonecutter/recipe_selected": "minecraft:gui/sprites/container/stonecutter/recipe_selected",
};

export const BASE_STYLE = `
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;padding:0;width:100%;height:100%;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:13px/1.5 var(--vscode-font-family)}
body{display:flex;flex-direction:column;overflow:hidden}
h1{font-size:15px;margin:0}h2{font-size:14px;margin:18px 0 8px}
/* 与 CraftEngine 图片预览相同的框架: 顶栏 + 左侧控件栏 + 棋盘格预览区 + 底部状态栏 */
header.top{flex:none;min-height:52px;padding:9px 14px;display:flex;gap:14px;align-items:center;justify-content:space-between;border-bottom:1px solid var(--vscode-panel-border)}
header.top strong{display:block;font-size:15px}
header.top .meta{display:block;margin-top:3px;color:var(--vscode-descriptionForeground);font-size:11px}
header.top .actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;align-items:center}
main.shell{flex:1;min-height:0;display:grid;grid-template-columns:minmax(300px,340px) minmax(0,1fr)}
main.shell.single{grid-template-columns:minmax(0,1fr)}
main.shell>aside{padding:14px;overflow:auto;border-right:1px solid var(--vscode-panel-border)}
aside h3,.view-section{margin:16px 0 10px;padding-bottom:7px;font-size:13px;font-weight:600;color:var(--vscode-foreground);border-bottom:1px solid var(--vscode-panel-border)}
aside h3:first-child{margin-top:0}
.control-field{display:grid;gap:6px;margin-bottom:11px;color:var(--vscode-descriptionForeground);font-size:12px}
.control-field>select,.control-field>input,.control-field>textarea{width:100%}
.hint{margin:-1px 0 10px;color:var(--vscode-descriptionForeground);font-size:11px;line-height:1.5}
.wide-button{width:100%;margin:1px 0 2px}
.view-stage{min-width:0;min-height:0;display:grid;grid-template-rows:minmax(0,1fr) auto}
.viewport{min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;padding:18px;background:
linear-gradient(45deg,color-mix(in srgb,var(--vscode-editor-foreground) 4%,transparent) 25%,transparent 25%) 0 0/18px 18px,
linear-gradient(-45deg,color-mix(in srgb,var(--vscode-editor-foreground) 4%,transparent) 25%,transparent 25%) 0 9px/18px 18px,
linear-gradient(45deg,transparent 75%,color-mix(in srgb,var(--vscode-editor-foreground) 4%,transparent) 75%) 9px -9px/18px 18px,
linear-gradient(-45deg,transparent 75%,color-mix(in srgb,var(--vscode-editor-foreground) 4%,transparent) 75%) -9px 0/18px 18px}
.viewport.plain{background:none;padding:14px 18px}
.status-bar{min-height:34px;padding:4px 120px 4px 11px;display:flex;align-items:center;gap:12px;flex-wrap:wrap;color:var(--vscode-descriptionForeground);background:var(--vscode-sideBar-background,var(--vscode-editor-background));border-top:1px solid var(--vscode-panel-border);font-size:11px}
.card-panel{background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);border-radius:6px;box-shadow:0 8px 28px color-mix(in srgb,#000 30%,transparent)}
@media (max-width:780px){main.shell{grid-template-columns:270px minmax(0,1fr)}}
@media (max-width:560px){body{overflow:auto;display:block}main.shell{display:block}main.shell>aside{border-right:0;border-bottom:1px solid var(--vscode-panel-border)}.view-stage{height:60vh;min-height:320px}}
.muted{color:var(--vscode-descriptionForeground)}
.mono{font-family:var(--vscode-editor-font-family)}
button,select,input,textarea{font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,transparent);border-radius:4px;min-height:27px;padding:3px 7px}
button{border:0;padding:5px 11px}
button:disabled{cursor:default;opacity:.55}
select option,select optgroup{color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background)}
body.vscode-dark select,body.vscode-high-contrast select{color-scheme:dark}
body.vscode-light select,body.vscode-high-contrast-light select{color-scheme:light}
button{cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}
button.primary{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
button.primary:hover{background:var(--vscode-button-hoverBackground)}
a{color:var(--vscode-textLink-foreground);cursor:pointer;text-decoration:none}a:hover{text-decoration:underline}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--vscode-widget-border,#8883);vertical-align:middle}
th{font-weight:600;color:var(--vscode-descriptionForeground);position:sticky;top:0;background:var(--vscode-editor-background)}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 12px}
.badge{display:inline-block;padding:0 6px;border-radius:8px;font-size:11px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.warn{color:var(--vscode-editorWarning-foreground)}.error{color:var(--vscode-editorError-foreground)}.ok{color:var(--vscode-testing-iconPassed,#3a3)}
img.icon{width:32px;height:32px;image-rendering:pixelated;vertical-align:middle}
img:not([src]){visibility:hidden}
.ce-footer{position:fixed;right:12px;bottom:9px;font-size:11px;color:var(--vscode-descriptionForeground);opacity:.7;pointer-events:none}
.mc-panel{display:inline-block;background:#c6c6c6;border:2px solid;border-color:#fff #555 #555 #fff;box-shadow:0 0 0 2px #000;padding:12px;border-radius:2px;color:#404040}
.mc-slot{position:relative;width:36px;height:36px;box-sizing:border-box;background:#8b8b8b;border:2px solid;border-color:#373737 #fff #fff #373737;display:inline-flex;align-items:center;justify-content:center;cursor:default}
.mc-slot img{width:32px;height:32px;image-rendering:pixelated}
.mc-slot.link{cursor:pointer}.mc-slot.link:hover::after{content:"";position:absolute;left:2px;top:2px;width:32px;height:32px;background:rgba(255,255,255,.5);pointer-events:none}
.mc-slot.big.link:hover::after{left:10px;top:10px}
.mc-slot .count{position:absolute;right:1px;bottom:-3px;font:bold 13px/1 var(--vscode-editor-font-family);color:#fff;text-shadow:1.5px 1.5px 0 #3f3f3f}
.gui{position:relative;display:inline-block;width:352px;height:168px;background:#c6c6c6;border-radius:6px;box-shadow:0 8px 28px color-mix(in srgb,#000 38%,transparent);image-rendering:pixelated;color:#404040;vertical-align:top}
.gui>.bg{position:absolute;left:0;top:0;width:352px;height:160px;background-repeat:no-repeat;background-size:512px 512px;background-position:0 0;image-rendering:pixelated}
.gui>.bg.bottom{top:160px;height:8px;background-position:0 -324px}
.gui .gtitle{position:absolute;font-size:14px;line-height:16px;white-space:nowrap;pointer-events:none}
.gui .sprite{position:absolute;background-repeat:no-repeat;background-size:100% 100%;image-rendering:pixelated;pointer-events:none}
.gui .gs{position:absolute;width:32px;height:32px;display:flex;align-items:center;justify-content:center}
.gui .gs img{width:32px;height:32px;image-rendering:pixelated}
.gui .gs.link{cursor:pointer}.gui .gs.link:hover::after{content:"";position:absolute;inset:0;background:rgba(255,255,255,.5);pointer-events:none}
.gui .gs .count{position:absolute;right:-2px;bottom:-4px;font:bold 13px/1 var(--vscode-editor-font-family);color:#fff;text-shadow:1.5px 1.5px 0 #3f3f3f}
.gui .gs .tag{position:absolute;left:-1px;top:-3px;font:bold 11px/1 var(--vscode-editor-font-family);color:#ffe066;text-shadow:1px 1px 0 #3f3f3f}
.gui .gs .caption{position:absolute;top:34px;left:50%;transform:translateX(-50%);font-size:11px;color:#555;white-space:nowrap}
.mc-slot .tag{position:absolute;left:1px;top:-2px;font:bold 11px/1 var(--vscode-editor-font-family);color:#ffe066;text-shadow:1px 1px 0 #3f3f3f}
`;

// data-icon="物品 ID" 的 <img> 进入可视区域后才向扩展请求图标
const ICON_SCRIPT = `
const __icons=new Map();const __wanted=new Set();let __timer=0;
function __flush(){__timer=0;const ids=[...__wanted].slice(0,300);ids.forEach((id)=>__wanted.delete(id));if(ids.length)vscode.postMessage({type:"icons",ids});if(__wanted.size)__timer=setTimeout(__flush,30);}
const __observer=new IntersectionObserver((entries)=>{for(const entry of entries){if(!entry.isIntersecting)continue;const img=entry.target;__observer.unobserve(img);const id=img.dataset.icon;const known=__icons.get(id);if(known!==undefined){if(known)img.src=known;continue;}__wanted.add(id);if(!__timer)__timer=setTimeout(__flush,30);}},{root:document.querySelector(".viewport"),rootMargin:"300px"});
function watchIcons(root){for(const img of (root||document).querySelectorAll("img[data-icon]:not([data-watched])")){img.dataset.watched="1";__observer.observe(img);}}
window.addEventListener("message",(event)=>{const message=event.data;if(!message||message.type!=="icons")return;for(const [id,url] of Object.entries(message.icons)){__icons.set(id,url);if(!url)continue;for(const img of document.querySelectorAll("img[data-icon]")){if(img.dataset.icon===id&&!img.getAttribute("src"))img.src=url;}}});
const EMPTY_ICON="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
function iconTag(id,cls){return '<img class="'+(cls||"icon")+'" data-icon="'+esc(id)+'" alt="">';}
`;

// 单实例面板的通用骨架: 创建、消息分发、索引变化后重绘
export abstract class ViewPanel implements vscode.Disposable {
  protected panel: vscode.WebviewPanel | undefined;
  private readonly subscription: vscode.Disposable;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private renderRevision = 0;
  // 上一次写进面板的页面 (去掉每次随机的 nonce). 索引每次重建都会触发重绘,
  // 内容没变时不再整页替换, 免得闪烁并重新请求全部图标
  private lastPage: string | undefined;

  protected constructor(
    protected readonly support: ViewSupport,
    private readonly viewType: string,
    private readonly title: string,
    private readonly column: vscode.ViewColumn = vscode.ViewColumn.Beside,
  ) {
    this.subscription = support.manager.onDidChange(() => {
      if (!this.panel) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.render(), 250);
    });
  }

  protected abstract html(webview: vscode.Webview): Promise<string>;

  protected abstract onMessage(message: Record<string, unknown>): Promise<void>;

  protected resourcesRoot(): string | undefined {
    return undefined;
  }

  protected localRoots(): vscode.Uri[] {
    return [];
  }

  protected setTitle(title: string): void {
    if (this.panel) this.panel.title = title;
  }

  protected async reveal(): Promise<void> {
    if (!this.panel) {
      const panel = vscode.window.createWebviewPanel(
        this.viewType,
        this.title,
        { viewColumn: this.column, preserveFocus: true },
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: this.localRoots(),
        },
      );
      this.panel = panel;
      this.lastPage = undefined;
      panel.onDidDispose(() => {
        if (this.panel === panel) this.panel = undefined;
      });
      panel.webview.onDidReceiveMessage((message: unknown) => {
        void (async () => {
          try {
            if (await this.support.answerIcons(panel.webview, message, this.resourcesRoot()))
              return;
            if (isRecord(message)) await this.onMessage(message);
          } catch (error) {
            void vscode.window.showErrorMessage(
              `CraftEngine: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        })();
      });
    } else {
      this.panel.reveal(undefined, true);
    }
    // 用户主动打开/切换时总是重绘, 只有索引变化触发的重绘才跳过相同内容
    this.lastPage = undefined;
    await this.render();
  }

  protected async render(): Promise<void> {
    const panel = this.panel;
    if (!panel) return;
    const revision = ++this.renderRevision;
    let html: string;
    try {
      html = await this.html(panel.webview);
    } catch (error) {
      html = `<!DOCTYPE html><html><body style="font:13px var(--vscode-font-family);padding:16px;color:var(--vscode-editor-foreground)"><h3>渲染失败</h3><pre>${escapeHtml(error instanceof Error ? (error.stack ?? error.message) : String(error))}</pre></body></html>`;
    }
    if (this.panel !== panel || revision !== this.renderRevision) return;
    const page = html.replace(/nonce(?:-|=")[A-Za-z0-9+/=_-]+/gu, "nonce");
    if (page === this.lastPage) return;
    this.lastPage = page;
    panel.webview.html = html;
  }

  protected post(message: unknown): void {
    void this.panel?.webview.postMessage(message);
  }

  public dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.subscription.dispose();
    this.panel?.dispose();
  }
}
