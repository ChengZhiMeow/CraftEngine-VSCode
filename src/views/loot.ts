import * as path from "node:path";

import * as vscode from "vscode";

import {
  describeLoot,
  simulateLoot,
  type LootSimulationOptions,
} from "../loot/simulator.js";
import { isRecord } from "../util/records.js";
import type { WorkspaceIndex } from "../workspace/model.js";
import { ViewPanel, type ViewSupport } from "./support.js";

export interface LootSource {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly uri: string;
  // 行内按钮与跳转落在这里 (loot 键或条目 ID)
  readonly offset: number;
  readonly start: number;
  readonly end: number;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly resourcesRoot: string;
  readonly active: boolean;
}

const sourceCache = new WeakMap<WorkspaceIndex, readonly LootSource[]>();

// 独立的战利品表, 加上方块与家具里内联的 loot
export function lootSources(index: WorkspaceIndex): readonly LootSource[] {
  const cached = sourceCache.get(index);
  if (cached) return cached;
  const sources: LootSource[] = [];
  for (const table of index.lootTables)
    sources.push({
      key: `loot:${table.id}`,
      id: table.id,
      label: `战利品表 ${table.id}`,
      uri: table.source.uri,
      offset: table.source.idRange.start,
      start: Math.min(table.source.idRange.start, table.source.entryRange.start),
      end: table.source.entryRange.end,
      raw: table.raw,
      resourcesRoot: table.source.pack.resourcesRoot,
      active: table.source.pack.active,
    });
  for (const [kind, label, definitions] of [
    ["block", "方块", index.blocks],
    ["furniture", "家具", index.furniture],
  ] as const)
    for (const definition of definitions) {
      const loot = definition.raw.loot;
      if (!isRecord(loot)) continue;
      const source = definition.source;
      sources.push({
        key: `${kind}:${definition.id}`,
        id: definition.id,
        label: `${label} ${definition.id} 的掉落`,
        uri: source.uri,
        offset: source.fieldKeyRanges.get("loot")?.start ?? source.idRange.start,
        start: Math.min(source.idRange.start, source.entryRange.start),
        end: source.entryRange.end,
        raw: loot,
        resourcesRoot: source.pack.resourcesRoot,
        active: source.pack.active,
      });
    }
  sourceCache.set(index, sources);
  return sources;
}

export function lootAt(
  sources: readonly LootSource[],
  uri: string,
  offset: number,
): LootSource | undefined {
  return sources
    .filter((source) => source.uri === uri && offset >= source.start && offset <= source.end)
    .sort((left, right) => left.end - left.start - (right.end - right.start))[0];
}

export class CraftEngineLootSimulator extends ViewPanel {
  private target: { readonly key: string; readonly uri: string } | undefined;

  public constructor(support: ViewSupport) {
    super(support, "craftengineYaml.lootSimulator", "战利品模拟");
  }

  public async show(argument?: {
    readonly uri?: string;
    readonly offset?: number;
    readonly key?: string;
  }): Promise<void> {
    const sources = lootSources(this.support.manager.index);
    let source: LootSource | undefined;
    if (argument?.key)
      source =
        sources.find((entry) => entry.key === argument.key && entry.uri === argument.uri) ??
        sources.find((entry) => entry.key === argument.key);
    if (!source && argument?.uri !== undefined && argument.offset !== undefined)
      source = lootAt(sources, argument.uri, argument.offset);
    const editor = vscode.window.activeTextEditor;
    if (!source && !argument && editor)
      source = lootAt(
        sources,
        editor.document.uri.toString(),
        editor.document.offsetAt(editor.selection.active),
      );
    if (!source) {
      const uri = editor?.document.uri.toString();
      const inDocument = sources.filter((entry) => entry.uri === uri);
      const candidates = inDocument.length > 0 ? inDocument : sources;
      if (candidates.length === 0) {
        void vscode.window.showWarningMessage("工作区里没有可模拟的战利品表或方块掉落");
        return;
      }
      const picked = await vscode.window.showQuickPick(
        candidates.map((entry) => ({
          label: entry.label,
          description: path.basename(vscode.Uri.parse(entry.uri).fsPath),
          entry,
        })),
        { title: "选择要模拟的掉落", matchOnDescription: true },
      );
      source = picked?.entry;
    }
    if (!source) return;
    this.target = { key: source.key, uri: source.uri };
    await this.reveal();
  }

  private table(): LootSource | undefined {
    const target = this.target;
    if (!target) return undefined;
    const sources = lootSources(this.support.manager.index);
    return (
      sources.find((entry) => entry.key === target.key && entry.uri === target.uri) ??
      sources.find((entry) => entry.key === target.key)
    );
  }

  protected override resourcesRoot(): string | undefined {
    return this.table()?.resourcesRoot;
  }

  protected html(webview: vscode.Webview): Promise<string> {
    const table = this.table();
    const title = table ? `战利品模拟 · ${table.id}` : "战利品模拟";
    this.setTitle(title);
    return Promise.resolve(
      this.support.page(webview, {
        title,
        data: table
          ? {
              id: table.key,
              label: table.label,
              uri: table.uri,
              offset: table.offset,
              file: path.basename(vscode.Uri.parse(table.uri).fsPath),
              description: describeLoot(table.raw),
            }
          : null,
        style: STYLE,
        body: BODY,
        script: SCRIPT,
      }),
    );
  }

  public async simulate(options: LootSimulationOptions): Promise<unknown> {
    const table = this.table();
    if (!table) return { type: "result", error: "战利品表已经不存在了" };
    const tables = this.support.manager.index.lootTables;
    const started = Date.now();
    const result = simulateLoot(table.raw, options, Math.random, (id) =>
      tables.find((entry) => entry.id === id && entry.source.pack.active)?.raw,
    );
    const root = table.resourcesRoot;
    const drops = await Promise.all(
      result.drops.map(async (drop) => {
        const summary =
          drop.kind === "exp" || !drop.id.includes(":")
            ? undefined
            : await this.support.itemSummary(drop.id, root);
        return {
          ...drop,
          name: drop.kind === "exp" ? "经验值" : (summary?.name ?? drop.id),
          icon: drop.kind === "exp" ? "minecraft:experience_bottle" : drop.id,
          ...(summary?.uri ? { uri: summary.uri, offset: summary.offset ?? 0 } : {}),
        };
      }),
    );
    return { type: "result", ...result, drops, elapsed: Date.now() - started };
  }

  protected async onMessage(message: Record<string, unknown>): Promise<void> {
    if (message.type === "open" && typeof message.uri === "string") {
      await this.support.reveal(message.uri, Number(message.offset) || 0);
      return;
    }
    if (message.type !== "run") return;
    const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
    const radius = Number(message.explosionRadius);
    this.post(
      await this.simulate({
        iterations: Number(message.iterations) || 10_000,
        luck: Number(message.luck) || 0,
        unknownConditionsPass: message.unknownConditionsPass !== false,
        enchantments: Object.fromEntries(
          Object.entries(record(message.enchantments)).map(([id, level]) => [
            id,
            Math.max(0, Math.trunc(Number(level)) || 0),
          ]),
        ),
        blockProperties: Object.fromEntries(
          Object.entries(record(message.blockProperties)).flatMap(([name, value]) =>
            typeof value === "string" && value !== "" ? [[name, value]] : [],
          ),
        ),
        ...(Number.isFinite(radius) && radius > 0 ? { explosionRadius: radius } : {}),
      }),
    );
  }
}

const STYLE = `
.form{display:grid;grid-template-columns:1fr;gap:6px;margin-bottom:14px}
.form label{margin-top:5px;color:var(--vscode-descriptionForeground);font-size:12px}
.form label:first-child{margin-top:0}
.form select,.form input{width:100%}
.result-card{display:inline-block;min-width:min(100%,520px);max-width:100%;padding:12px 14px}
.pct{display:inline-block;vertical-align:middle;width:140px;height:8px;border-radius:4px;background:var(--vscode-widget-border,#8884);overflow:hidden;margin-right:8px}
.pct i{display:block;height:100%;background:var(--vscode-progressBar-background,#0a7)}
td.num{font-family:var(--vscode-editor-font-family);white-space:nowrap}
#notes{margin-top:10px}
`;

const BODY = `
<header class="top"><div><strong id="title">战利品模拟</strong><span class="meta" id="subtitle"></span></div></header>
<main class="shell"><aside><h3>模拟条件</h3><div class="form" id="form"></div><button class="primary wide-button" id="run">开始模拟</button></aside>
<div class="view-stage"><div class="viewport"><div class="card-panel result-card"><div id="result"><div class="muted">设置好条件后点击“开始模拟”。</div></div><div id="notes"></div></div></div>
<div class="status-bar"><span id="status"></span></div></div></main>
`;

const SCRIPT = `
const form=document.getElementById("form");
if(!DATA){document.getElementById("subtitle").textContent="战利品表已经不存在了";document.getElementById("run").disabled=true;}
else{
  const d=DATA.description;const saved=(vscode.getState()||{})[DATA.id]||{};
  document.getElementById("title").innerHTML='战利品模拟 · <a id="open">'+esc(DATA.label)+'</a>';
  document.getElementById("subtitle").textContent=DATA.file+" · "+d.pools+" 个随机池";
  const short=(id)=>id.replace(/^minecraft:/,"");
  let h='<label>模拟次数</label><select id="iterations">'+[1000,10000,100000,1000000].map((n)=>'<option value="'+n+'"'+(n===(saved.iterations||10000)?" selected":"")+'>'+n.toLocaleString()+'</option>').join("")+'</select>';
  const enchants=[...new Set([...d.enchantments])];
  for(const id of enchants)h+='<label title="'+esc(id)+'">附魔 '+esc(short(id))+' 等级</label><input type="number" min="0" max="255" data-enchant="'+esc(id)+'" value="'+((saved.enchantments||{})[id]||0)+'">';
  for(const [name,values] of Object.entries(d.blockProperties))h+='<label>方块属性 '+esc(name)+'</label><select data-prop="'+esc(name)+'"><option value="">(其他值)</option>'+values.map((v)=>'<option'+(((saved.blockProperties||{})[name])===v?" selected":"")+'>'+esc(v)+'</option>').join("")+'</select>';
  if(d.usesExplosion)h+='<label title="填 0 表示不是爆炸破坏">爆炸半径 (0 = 非爆炸)</label><input type="number" min="0" step="0.5" id="radius" value="'+(saved.explosionRadius||0)+'">';
  if(d.usesLuck)h+='<label>幸运值 (luck)</label><input type="number" step="0.5" id="luck" value="'+(saved.luck||0)+'">';
  h+='<label title="权限、距离、玩家状态之类在编辑器里无法判断的条件">无法判定的条件</label><select id="unknown"><option value="1">当作通过</option><option value="0"'+(saved.unknownConditionsPass===false?" selected":"")+'>当作不通过</option></select>';
  form.innerHTML=h;
  document.getElementById("open").addEventListener("click",()=>vscode.postMessage({type:"open",uri:DATA.uri,offset:DATA.offset}));
  function options(){const o={type:"run",iterations:Number(document.getElementById("iterations").value),enchantments:{},blockProperties:{},unknownConditionsPass:document.getElementById("unknown").value==="1",luck:Number((document.getElementById("luck")||{}).value||0),explosionRadius:Number((document.getElementById("radius")||{}).value||0)};
    for(const el of form.querySelectorAll("[data-enchant]"))o.enchantments[el.dataset.enchant]=Number(el.value)||0;
    for(const el of form.querySelectorAll("[data-prop]"))o.blockProperties[el.dataset.prop]=el.value;return o;}
  function run(){const o=options();const all=vscode.getState()||{};all[DATA.id]=o;vscode.setState(all);document.getElementById("status").textContent="模拟中…";document.getElementById("run").disabled=true;vscode.postMessage(o);}
  document.getElementById("run").addEventListener("click",run);
  form.addEventListener("change",run);
  window.addEventListener("message",(event)=>{const m=event.data;if(!m||m.type!=="result")return;document.getElementById("run").disabled=false;
    if(m.error){document.getElementById("status").textContent=m.error;return;}
    document.getElementById("status").textContent="模拟 "+m.iterations.toLocaleString()+" 次, 用时 "+m.elapsed+" ms";
    const fmt=(n)=>n>=100?n.toFixed(0):n>=10?n.toFixed(1):n>=1?n.toFixed(2):n.toFixed(3);
    let t='<table><tr><th style="width:44px"></th><th>掉落物</th><th style="width:240px">掉落概率</th><th>平均每次</th><th>掉落时平均</th><th>单次范围</th></tr>';
    for(const x of m.drops){const p=x.hits/m.iterations;t+='<tr><td>'+iconTag(x.icon)+'</td><td>'+esc(x.name)+(x.kind==="furniture-item"?' <span class="badge">家具物品</span>':"")+'<br>'+(x.uri?'<a class="mono" data-uri="'+esc(x.uri)+'" data-offset="'+x.offset+'">'+esc(x.id)+'</a>':'<span class="mono muted">'+esc(x.kind==="exp"?"exp":x.id)+'</span>')+'</td><td class="num"><span class="pct"><i style="width:'+(p*100).toFixed(1)+'%"></i></span>'+(p*100).toFixed(p<0.01&&p>0?3:2)+'%</td><td class="num">'+fmt(x.total/m.iterations)+'</td><td class="num">'+fmt(x.total/x.hits)+'</td><td class="num">'+x.min+' ~ '+x.max+'</td></tr>';}
    t+='</table>';
    if(!m.drops.length)t='<p class="muted">在当前条件下什么都不会掉落。</p>';
    else t+='<p class="muted">什么都没掉的次数: '+m.empty.toLocaleString()+' ('+(m.empty/m.iterations*100).toFixed(2)+'%)</p>';
    document.getElementById("result").innerHTML=t;watchIcons();
    document.getElementById("notes").innerHTML=m.notes.length?'<div class="warn">以下内容没有参与模拟, 结果可能与游戏内有出入:</div><ul>'+m.notes.map((n)=>'<li>'+esc(n)+'</li>').join("")+'</ul>':"";
  });
  document.getElementById("result").addEventListener("click",(e)=>{const a=e.target.closest("[data-uri]");if(a)vscode.postMessage({type:"open",uri:a.dataset.uri,offset:Number(a.dataset.offset)});});
  run();
}
`;
