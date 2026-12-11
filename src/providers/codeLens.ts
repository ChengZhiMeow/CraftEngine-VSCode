import { lootSources } from "../views/loot.js";
import * as vscode from "vscode";

import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";
import { rangeAt } from "../util/vscode/range.js";
import { symbolGroupFor } from "../references/symbols.js";
import type { CraftEngineSymbolService } from "./symbols.js";
import {
  editableMaterialRange,
  furnitureArgument,
  groupedBlockPreviews,
  groupedDefinitions,
  groupedFurnitureDefinitions,
  groupedItemDefinitions,
  imageArgument,
  itemArgument,
  resolvedTextures,
} from "./completion/provider.js";

import { Messages } from "../messages.js";
export class CraftEngineCodeLensProvider
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.emitter.event;

  public constructor(
    private readonly workspaceIndex: CraftEngineWorkspaceIndex,
    private readonly symbols?: CraftEngineSymbolService,
  ) {}

  public refresh(): void {
    this.emitter.fire();
  }

  // 预览按钮直接返回, 不等引用索引: 引用索引覆盖整个工作区, 每次编辑都要重建,
  // 以前等它建好才返回, 建得慢或出错时预览按钮也跟着消失.
  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const configuration = vscode.workspace.getConfiguration(
      "craftengineYaml",
      document.uri,
    );
    const lenses: vscode.CodeLens[] = [];
    if (configuration.get<boolean>("preview.showInlineButton", true)) {
      try {
        lenses.push(...this.previewLenses(document));
      } catch (error) {
        console.error("[CraftEngine] 预览按钮生成失败", error);
      }
    }
    if (configuration.get<boolean>("references.showCodeLens", true)) {
      try {
        lenses.push(...this.referenceLenses(document));
      } catch (error) {
        console.error("[CraftEngine] 引用计数生成失败", error);
      }
    }
    return lenses;
  }

  private waitingForSymbols = false;

  // 每个定义上方显示工作区内的引用数量; 没有引用的定义不显示, 由未使用诊断负责提示.
  // 索引还没建好时先不显示, 建好后刷新一次.
  private referenceLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.symbols) return [];
    const index = this.symbols.readyIndexFor(document);
    // 当前代际还没建好: 先用旧索引 (文件内容没变时) 显示, 后台把新的建出来;
    // 只有建成功才刷新, 失败时不刷新, 免得刷新 -> 重试 -> 刷新 形成循环
    if (!this.symbols.readyIndex() && !this.waitingForSymbols) {
      this.waitingForSymbols = true;
      const symbols = this.symbols;
      symbols.index().then(
        () => {
          this.waitingForSymbols = false;
          if (symbols.readyIndex()) this.emitter.fire();
        },
        (error: unknown) => {
          this.waitingForSymbols = false;
          console.error("[CraftEngine] 引用索引构建失败", error);
        },
      );
    }
    if (!index) return [];
    const lenses: vscode.CodeLens[] = [];
    const seen = new Set<string>();
    for (const site of index.byUri.get(document.uri.toString()) ?? []) {
      if (site.role !== "definition") continue;
      const key = `${site.kind}:${site.range.start}:${site.range.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const references = symbolGroupFor(index, site)?.references ?? [];
      const count = new Set(
        references.map(
          (reference) =>
            `${reference.uri}:${reference.range.start}:${reference.range.end}`,
        ),
      ).size;
      if (count === 0) continue;
      lenses.push(
        new vscode.CodeLens(rangeAt(document, site.range), {
          command: "craftengineYaml.showReferences",
          title: Messages.src.providers.refactor.referenceLens(count),
          tooltip: Messages.src.providers.refactor.referenceLensTooltip,
          arguments: [
            { uri: document.uri.toString(), offset: site.range.start },
          ],
        }),
      );
    }
    return lenses;
  }

  private previewLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const lenses: vscode.CodeLens[] = [];
    const toolRanges = new Set<string>();
    for (const recipe of this.workspaceIndex.genericResourcesInDocument(
      document,
      "recipe",
    )) {
      const key = `recipe:${recipe.source.idRange.start}`;
      if (toolRanges.has(key)) continue;
      toolRanges.add(key);
      lenses.push(
        new vscode.CodeLens(rangeAt(document, recipe.source.idRange), {
          command: "craftengineYaml.previewRecipe",
          title: Messages.src.providers.codeLens.recipe,
          tooltip: Messages.src.providers.codeLens.recipeTooltip,
          arguments: [
            { uri: recipe.source.uri, offset: recipe.source.idRange.start },
          ],
        }),
      );
    }
    const documentUri = document.uri.toString();
    for (const loot of lootSources(this.workspaceIndex.index)) {
      if (loot.uri !== documentUri) continue;
      const key = `loot:${loot.offset}`;
      if (toolRanges.has(key)) continue;
      toolRanges.add(key);
      lenses.push(
        new vscode.CodeLens(
          rangeAt(document, { start: loot.offset, end: loot.offset }),
          {
            command: "craftengineYaml.simulateLoot",
            title: Messages.src.providers.codeLens.loot,
            tooltip: Messages.src.providers.codeLens.lootTooltip,
            arguments: [{ uri: loot.uri, key: loot.key }],
          },
        ),
      );
    }
    for (const images of groupedDefinitions(this.workspaceIndex, document)) {
      const first = images[0];
      if (!first) continue;
      const range = rangeAt(document, first.source.idRange);
      const argument = imageArgument(first);
      lenses.push(
        new vscode.CodeLens(range, {
          command: "craftengineYaml.previewImage",
          title:
            images.length > 1
              ? Messages.src.providers.codeLens.text0001(images.length)
              : Messages.src.providers.codeLens.text0002,
          tooltip: Messages.src.providers.codeLens.text0003,
          arguments: [argument],
        }),
      );
      if (resolvedTextures(this.workspaceIndex, images).length === 0) continue;
      lenses.push(
        new vscode.CodeLens(range, {
          command: "craftengineYaml.openPng",
          title: Messages.src.providers.codeLens.text0004,
          tooltip: Messages.src.providers.codeLens.text0005,
          arguments: [argument],
        }),
      );
    }
    const materialRanges = new Set<string>();
    for (const items of groupedItemDefinitions(this.workspaceIndex, document)) {
      const first = items[0];
      if (!first) continue;
      const range = rangeAt(document, first.source.idRange);
      lenses.push(
        new vscode.CodeLens(range, {
          command: "craftengineYaml.previewItem",
          title:
            items.length > 1
              ? Messages.src.providers.codeLens.text0006(items.length)
              : Messages.src.providers.codeLens.text0007,
          tooltip: Messages.src.providers.codeLens.text0008,
          arguments: [itemArgument(first)],
        }),
      );
      const materialRange = editableMaterialRange(document, first);
      if (!materialRange) continue;
      const materialKey = `${materialRange.start}:${materialRange.end}`;
      if (materialRanges.has(materialKey)) continue;
      materialRanges.add(materialKey);
      lenses.push(
        new vscode.CodeLens(rangeAt(document, materialRange), {
          command: "craftengineYaml.selectMaterial",
          title: Messages.src.providers.codeLens.text0009,
          tooltip: Messages.src.providers.codeLens.text0010,
          arguments: [
            {
              uri: first.source.uri,
              start: materialRange.start,
              end: materialRange.end,
            },
          ],
        }),
      );
    }
    for (const furniture of groupedFurnitureDefinitions(
      this.workspaceIndex,
      document,
    )) {
      const first = furniture[0];
      if (!first) continue;
      lenses.push(
        new vscode.CodeLens(rangeAt(document, first.source.idRange), {
          command: "craftengineYaml.previewFurniture",
          title:
            furniture.length > 1
              ? Messages.src.providers.codeLens.text0011(furniture.length)
              : Messages.src.providers.codeLens.text0012,
          tooltip: Messages.src.providers.codeLens.text0013,
          arguments: [furnitureArgument(first)],
        }),
      );
    }
    for (const previews of groupedBlockPreviews(
      this.workspaceIndex,
      document,
    )) {
      const first = previews[0];
      if (!first) continue;
      lenses.push(
        new vscode.CodeLens(rangeAt(document, first.anchorRange), {
          command: "craftengineYaml.previewBlockState",
          title:
            previews.length > 1
              ? Messages.src.providers.codeLens.text0014(previews.length)
              : Messages.src.providers.codeLens.text0015,
          tooltip: Messages.src.providers.codeLens.text0016,
          arguments: [
            {
              id: first.blockId,
              uri: first.source.uri,
              offset: first.anchorRange.start,
            },
          ],
        }),
      );
    }
    const soundRanges = new Set<string>();
    for (const event of this.workspaceIndex.soundEventsInDocument(document)) {
      const key = `${event.source.idRange.start}:${event.source.idRange.end}`;
      if (soundRanges.has(key)) continue;
      soundRanges.add(key);
      lenses.push(
        new vscode.CodeLens(rangeAt(document, event.source.idRange), {
          command: "craftengineYaml.previewSound",
          title: Messages.src.providers.codeLens.text0017,
          tooltip: Messages.src.providers.codeLens.text0018,
          arguments: [
            {
              eventId: event.id,
              uri: event.source.uri,
              offset: event.source.idRange.start,
            },
          ],
        }),
      );
    }
    for (const reference of this.workspaceIndex.soundDataInDocument(document)) {
      const key = `${reference.idRange.start}:${reference.idRange.end}`;
      if (soundRanges.has(key)) continue;
      soundRanges.add(key);
      lenses.push(
        new vscode.CodeLens(rangeAt(document, reference.idRange), {
          command: "craftengineYaml.previewSound",
          title: Messages.src.providers.codeLens.text0019,
          tooltip: Messages.src.providers.codeLens.text0020,
          arguments: [
            {
              eventId: reference.eventId,
              uri: reference.source.uri,
              offset: reference.idRange.start,
            },
          ],
        }),
      );
    }
    return lenses;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
