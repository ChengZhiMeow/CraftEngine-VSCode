import * as path from "node:path";

import * as vscode from "vscode";

import type { GenericResourceDefinition } from "../config/resource/model.js";
import {
  recipeProduces,
  recipeUses,
  recipeView,
  type RecipeSlot,
  type RecipeView,
} from "../recipe/model.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isRecord, isUnknownArray } from "../util/records.js";
import { ViewPanel, type ViewSupport } from "./support.js";

interface SlotOption {
  readonly id: string;
  readonly name: string;
  readonly tag?: string;
  readonly guessed?: boolean;
  readonly uri?: string;
  readonly offset?: number;
}

interface SlotPayload {
  readonly options: readonly SlotOption[];
  readonly count?: number;
  readonly label?: string;
}

interface RecipePayload extends Omit<RecipeView, "grid" | "inputs" | "result"> {
  readonly grid?: readonly (SlotPayload | null)[];
  readonly inputs?: readonly SlotPayload[];
  readonly result?: SlotPayload;
  readonly uri: string;
  readonly offset: number;
  readonly file: string;
  readonly active: boolean;
  readonly relation?: "produces" | "uses";
}

type Target =
  | { readonly mode: "document"; readonly uri: string; readonly offset?: number }
  | { readonly mode: "item"; readonly itemId: string };

export function recipesAt(
  recipes: readonly GenericResourceDefinition[],
  uri: string,
  offset: number,
): GenericResourceDefinition | undefined {
  return recipes.find(
    (recipe) =>
      recipe.kind === "recipe" &&
      recipe.source.uri === uri &&
      offset >= Math.min(recipe.source.idRange.start, recipe.source.entryRange.start) &&
      offset <= recipe.source.entryRange.end,
  );
}

export class CraftEngineRecipePanel extends ViewPanel {
  private target: Target | undefined;

  public constructor(support: ViewSupport) {
    super(support, "craftengineYaml.recipePreview", "配方预览");
  }

  public async show(argument?: {
    readonly uri?: string;
    readonly offset?: number;
    readonly itemId?: string;
  }): Promise<void> {
    if (argument?.itemId) {
      this.target = { mode: "item", itemId: makeIdentifier(argument.itemId.toLowerCase(), "minecraft") };
    } else if (argument?.uri) {
      this.target = {
        mode: "document",
        uri: argument.uri,
        ...(argument.offset === undefined ? {} : { offset: argument.offset }),
      };
    } else {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage("先打开一个包含 recipes 的配置文件");
        return;
      }
      this.target = {
        mode: "document",
        uri: editor.document.uri.toString(),
        offset: editor.document.offsetAt(editor.selection.active),
      };
    }
    await this.reveal();
  }

  private recipes(): readonly GenericResourceDefinition[] {
    return this.support.manager.index.genericResources.filter(
      (resource) => resource.kind === "recipe",
    );
  }

  private tagMembers(tag: string): { readonly ids: string[]; readonly guessed: boolean } {
    const index = this.support.manager.index;
    const wanted = tag.slice(1);
    const custom = index.items
      .filter((item) => {
        if (!item.source.pack.active) return false;
        const settings = isRecord(item.raw.settings) ? item.raw.settings : undefined;
        const tags = settings?.tags;
        return (
          isUnknownArray(tags) &&
          tags.some(
            (entry) =>
              typeof entry === "string" &&
              makeIdentifier(entry.replace(/^#/u, "").toLowerCase(), "minecraft") === wanted,
          )
        );
      })
      .map((item) => item.id);
    if (!wanted.startsWith("minecraft:")) return { ids: custom.slice(0, 12), guessed: false };
    // 没有原版标签数据, 按命名习惯挑几个代表物品做示意 (planks → *_planks, logs → *_log)
    const name = wanted.slice("minecraft:".length).split("/").pop() ?? "";
    const singular = name.endsWith("s") ? name.slice(0, -1) : name;
    const vanilla = (this.support.manager.vanilla?.items ?? [])
      .map((item) => item.id)
      .filter((id) => {
        const short = id.slice(id.indexOf(":") + 1);
        return (
          short === name ||
          short === singular ||
          short.endsWith(`_${name}`) ||
          short.endsWith(`_${singular}`)
        );
      })
      .slice(0, 10);
    return { ids: [...custom, ...vanilla].slice(0, 12), guessed: vanilla.length > 0 };
  }

  private async slot(slot: RecipeSlot | null | undefined, root: string): Promise<SlotPayload | null> {
    if (!slot) return null;
    const options: SlotOption[] = [];
    for (const option of slot.options) {
      if (option.startsWith("#")) {
        const members = this.tagMembers(option);
        if (members.ids.length === 0)
          options.push({ id: "minecraft:barrier", name: option, tag: option });
        for (const id of members.ids) {
          const summary = await this.support.itemSummary(id, root);
          options.push({
            id: summary.id,
            name: summary.name,
            tag: option,
            guessed: members.guessed,
            ...(summary.uri ? { uri: summary.uri, offset: summary.offset ?? 0 } : {}),
          });
        }
      } else {
        const summary = await this.support.itemSummary(option, root);
        options.push({
          id: summary.id,
          name: summary.name,
          ...(summary.uri ? { uri: summary.uri, offset: summary.offset ?? 0 } : {}),
        });
      }
    }
    return {
      options,
      ...(slot.count === undefined ? {} : { count: slot.count }),
      ...(slot.label ? { label: slot.label } : {}),
    };
  }

  private async payload(
    recipe: GenericResourceDefinition,
    relation?: "produces" | "uses",
  ): Promise<RecipePayload> {
    const view = recipeView(recipe.id, recipe.raw);
    const root = recipe.source.pack.resourcesRoot;
    const { grid, inputs, result, ...rest } = view;
    const resolvedResult = await this.slot(result, root);
    return {
      ...rest,
      ...(grid
        ? { grid: await Promise.all(grid.map((entry) => this.slot(entry, root))) }
        : {}),
      ...(inputs
        ? {
            inputs: (await Promise.all(inputs.map((entry) => this.slot(entry, root)))).map(
              (entry) => entry ?? { options: [] },
            ),
          }
        : {}),
      ...(resolvedResult ? { result: resolvedResult } : {}),
      uri: recipe.source.uri,
      offset: recipe.source.idRange.start,
      file: path.basename(vscode.Uri.parse(recipe.source.uri).fsPath),
      active: recipe.source.pack.active,
      ...(relation ? { relation } : {}),
    };
  }

  public async data(): Promise<{
    readonly title: string;
    readonly subtitle: string;
    readonly focus: number;
    readonly recipes: readonly RecipePayload[];
  }> {
    const target = this.target;
    const all = this.recipes();
    if (!target) return { title: "配方预览", subtitle: "", focus: -1, recipes: [] };
    if (target.mode === "item") {
      const produced: RecipePayload[] = [];
      const used: RecipePayload[] = [];
      for (const recipe of all) {
        const view = recipeView(recipe.id, recipe.raw);
        if (recipeProduces(view, target.itemId))
          produced.push(await this.payload(recipe, "produces"));
        else if (recipeUses(view, target.itemId))
          used.push(await this.payload(recipe, "uses"));
      }
      const summary = await this.support.itemSummary(target.itemId);
      return {
        title: `${summary.name} 的配方`,
        subtitle: `${target.itemId} · 合成它的配方 ${produced.length} 个, 用到它的配方 ${used.length} 个`,
        focus: -1,
        recipes: [...produced, ...used],
      };
    }
    const inDocument = all
      .filter((recipe) => recipe.source.uri === target.uri)
      .sort((left, right) => left.source.idRange.start - right.source.idRange.start);
    const focused =
      target.offset === undefined ? undefined : recipesAt(inDocument, target.uri, target.offset);
    return {
      title: "配方预览",
      subtitle: `${path.basename(vscode.Uri.parse(target.uri).fsPath)} · ${inDocument.length} 个配方`,
      focus: focused ? inDocument.indexOf(focused) : -1,
      recipes: await Promise.all(inDocument.map((recipe) => this.payload(recipe))),
    };
  }

  protected async html(webview: vscode.Webview): Promise<string> {
    const data = await this.data();
    this.setTitle(data.title);
    return this.support.page(webview, {
      title: data.title,
      data,
      style: STYLE,
      body: `<h1 id="title"></h1><div class="muted" id="subtitle"></div><div id="list"></div>`,
      script: SCRIPT,
    });
  }

  protected async onMessage(message: Record<string, unknown>): Promise<void> {
    if (message.type === "open" && typeof message.uri === "string")
      await this.support.reveal(message.uri, Number(message.offset) || 0);
    if (message.type === "item" && typeof message.id === "string")
      await this.show({ itemId: message.id });
  }
}

const STYLE = `
.recipe{margin:14px 0;padding:10px 12px;border:1px solid var(--vscode-widget-border,#8884);border-radius:6px}
.recipe.focus{border-color:var(--vscode-focusBorder);box-shadow:0 0 0 1px var(--vscode-focusBorder)}
.recipe header{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;margin-bottom:8px}
.recipe header .id{font-family:var(--vscode-editor-font-family);font-weight:600}
.stage{display:flex;align-items:center;gap:14px}
.grid3{display:grid;grid-template-columns:repeat(3,36px);grid-auto-rows:36px}
.arrow{font-size:26px;color:#6b6b6b;line-height:1}
.col{display:flex;flex-direction:column;align-items:center;gap:4px}
.row{display:flex;align-items:center;gap:6px}
.caption{font-size:11px;color:#555}
.flame{font-size:18px}
.big{width:52px;height:52px}
.names{margin-top:8px;font-size:12px}
.names span{display:inline-block;margin-right:12px}
.section{margin:18px 0 0;font-weight:600}
`;

const SCRIPT = `
const slots=[];
function slotHtml(slot,extra){
  if(!slot||!slot.options||slot.options.length===0){return '<div class="mc-slot '+(extra||"")+'" title="'+esc(slot&&slot.label?slot.label+"(未填写)":"")+'">'+(slot&&slot.label?'<span class="caption">'+esc(slot.label)+'</span>':"")+'</div>';}
  const index=slots.push(slot)-1;const first=slot.options[0];
  return '<div class="mc-slot link '+(extra||"")+'" data-slot="'+index+'" title="'+esc(tip(slot,0))+'">'+iconTag(first.id,"")+(first.tag?'<span class="tag">#</span>':"")+(slot.count>1?'<span class="count">'+slot.count+'</span>':"")+'</div>';
}
function tip(slot,i){const o=slot.options[i];return (slot.label?slot.label+": ":"")+o.name+"\\n"+(o.tag?o.tag+(o.guessed?" (成员为按名称推测的示意)":"")+"\\n":"")+o.id+(slot.options.length>1&&!o.tag?"\\n(可用 "+slot.options.length+" 种材料之一)":"");}
function stage(r){
  const result=slotHtml(r.result,"big");
  if(r.layout==="crafting")return '<div class="grid3">'+r.grid.map((s)=>s?slotHtml(s):'<div class="mc-slot"></div>').join("")+'</div><div class="arrow">➜</div>'+result;
  if(r.layout==="cooking")return '<div class="col">'+slotHtml(r.inputs[0])+'<span class="flame">🔥</span><div class="mc-slot"></div></div><div class="arrow">➜</div>'+result;
  if(r.layout==="stonecutting")return slotHtml(r.inputs[0])+'<div class="arrow">➜</div>'+result;
  if(r.layout==="smithing")return '<div class="row">'+r.inputs.map((s)=>'<div class="col">'+slotHtml(s)+'<span class="caption">'+esc(s.label||"")+'</span></div>').join("")+'</div><div class="arrow">➜</div>'+result;
  if(r.layout==="brewing")return '<div class="col">'+slotHtml(r.inputs[0])+'<span class="caption">材料</span><span class="arrow" style="font-size:18px">⬇</span>'+slotHtml(r.inputs[1])+'<span class="caption">药水</span></div><div class="arrow">➜</div>'+result;
  return '<span class="caption">这个类型没有图形预览</span>'+(r.result?'<div class="arrow">➜</div>'+result:"");
}
function names(r){
  const seen=new Map();const add=(s)=>{if(!s)return;for(const o of s.options){const key=o.tag||o.id;if(!seen.has(key))seen.set(key,o.tag?o.tag:o.name+" ("+o.id+")");}};
  (r.grid||[]).forEach(add);(r.inputs||[]).forEach(add);
  return [...seen.values()].map((v)=>'<span>'+esc(v)+'</span>').join("");
}
function card(r,i){
  return '<div class="recipe'+(i===DATA.focus?" focus":"")+'" id="recipe-'+i+'"><header><a class="id" data-open="'+i+'">'+esc(r.id)+'</a><span class="badge">'+esc(r.station)+'</span>'+(r.shapeless?'<span class="badge" title="材料摆放位置不影响合成">无序</span>':"")+(r.active?"":'<span class="warn">所在的包未启用</span>')+'<span class="muted">'+esc(r.file)+'</span>'+r.details.map((d)=>'<span class="muted">'+esc(d)+'</span>').join("")+'</header>'
  +'<div class="mc-panel"><div class="stage">'+stage(r)+'</div></div>'
  +(r.problems.length?'<div class="warn" style="margin-top:6px">'+r.problems.map(esc).join("; ")+'</div>':"")
  +'<div class="names muted">'+names(r)+'</div></div>';
}
document.getElementById("title").textContent=DATA.title;document.getElementById("subtitle").textContent=DATA.subtitle;
const list=document.getElementById("list");
if(DATA.recipes.length===0){list.innerHTML='<p class="muted">这里没有可预览的配方。把光标放进 recipes 下的某个配方里再试, 或在物品图鉴里选一个物品查看它的配方。</p>';}
else{let html="";let last="";DATA.recipes.forEach((r,i)=>{if(r.relation&&r.relation!==last){last=r.relation;html+='<div class="section">'+(r.relation==="produces"?"合成它的配方":"用到它的配方")+'</div>';}html+=card(r,i);});list.innerHTML=html;}
watchIcons();
list.addEventListener("click",(event)=>{
  const open=event.target.closest("[data-open]");if(open){const r=DATA.recipes[Number(open.dataset.open)];vscode.postMessage({type:"open",uri:r.uri,offset:r.offset});return;}
  const el=event.target.closest("[data-slot]");if(!el)return;const slot=slots[Number(el.dataset.slot)];const o=slot.options[Number(el.dataset.shown||0)];
  if(event.ctrlKey||event.metaKey){if(o.uri)vscode.postMessage({type:"open",uri:o.uri,offset:o.offset});}else vscode.postMessage({type:"item",id:o.id});
});
// 多选一的材料每秒轮换一次
setInterval(()=>{for(const el of document.querySelectorAll("[data-slot]")){const slot=slots[Number(el.dataset.slot)];if(slot.options.length<2)continue;const next=(Number(el.dataset.shown||0)+1)%slot.options.length;el.dataset.shown=String(next);el.title=tip(slot,next);const img=el.querySelector("img");img.removeAttribute("src");img.dataset.icon=slot.options[next].id;delete img.dataset.watched;const known=__icons.get(img.dataset.icon);if(known)img.src=known;else watchIcons(el);}},1200);
const focus=document.getElementById("recipe-"+DATA.focus);if(focus)focus.scrollIntoView({block:"center"});
`;
