import * as vscode from "vscode";

import { buildUsageReport } from "../analysis/usage.js";
import { ViewPanel, type ViewSupport } from "./support.js";

export class CraftEngineUsageReport extends ViewPanel {
  public constructor(support: ViewSupport) {
    super(support, "craftengineYaml.usageReport", "占用分析", vscode.ViewColumn.Active);
  }

  public async show(): Promise<void> {
    await this.reveal();
  }

  protected html(webview: vscode.Webview): Promise<string> {
    const manager = this.support.manager;
    return Promise.resolve(
      this.support.page(webview, {
        title: "占用分析",
        data: buildUsageReport(manager.index, manager.vanilla?.blockStates),
        style: STYLE,
        body: BODY,
        script: SCRIPT,
      }),
    );
  }

  protected async onMessage(message: Record<string, unknown>): Promise<void> {
    if (message.type === "open" && typeof message.uri === "string")
      await this.support.reveal(message.uri, Number(message.offset) || 0);
  }
}

const STYLE = `
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:10px 0 4px}
.card{background:var(--vscode-sideBar-background,var(--vscode-editor-background));border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px 12px}
.card .n{font-size:22px;font-weight:600;line-height:1.2}
.tabs{display:flex;gap:4px;margin:14px 0 4px;border-bottom:1px solid var(--vscode-panel-border)}
.tabs button{border:0;border-radius:0;background:none;color:var(--vscode-descriptionForeground);padding:6px 12px;border-bottom:2px solid transparent}.tabs button:hover{color:var(--vscode-foreground);background:none}
.tabs button.on{color:var(--vscode-foreground);border-bottom-color:var(--vscode-focusBorder);font-weight:600}
section{display:none}section.on{display:block}
details{margin:6px 0;border:1px solid var(--vscode-widget-border,#8884);border-radius:6px;padding:4px 10px}
summary{cursor:pointer;padding:3px 0}
.bar{display:inline-block;vertical-align:middle;width:160px;height:8px;border-radius:4px;background:var(--vscode-widget-border,#8884);overflow:hidden}
.bar i{display:block;height:100%;background:var(--vscode-progressBar-background,#0a7)}
.bar i.hot{background:var(--vscode-editorWarning-foreground)}.bar i.full{background:var(--vscode-editorError-foreground)}
.chips a{display:inline-block;margin:1px 6px 1px 0}
td.num{font-family:var(--vscode-editor-font-family);white-space:nowrap}
.nowrap{white-space:nowrap}td.state{word-break:break-all;min-width:260px}
`;

const BODY = `
<header class="top"><div><strong>占用分析</strong><span class="meta">只统计已启用的包。点击任意 ID 跳到它的定义。</span></div></header>
<main class="shell single"><div class="viewport plain">
<div class="cards" id="cards"></div>
<div class="tabs" id="tabs"><button data-tab="cmd" class="on">custom-model-data</button><button data-tab="font">字符码位</button><button data-tab="block">方块状态</button></div>
<section id="cmd" class="on"></section><section id="font"></section><section id="block"></section>
</div></main>
`;

const SCRIPT = `
const sites=[];
function link(site,text){const i=sites.push(site)-1;return '<a class="mono" data-site="'+i+'">'+esc(text||site.id)+'</a>';}
function hex(n){return "U+"+n.toString(16).toUpperCase().padStart(4,"0");}
function bar(used,capacity){if(!capacity)return "";const ratio=Math.min(1,used/capacity);return '<span class="bar"><i class="'+(ratio>=1?"full":ratio>=0.8?"hot":"")+'" style="width:'+(ratio*100).toFixed(1)+'%"></i></span>';}
const md=DATA.modelData,fonts=DATA.fonts,bs=DATA.blockStates;
const fontConflicts=fonts.reduce((s,f)=>s+f.conflicts.length,0);
document.getElementById("cards").innerHTML=[
  ["显式 custom-model-data",md.explicit,md.conflicts?md.conflicts+" 处冲突":"没有冲突",md.conflicts],
  ["已占用的字符码位",fonts.reduce((s,f)=>s+f.used,0),fontConflicts?fontConflicts+" 处冲突":"没有冲突",fontConflicts],
  ["方块外观状态",bs.totalVisualStates,bs.conflicts.length?bs.conflicts.length+" 处冲突":"没有冲突",bs.conflicts.length],
].map(([t,n,d,bad])=>'<div class="card"><div class="muted">'+t+'</div><div class="n">'+n+'</div><div class="'+(bad?"error":"ok")+'">'+d+'</div></div>').join("");

// custom-model-data
(function(){let h='<p class="muted">显式写了 custom-model-data 的物品 '+md.explicit+' 个; 使用 item-model 的 '+md.itemModel+' 个; 交给 CraftEngine 自动分配的 '+md.automatic+' 个。同一材质下两个占用模型槽位的物品用了同一个数值才算冲突。</p>';
if(!md.materials.length)h+='<p class="muted">没有物品显式指定 custom-model-data。</p>';
for(const m of md.materials){h+='<details'+(m.conflicts?" open":"")+'><summary><span class="mono">'+esc(m.material)+'</span> · '+m.count+' 个物品 · 范围 '+m.min+' ~ '+m.max+' · 下一个空闲值 <b>'+m.firstFree+'</b>'+(m.conflicts?' · <span class="error">'+m.conflicts+' 处冲突</span>':"")+'</summary><table><tr><th style="width:110px">数值</th><th>物品</th></tr>'
 +m.values.map((v)=>'<tr><td class="num'+(v.conflict?" error":"")+'" title="'+(v.conflict?"多个物品占用了同一个数值":v.items.length>1?"其余物品不占用模型槽位, 是在复用同一个模型":"")+'">'+v.value+(v.conflict?" ⚠":v.items.length>1?" (复用)":"")+'</td><td class="chips">'+v.items.map((s)=>link(s)).join("")+'</td></tr>').join("")+'</table></details>';}
document.getElementById("cmd").innerHTML=h;})();

// 字符码位
(function(){let h='<p class="muted">按字体统计 bitmap 图片占用的字符。私有区 (U+E000 ~ U+F8FF) 共 6400 个码位; 同一字体里两张图片用了同一个码位时, 后加载的会覆盖先加载的。</p>';
if(!fonts.length)h+='<p class="muted">没有 bitmap 图片。</p>';
for(const f of fonts){h+='<details open><summary><span class="mono">'+esc(f.font)+'</span> · '+f.used+' 个码位'+(f.used?' · '+hex(f.min)+' ~ '+hex(f.max):"")+' · 私有区 '+f.privateUse+' / 6400 '+bar(f.privateUse,6400)+(f.conflicts.length?' · <span class="error">'+f.conflicts.length+' 处冲突</span>':"")+'</summary>';
 if(f.conflicts.length)h+='<table><tr><th style="width:110px">冲突码位</th><th>图片</th></tr>'+f.conflicts.map((c)=>'<tr><td class="num error">'+hex(c.codepoint)+' ⚠</td><td class="chips">'+c.images.map((s)=>link(s)).join("")+'</td></tr>').join("")+'</table>';
 h+='<table><tr><th style="width:190px">码位范围</th><th style="width:70px">数量</th><th>图片</th></tr>'+f.ranges.map((r)=>'<tr><td class="num">'+hex(r.start)+(r.end>r.start?" ~ "+hex(r.end):"")+'</td><td class="num">'+(r.end-r.start+1)+'</td><td>'+link(r.image)+'</td></tr>').join("")+'</table>';
 if(f.automatic.length)h+='<p class="muted chips">没有写码位、由 CraftEngine 自动分配的图片: '+f.automatic.map((s)=>link(s)).join("")+'</p>';
 h+='</details>';}
document.getElementById("font").innerHTML=h;})();

// 方块状态
(function(){let h='<p class="muted">auto_state 会从对应的原版方块里挑一个空闲状态。「上限」是这一组原版方块的状态总数 (按当前 Minecraft 数据计算), 实际可用数量还要扣掉 CraftEngine 配置里保留给原版的状态; 分组之间有重叠 (例如 solid 包含蘑菇方块与音符盒), 所以各行不能直接相加。</p>';
const used=bs.groups.filter((g)=>g.used>0),idle=bs.groups.filter((g)=>g.used===0);
h+='<table><tr><th>auto_state 分组</th><th>说明</th><th style="width:150px">已用 / 上限</th><th style="width:170px"></th><th>使用它的方块</th></tr>'
 +[...used,...idle].map((g)=>'<tr><td class="mono" title="'+esc((g.aliases.length?"别名: "+g.aliases.join(", ")+"\\n":"")+"原版方块: "+g.blocks.join(", "))+'">'+esc(g.group)+'</td><td class="muted nowrap">'+esc(g.note)+'</td><td class="num'+(g.capacity!==undefined&&g.used>g.capacity?" error":"")+'">'+g.used+' / '+(g.capacity===undefined?"?":g.capacity)+'</td><td>'+bar(g.used,g.capacity)+'</td><td class="chips">'+(g.users.length?g.users.slice(0,40).map((u)=>link(u,u.id+(u.count>1?" ×"+u.count:""))).join("")+(g.users.length>40?'<span class="muted">等 '+g.users.length+' 个</span>':""):'<span class="muted">—</span>')+'</td></tr>').join("")+'</table>';
h+='<h2>直接指定的原版状态</h2>';
if(!bs.exact.length)h+='<p class="muted">没有方块用 state 直接指定原版状态。</p>';
else h+='<table><tr><th>状态</th><th>方块</th></tr>'+bs.exact.map((e)=>'<tr><td class="mono state'+(e.users.length>1&&e.remodeled?" error":"")+'">'+esc(e.state)+(e.users.length>1?(e.remodeled?" ⚠ 多个方块占用且换了模型":" (共用原版外观)"):"")+'</td><td class="chips">'+e.users.map((s)=>link(s)).join("")+'</td></tr>').join("")+'</table>';
document.getElementById("block").innerHTML=h;})();

const state=vscode.getState()||{};
function tab(name){for(const b of document.querySelectorAll("#tabs button"))b.classList.toggle("on",b.dataset.tab===name);for(const s of document.querySelectorAll("section"))s.classList.toggle("on",s.id===name);vscode.setState({tab:name});}
if(state.tab)tab(state.tab);
document.getElementById("tabs").addEventListener("click",(e)=>{const b=e.target.closest("[data-tab]");if(b)tab(b.dataset.tab);});
document.body.addEventListener("click",(e)=>{const a=e.target.closest("[data-site]");if(!a)return;const s=sites[Number(a.dataset.site)];vscode.postMessage({type:"open",uri:s.uri,offset:s.offset});});
`;
