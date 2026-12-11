import * as vscode from "vscode";

import { Messages } from "../messages.js";
import type { CraftEngineWorkspaceIndex } from "../workspace/index.js";

interface CraftEngineMenuPick extends vscode.QuickPickItem {
  readonly command: string;
}

export function registerIndexCommands(
  manager: CraftEngineWorkspaceIndex,
  statusBar: vscode.StatusBarItem,
): readonly vscode.Disposable[] {
  return [
    vscode.commands.registerCommand("craftengineYaml.showMenu", async () => {
      const selected = await vscode.window.showQuickPick(
        [
          {
            label: Messages.src.commands.index.text0001,
            detail: Messages.src.commands.index.text0002,
            command: "craftengineYaml.rebuildIndex",
          },
          {
            label: Messages.src.commands.index.text0003,
            detail: Messages.src.commands.index.text0004,
            command: "craftengineYaml.bindResourcesRoot",
          },
          {
            label: Messages.src.commands.index.text0005,
            detail: Messages.src.commands.index.text0006,
            command: "craftengineYaml.redownloadMinecraftAssets",
          },
          {
            label: Messages.src.commands.index.text0012,
            detail: Messages.src.commands.index.text0013,
            command: "craftengineYaml.importMinecraftAssets",
          },
          {
            label: "$(library) 物品图鉴",
            detail: "按 CraftEngine 的分类层级浏览全部物品, 逐层点进去查看",
            command: "craftengineYaml.openItemGallery",
          },
          {
            label: "$(graph) 占用分析",
            detail: "custom-model-data、字符码位与方块状态的占用和冲突",
            command: "craftengineYaml.openUsageReport",
          },
          {
            label: "$(beaker) 预览当前文件的配方",
            detail: "用原版界面的样子显示光标所在文件里的配方",
            command: "craftengineYaml.previewRecipe",
          },
          {
            label: "$(gift) 模拟战利品表",
            detail: "模拟掉落, 统计概率与期望数量, 可设置时运等级",
            command: "craftengineYaml.simulateLoot",
          },
          {
            label: "$(symbol-snippet) 查看模板展开结果",
            detail: "并排显示模板与参数全部代入之后的最终配置",
            command: "craftengineYaml.showExpandedTemplate",
          },
          {
            label: "$(comment) GUI / 聊天栏合成预览",
            detail: "把图片字符、偏移与文字合成后的实际效果画出来",
            command: "craftengineYaml.composePreview",
          },
        ] satisfies readonly CraftEngineMenuPick[],
        {
          title: Messages.common.brand,
          placeHolder: Messages.src.commands.index.text0007,
        },
      );
      if (selected) await vscode.commands.executeCommand(selected.command);
    }),
    vscode.commands.registerCommand(
      "craftengineYaml.rebuildIndex",
      async () => {
        statusBar.text = Messages.common.statusBarBusyText;
        statusBar.tooltip = Messages.src.commands.index.text0008;
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: Messages.src.commands.index.text0009,
            },
            () => manager.rebuildFromScratch(),
          );
          void vscode.window.showInformationMessage(
            Messages.src.commands.index.text0010(
              manager.index.items.length,
              manager.index.blocks.length,
              manager.index.furniture.length,
              manager.index.lootTables.length,
            ),
          );
        } finally {
          statusBar.text = Messages.common.statusBarText;
          statusBar.tooltip = Messages.src.commands.index.text0011;
        }
      },
    ),
  ];
}
