import * as vscode from "vscode";

import type { GenericResourceDefinition } from "../config/resource/model.js";
import { recipeView } from "../recipe/model.js";
import { makeIdentifier } from "../util/identifiers.js";
import { isUnknownArray } from "../util/records.js";
import { ViewPanel, type ViewSupport } from "./support.js";

interface CategoryPayload {
  readonly id: string;
  readonly name: string;
  readonly lore: readonly string[];
  readonly icon: string;
  readonly hidden: boolean;
  readonly priority: number;
  // "#分类 ID" 或物品 ID, 保持配置里的顺序
  readonly members: readonly string[];
  readonly uri: string;
  readonly offset: number;
  readonly problems: readonly string[];
}

interface ItemPayload {
  readonly id: string;
  readonly name: string;
  readonly material?: string;
  readonly custom: boolean;
  readonly uri?: string;
  readonly offset?: number;
  readonly recipes: number;
  readonly missing?: boolean;
}

export interface GalleryData {
  readonly categories: Readonly<Record<string, CategoryPayload>>;
  // 图鉴首页: 未隐藏的分类, 按 priority 再按 ID 排序 (与 CraftEngine 一致)
  readonly roots: readonly string[];
  readonly items: Readonly<Record<string, ItemPayload>>;
  readonly all: readonly string[];
  readonly uncategorized: readonly string[];
}

function field(raw: Readonly<Record<string, unknown>>, ...names: string[]): unknown {
  for (const name of names)
    for (const [key, value] of Object.entries(raw))
      if (key.replaceAll("-", "_") === name && value !== null && value !== undefined)
        return value;
  return undefined;
}

function truthy(value: unknown): boolean {
  return value === true || value === "true";
}

export class CraftEngineItemGallery extends ViewPanel {
  public constructor(support: ViewSupport) {
    super(support, "craftengineYaml.itemGallery", "物品图鉴", vscode.ViewColumn.Active);
  }

  public async show(): Promise<void> {
    await this.reveal();
  }

  public async data(): Promise<GalleryData> {
    const index = this.support.manager.index;
    const activeItems = index.items.filter((item) => item.source.pack.active);
    const customIds = [...new Set(activeItems.map((item) => item.id))];
    const recipeCounts = new Map<string, number>();
    for (const resource of index.genericResources) {
      if (resource.kind !== "recipe" || !resource.source.pack.active) continue;
      for (const id of recipeView(resource.id, resource.raw).result?.options ?? [])
        recipeCounts.set(id, (recipeCounts.get(id) ?? 0) + 1);
    }
    // 同一个 ID 后加载的分类覆盖先加载的
    const definitions = new Map<string, GenericResourceDefinition>();
    for (const resource of index.genericResources)
      if (resource.kind === "category" && resource.source.pack.active)
        definitions.set(resource.id, resource);
    const categories: Record<string, CategoryPayload> = {};
    const items: Record<string, ItemPayload> = {};
    const categorized = new Set<string>();
    const ensureItem = async (id: string, root?: string): Promise<void> => {
      if (items[id]) return;
      const summary = await this.support.itemSummary(id, root);
      const known =
        summary.custom || this.support.manager.vanilla?.itemsById.has(id) === true;
      items[id] = {
        id,
        name: summary.name,
        ...(summary.material ? { material: summary.material } : {}),
        custom: summary.custom,
        ...(summary.uri ? { uri: summary.uri, offset: summary.offset ?? 0 } : {}),
        recipes: recipeCounts.get(id) ?? 0,
        ...(known || this.support.manager.vanilla === undefined ? {} : { missing: true }),
      };
    };
    for (const [id, definition] of definitions) {
      const raw = definition.raw;
      const root = definition.source.pack.resourcesRoot;
      const problems: string[] = [];
      const listed = field(raw, "list");
      const rawMembers = truthy(field(raw, "all_items"))
        ? customIds
        : isUnknownArray(listed)
          ? listed.filter((entry): entry is string => typeof entry === "string")
          : [];
      const members: string[] = [];
      for (const member of rawMembers) {
        const text = member.trim();
        if (!text) continue;
        if (text.startsWith("#")) {
          const target = makeIdentifier(text.slice(1).toLowerCase(), definition.namespace);
          if (!definitions.has(target)) problems.push(`子分类 ${target} 不存在`);
          else members.push(`#${target}`);
        } else {
          const itemId = makeIdentifier(text.toLowerCase(), "minecraft");
          await ensureItem(itemId, root);
          if (items[itemId]?.missing) problems.push(`物品 ${itemId} 不存在`);
          categorized.add(itemId);
          members.push(itemId);
        }
      }
      const iconValue = field(raw, "icon");
      const icon = makeIdentifier(
        (typeof iconValue === "string" ? iconValue : "minecraft:stone").toLowerCase(),
        "minecraft",
      );
      const nameValue = field(raw, "name");
      const loreValue = field(raw, "lore");
      const lore: string[] = [];
      for (const line of isUnknownArray(loreValue) ? loreValue : [])
        lore.push(await this.support.plainText(line, root));
      categories[id] = {
        id,
        name:
          (typeof nameValue === "string"
            ? await this.support.plainText(nameValue, root)
            : "") || id,
        lore: lore.filter(Boolean),
        icon,
        hidden: truthy(field(raw, "hidden")),
        priority: Math.trunc(Number(field(raw, "priority") ?? 0)) || 0,
        members,
        uri: definition.source.uri,
        offset: definition.source.idRange.start,
        problems,
      };
    }
    for (const id of customIds) await ensureItem(id);
    const roots = Object.values(categories)
      .filter((category) => !category.hidden)
      .sort(
        (left, right) =>
          left.priority - right.priority ||
          left.id.toLowerCase().localeCompare(right.id.toLowerCase()),
      )
      .map((category) => category.id);
    return {
      categories,
      roots,
      items,
      all: [...customIds].sort(),
      uncategorized: customIds.filter((id) => !categorized.has(id)).sort(),
    };
  }

  protected async html(webview: vscode.Webview): Promise<string> {
    return this.support.page(webview, {
      title: "物品图鉴",
      data: await this.data(),
      style: STYLE + (await this.support.guiCss()),
      body: BODY,
      script: SCRIPT,
    });
  }

  protected async onMessage(message: Record<string, unknown>): Promise<void> {
    const uri = typeof message.uri === "string" ? message.uri : undefined;
    const offset = Number(message.offset) || 0;
    switch (message.type) {
      case "open":
        if (uri) await this.support.reveal(uri, offset);
        break;
      case "preview":
        if (uri) await vscode.commands.executeCommand("craftengineYaml.previewItem", { uri, offset });
        break;
      case "recipes":
        if (typeof message.id === "string")
          await vscode.commands.executeCommand("craftengineYaml.previewRecipe", {
            itemId: message.id,
          });
        break;
      case "copy":
        if (typeof message.id === "string") {
          await vscode.env.clipboard.writeText(message.id);
          void vscode.window.setStatusBarMessage(`已复制 ${message.id}`, 2000);
        }
        break;
      default:
    }
  }
}

const STYLE = `
.gallery-card{padding:10px 14px 16px;min-height:100%}
#crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:4px;font-size:14px;margin:6px 0}
#crumbs .sep{color:var(--vscode-descriptionForeground)}
#crumbs .here{font-weight:600}
#info{margin:2px 0 10px}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:8px}
.tile{display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 4px 6px;border:1px solid transparent;border-radius:6px;cursor:pointer;text-align:center;min-width:0}
.tile:hover{background:var(--vscode-list-hoverBackground)}
.tile.selected{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground);border-color:var(--vscode-focusBorder)}
.tile .mc-slot{cursor:pointer}
.tile.category .mc-slot{box-shadow:inset 0 0 0 36px rgba(72,96,200,.38)}
.tile .name{font-size:12px;line-height:1.25;max-width:100%;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all}
.tile .sub{font-size:10px;color:var(--vscode-descriptionForeground)}
.tile.missing .name{color:var(--vscode-editorError-foreground)}
.group{margin:16px 0 6px;font-weight:600;font-size:13px}
#detail{display:none;gap:12px;align-items:center;padding:8px 14px;background:var(--vscode-sideBar-background,var(--vscode-editor-background));border-top:1px solid var(--vscode-panel-border)}
#detail.show{display:flex}
#detail .text{flex:1;min-width:0}#detail .text div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#detail .actions{display:flex;gap:6px;flex-wrap:wrap}
#search{width:min(360px,50vw)}
`;

const BODY = `
<header class="top"><div><strong>物品图鉴</strong><span class="meta" id="count"></span></div><div class="actions"><button id="back" title="返回上一级 (Esc / 鼠标侧键)" hidden>← 上一级</button><input id="search" type="search" placeholder="搜索物品名或 ID (搜索全部物品)"></div></header>
<main class="shell single"><div class="view-stage"><div class="viewport"><div class="card-panel gallery-card">
<nav id="crumbs"></nav><div class="muted" id="info"></div>
<div id="content"></div></div></div>
<div id="detail"><div class="mc-slot"><img id="detail-icon" alt=""></div><div class="text"><div id="detail-name" style="font-weight:600"></div><div class="mono muted" id="detail-id"></div><div class="muted" id="detail-extra"></div></div><div class="actions" id="detail-actions"></div></div></div></main>
`;

const SCRIPT = `
const saved=vscode.getState()||{};
// path 是从首页一路点进来的分类 ID; "@all" 与 "@uncategorized" 是两个内置入口
let path=(saved.path||[]).filter((id)=>id.startsWith("@")||DATA.categories[id]);
let query=saved.query||"";let selected=null;
const content=document.getElementById("content");const search=document.getElementById("search");search.value=query;
function countItems(id,seen){seen=seen||new Set();if(seen.has(id))return 0;seen.add(id);const c=DATA.categories[id];if(!c)return 0;let n=0;for(const m of c.members)n+=m.startsWith("#")?countItems(m.slice(1),seen):1;return n;}
function categoryTile(id){const c=DATA.categories[id];return '<div class="tile category" data-category="'+esc(id)+'" title="'+esc(c.name+"\\n"+id+(c.lore.length?"\\n"+c.lore.join("\\n"):""))+'"><div class="mc-slot">'+iconTag(c.icon,"")+'</div><div class="name">'+esc(c.name)+'</div><div class="sub">'+countItems(id)+' 个物品'+(c.hidden?" · 隐藏":"")+'</div></div>';}
function pseudoTile(id,name,icon,count){return '<div class="tile category" data-category="'+id+'" title="'+esc(name)+'"><div class="mc-slot">'+iconTag(icon,"")+'</div><div class="name">'+esc(name)+'</div><div class="sub">'+count+' 个物品</div></div>';}
function itemTile(id){const it=DATA.items[id]||{id,name:id,custom:false,recipes:0,missing:true};return '<div class="tile item'+(it.missing?" missing":"")+(selected===id?" selected":"")+'" data-item="'+esc(id)+'" title="'+esc(it.name+"\\n"+id+(it.missing?"\\n这个物品不存在":""))+'"><div class="mc-slot">'+iconTag(id,"")+'</div><div class="name">'+esc(it.name)+'</div></div>';}
function tiles(html){return '<div class="tiles">'+html+'</div>';}
function render(){
  document.getElementById("back").hidden=!(query||path.length);
  const crumbs=document.getElementById("crumbs");const info=document.getElementById("info");
  let html="";let total=0;
  if(query){
    const q=query.toLowerCase();const hits=Object.values(DATA.items).filter((it)=>it.id.includes(q)||it.name.toLowerCase().includes(q));
    const cats=Object.values(DATA.categories).filter((c)=>c.id.includes(q)||c.name.toLowerCase().includes(q));
    crumbs.innerHTML='<a data-crumb="-1">图鉴</a><span class="sep">›</span><span class="here">搜索 "'+esc(query)+'"</span>';info.textContent="";
    if(cats.length)html+='<div class="group">分类</div>'+tiles(cats.map((c)=>categoryTile(c.id)).join(""));
    if(hits.length)html+='<div class="group">物品</div>'+tiles(hits.sort((a,b)=>Number(b.custom)-Number(a.custom)||a.id.localeCompare(b.id)).map((it)=>itemTile(it.id)).join(""));
    if(!html)html='<p class="muted">没有匹配的物品或分类</p>';total=hits.length;
  }else if(path.length===0){
    crumbs.innerHTML='<span class="here">图鉴</span>';
    info.textContent="";
    if(DATA.roots.length)html+=tiles(DATA.roots.map(categoryTile).join(""));
    else html+='<p class="muted">没有定义 categories</p>';
    html+='<div class="group">其他入口</div>'+tiles(pseudoTile("@all","全部自定义物品","minecraft:bookshelf",DATA.all.length)+pseudoTile("@uncategorized","未放进任何分类的物品","minecraft:chest",DATA.uncategorized.length));
    const hidden=Object.values(DATA.categories).filter((c)=>c.hidden&&!Object.values(DATA.categories).some((o)=>o.members.includes("#"+c.id)));
    if(hidden.length)html+='<div class="group">没有被任何分类引用的隐藏分类</div>'+tiles(hidden.map((c)=>categoryTile(c.id)).join(""));
    total=DATA.all.length;
  }else{
    const names=path.map((id)=>id==="@all"?"全部自定义物品":id==="@uncategorized"?"未分类物品":DATA.categories[id].name);
    crumbs.innerHTML='<a data-crumb="-1">图鉴</a>'+names.map((n,i)=>'<span class="sep">›</span>'+(i===names.length-1?'<span class="here">'+esc(n)+'</span>':'<a data-crumb="'+i+'">'+esc(n)+'</a>')).join("");
    const current=path[path.length-1];
    if(current.startsWith("@")){const ids=current==="@all"?DATA.all:DATA.uncategorized;info.textContent="";html=ids.length?tiles(ids.map(itemTile).join("")):'<p class="muted">没有物品</p>';total=ids.length;}
    else{const c=DATA.categories[current];
      info.innerHTML='<span class="mono">'+esc(c.id)+'</span> · <a data-open-category="'+esc(c.id)+'">打开定义</a>'+(c.lore.length?' · '+esc(c.lore.join(" / ")):"")+(c.problems.length?'<br><span class="warn">'+c.problems.map(esc).join("; ")+'</span>':"");
      html=c.members.length?tiles(c.members.map((m)=>m.startsWith("#")?categoryTile(m.slice(1)):itemTile(m)).join("")):'<p class="muted">这个分类是空的</p>';total=countItems(current);}
  }
  content.innerHTML=html;document.getElementById("count").textContent=total+" 个物品";watchIcons(content);
  vscode.setState({path,query});
}
function select(id){
  selected=id;for(const el of content.querySelectorAll(".tile.item"))el.classList.toggle("selected",el.dataset.item===id);
  const detail=document.getElementById("detail");if(!id){detail.classList.remove("show");return;}
  const it=DATA.items[id]||{id,name:id,custom:false,recipes:0,missing:true};
  const icon=document.getElementById("detail-icon");icon.removeAttribute("src");const known=__icons.get(id);if(known)icon.src=known;
  document.getElementById("detail-name").textContent=it.name;document.getElementById("detail-id").textContent=it.id;
  document.getElementById("detail-extra").textContent=it.missing?"这个物品不存在":it.custom?"自定义物品 · 材质 "+(it.material||"?")+(it.recipes?" · "+it.recipes+" 个合成配方":""):"原版物品"+(it.recipes?" · "+it.recipes+" 个合成配方":"");
  const actions=[];if(it.uri){actions.push('<button class="primary" data-act="open">打开定义</button>','<button data-act="preview">预览物品</button>');}
  actions.push('<button data-act="recipes">查看配方</button>','<button data-act="copy">复制 ID</button>');
  document.getElementById("detail-actions").innerHTML=actions.join("");detail.classList.add("show");
}
content.addEventListener("click",(event)=>{
  const cat=event.target.closest("[data-category]");if(cat){if(query){query="";search.value="";path=[];}path.push(cat.dataset.category);select(null);render();document.querySelector(".viewport").scrollTo(0,0);return;}
  const item=event.target.closest("[data-item]");if(item)select(item.dataset.item);
});
content.addEventListener("dblclick",(event)=>{const item=event.target.closest("[data-item]");if(!item)return;const it=DATA.items[item.dataset.item];if(it&&it.uri)vscode.postMessage({type:"open",uri:it.uri,offset:it.offset});});
document.getElementById("crumbs").addEventListener("click",(event)=>{const a=event.target.closest("[data-crumb]");if(!a)return;query="";search.value="";path=path.slice(0,Number(a.dataset.crumb)+1);select(null);render();document.querySelector(".viewport").scrollTo(0,0);});
document.getElementById("info").addEventListener("click",(event)=>{const a=event.target.closest("[data-open-category]");if(!a)return;const c=DATA.categories[a.dataset.openCategory];vscode.postMessage({type:"open",uri:c.uri,offset:c.offset});});
document.getElementById("detail-actions").addEventListener("click",(event)=>{const b=event.target.closest("[data-act]");if(!b||!selected)return;const it=DATA.items[selected]||{id:selected};vscode.postMessage({type:b.dataset.act,id:it.id,uri:it.uri,offset:it.offset});});
search.addEventListener("input",()=>{query=search.value.trim();select(null);render();});
function goBack(){if(query){query="";search.value="";}else if(path.length){path.pop();}else return;select(null);render();document.querySelector(".viewport").scrollTo(0,0);}
document.getElementById("back").addEventListener("click",goBack);
window.addEventListener("mouseup",(event)=>{if(event.button===3){event.preventDefault();goBack();}});
window.addEventListener("keydown",(event)=>{if(event.key==="Escape"){if(selected)select(null);else if(query){query="";search.value="";render();}else if(path.length){path.pop();render();}}if(event.key==="Backspace"&&document.activeElement!==search&&path.length&&!query){path.pop();select(null);render();}});
window.addEventListener("message",(event)=>{if(event.data&&event.data.type==="icons"&&selected){const url=event.data.icons[selected];if(url)document.getElementById("detail-icon").src=url;}});
render();
`;
