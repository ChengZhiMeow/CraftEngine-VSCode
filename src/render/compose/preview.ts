import type { ItemPreviewPayload } from "../shared/protocol.js";
import { canvasContext, element, isRecord } from "../shared/runtime.js";
import {
  drawInlineImage,
  inlineAdvance,
  inlineImage,
  prepareInlineImages,
} from "../item/inline-images.js";
import {
  drawTooltipGlyph,
  tooltipGlyphAdvance,
  tooltipGlyphShadowOffset,
  tooltipTextRuns,
  type TooltipGlyph,
  type TooltipTextRun,
} from "../item/tooltip-renderer.js";

// GUI 标题 / 聊天栏 / 动作栏的文本合成预览; 文字与图片字形的画法和物品提示框完全一致

type Scene = "container" | "chat" | "actionbar" | "plain";

interface ComposeState {
  readonly text?: string;
  readonly scene?: Scene;
  readonly rows?: number;
  readonly zoom?: number;
}

interface Composed {
  readonly lines: readonly string[];
  readonly inlineImages: ItemPreviewPayload["inlineImages"];
  readonly translations: Readonly<Record<string, string>>;
  readonly issues: readonly string[];
}

const vscode = acquireVsCodeApi<ComposeState, unknown>();
const canvas = element("canvas", HTMLCanvasElement);
const context = canvasContext(canvas);
const input = element("text", HTMLTextAreaElement);
const sceneSelect = element("scene", HTMLSelectElement);
const rowsInput = element("rows", HTMLInputElement);
const zoomSelect = element("zoom", HTMLSelectElement);
const issuesElement = element("issues", HTMLElement);
const metricsElement = element("metrics", HTMLElement);
const imageSearch = element("image-search", HTMLInputElement);
const imageList = element("image-list", HTMLElement);
const dataElement = element("ce-data", HTMLElement);

const initial = JSON.parse(dataElement.textContent || "{}") as {
  readonly text?: string;
  readonly images?: readonly string[];
  readonly generic54?: string;
};
const saved = vscode.getState() ?? {};
const glyphs = new Map<number, TooltipGlyph>();
const requested = new Set<number>();
let composed: Composed | undefined;
let lines: TooltipTextRun[][] = [];
let generic54: HTMLImageElement | undefined;
let timer = 0;

input.value = initial.text || saved.text || "";
sceneSelect.value = saved.scene ?? "container";
rowsInput.value = String(saved.rows ?? 6);
zoomSelect.value = String(saved.zoom ?? 2);

if (initial.generic54) {
  const image = new Image();
  image.addEventListener("load", () => {
    generic54 = image;
    draw();
  });
  image.src = initial.generic54;
}

function scene(): Scene {
  const value = sceneSelect.value;
  return value === "chat" || value === "actionbar" || value === "plain" ? value : "container";
}

function saveState(): void {
  vscode.setState({
    text: input.value,
    scene: scene(),
    rows: Number(rowsInput.value) || 6,
    zoom: Number(zoomSelect.value) || 2,
  });
}

function requestCompose(): void {
  saveState();
  vscode.postMessage({ type: "compose", text: input.value });
}

function glyphFor(character: string): TooltipGlyph | undefined {
  const codepoint = character.codePointAt(0);
  return (codepoint === undefined ? undefined : glyphs.get(codepoint)) ?? glyphs.get(0xfffd);
}

function rebuildRuns(): void {
  if (!composed) return;
  const base = scene() === "container" ? { color: "#404040" } : { color: "#ffffff" };
  // MiniMessage 解析器不接受辅助平面的字符, 图片占位符先换成基本平面的标记, 解析后再换回来
  lines = composed.lines.map((line) =>
    (
      tooltipTextRuns(
        line.replace(
          /[\u{f0000}-\u{ffffd}]/gu,
          (token) => `\ufdd2${(token.codePointAt(0) ?? 0xf0000) - 0xf0000}\ufdd3`,
        ),
        base,
        composed?.translations,
      ) ?? [{ text: line, style: base }]
    ).map((run) =>
      run.text === undefined
        ? run
        : {
            ...run,
            text: run.text.replace(/\ufdd2(\d+)\ufdd3/gu, (_, offset: string) =>
              String.fromCodePoint(0xf0000 + Number(offset)),
            ),
          },
    ),
  );
  const wanted = new Set<number>([0xfffd]);
  for (const runs of lines)
    for (const run of runs)
      for (const character of run.text ?? "") {
        const codepoint = character.codePointAt(0);
        if (codepoint !== undefined && !inlineImage(character)) wanted.add(codepoint);
      }
  const missing = [...wanted].filter(
    (codepoint) => !glyphs.has(codepoint) && !requested.has(codepoint),
  );
  if (missing.length > 0) {
    for (const codepoint of missing) requested.add(codepoint);
    vscode.postMessage({ type: "glyphs", codepoints: missing });
  }
}

function runAdvance(run: TooltipTextRun): number {
  if (typeof run.shift === "number") return run.shift;
  let width = 0;
  for (const character of run.text ?? "") {
    const image = inlineAdvance(character);
    if (image !== undefined) {
      width += image;
      continue;
    }
    const glyph = glyphFor(character);
    width += glyph ? tooltipGlyphAdvance(glyph, run.style.bold === true) : 0;
  }
  return width;
}

function lineWidth(runs: readonly TooltipTextRun[]): number {
  return runs.reduce((sum, run) => sum + runAdvance(run), 0);
}

function shadowColor(color: string): string {
  const number = Number.parseInt(color.slice(1), 16);
  return `rgb(${((number >> 16) & 0xff) >> 2}, ${((number >> 8) & 0xff) >> 2}, ${(number & 0xff) >> 2})`;
}

function drawLine(
  runs: readonly TooltipTextRun[],
  startX: number,
  y: number,
  shadow: boolean,
): number {
  let x = startX;
  for (const run of runs) {
    if (typeof run.shift === "number") {
      x += run.shift;
      continue;
    }
    const color =
      typeof run.style.color === "string" && /^#[0-9a-f]{6}$/iu.test(run.style.color)
        ? run.style.color
        : "#ffffff";
    for (const character of run.text ?? "") {
      const imageAdvance = drawInlineImage(context, character, x, y, 2);
      if (imageAdvance !== undefined) {
        x += imageAdvance;
        continue;
      }
      const glyph = glyphFor(character);
      if (!glyph) continue;
      const top = y + 7 - glyph.ascent;
      if (shadow) {
        const offset = tooltipGlyphShadowOffset(glyph);
        drawTooltipGlyph(context, glyph, x + offset, top + offset, shadowColor(color), run.style);
      }
      drawTooltipGlyph(context, glyph, x, top, color, run.style);
      const advance = tooltipGlyphAdvance(glyph, run.style.bold === true);
      context.fillStyle = color;
      if (run.style.underlined) context.fillRect(x * 2, (y + 8) * 2, advance * 2, 2);
      if (run.style.strikethrough) context.fillRect(x * 2, (y + 4) * 2, advance * 2, 2);
      x += advance;
    }
  }
  return x;
}

function backdrop(width: number, height: number): void {
  // 深浅相间的方格, 方便看出透明边缘
  for (let y = 0; y < height; y += 16)
    for (let x = 0; x < width; x += 16) {
      context.fillStyle = ((x + y) / 16) % 2 === 0 ? "#3a4a5c" : "#34424f";
      context.fillRect(x * 2, y * 2, 32, 32);
    }
}

function draw(): void {
  const mode = scene();
  const rows = Math.max(1, Math.min(6, Number(rowsInput.value) || 6));
  const widths = lines.map(lineWidth);
  const widest = Math.max(0, ...widths);
  let width = 320;
  let height = 120;
  if (mode === "container") {
    width = Math.max(176 + 160, widest + 120);
    height = 114 + rows * 18 + 80;
  } else if (mode === "chat") {
    width = Math.max(340, widest + 24);
    height = Math.max(60, lines.length * 9 + 40);
  } else if (mode === "actionbar") {
    width = Math.max(320, widest + 60);
    height = 120;
  } else {
    width = Math.max(200, widest + 80);
    height = Math.max(60, lines.length * 12 + 48);
  }
  canvas.width = width * 2;
  canvas.height = height * 2;
  const zoom = Number(zoomSelect.value) || 2;
  canvas.style.width = `${width * zoom}px`;
  canvas.style.height = `${height * zoom}px`;
  context.imageSmoothingEnabled = false;
  backdrop(width, height);
  if (mode === "container") {
    const guiHeight = 114 + rows * 18;
    const left = Math.floor((width - 176) / 2);
    const top = Math.floor((height - guiHeight) / 2);
    const topHeight = rows * 18 + 17;
    if (generic54) {
      context.drawImage(generic54, 0, 0, 176, topHeight, left * 2, top * 2, 352, topHeight * 2);
      context.drawImage(generic54, 0, 126, 176, 96, left * 2, (top + topHeight) * 2, 352, 192);
    } else {
      context.fillStyle = "#c6c6c6";
      context.fillRect(left * 2, top * 2, 352, guiHeight * 2);
    }
    // 标题从 (8, 6) 开始画, 不带阴影; 多行时只有第一行是真实标题
    lines.forEach((runs, index) => drawLine(runs, left + 8, top + 6 + index * 10, false));
  } else if (mode === "chat") {
    const base = height - 20 - lines.length * 9;
    lines.forEach((runs, index) => {
      context.fillStyle = "rgba(0, 0, 0, 0.5)";
      context.fillRect(4, (base + index * 9) * 2, 640, 18);
      drawLine(runs, 4, base + index * 9 + 1, true);
    });
  } else if (mode === "actionbar") {
    // 快捷栏占位, 动作栏文字在它上方居中
    context.fillStyle = "rgba(0, 0, 0, 0.55)";
    context.fillRect(((width - 182) / 2) * 2, (height - 24) * 2, 364, 44);
    lines.slice(0, 1).forEach((runs, index) =>
      drawLine(runs, Math.round((width - (widths[index] ?? 0)) / 2), height - 24 - 44, true),
    );
  } else {
    lines.forEach((runs, index) => drawLine(runs, 40, 24 + index * 12, true));
  }
  metricsElement.textContent = lines.length
    ? `行宽: ${widths.map((value) => `${value}px`).join(" / ")} (Minecraft GUI 像素)`
    : "";
}

function renderImages(): void {
  const query = imageSearch.value.trim().toLowerCase();
  const matches = (initial.images ?? [])
    .filter((id) => !query || id.includes(query))
    .slice(0, 60);
  imageList.replaceChildren(
    ...matches.map((id) => {
      const button = document.createElement("button");
      button.textContent = id;
      button.title = `插入 <image:${id}>`;
      button.dataset.insert = `<image:${id}>`;
      return button;
    }),
  );
}

function insert(text: string): void {
  const start = input.selectionStart;
  const end = input.selectionEnd;
  input.setRangeText(text, start, end, "end");
  input.focus();
  requestCompose();
}

input.addEventListener("input", () => {
  window.clearTimeout(timer);
  timer = window.setTimeout(requestCompose, 120);
});
for (const control of [sceneSelect, rowsInput, zoomSelect])
  control.addEventListener("input", () => {
    saveState();
    element("rows-field", HTMLElement).hidden = scene() !== "container";
    rebuildRuns();
    draw();
  });
imageSearch.addEventListener("input", renderImages);
document.body.addEventListener("click", (event) => {
  const target = event.target instanceof HTMLElement ? event.target.closest("[data-insert]") : null;
  if (target instanceof HTMLElement && target.dataset.insert) insert(target.dataset.insert);
});

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (!isRecord(message)) return;
  if (message.type === "composed") {
    composed = message as unknown as Composed;
    prepareInlineImages({ inlineImages: composed.inlineImages } as ItemPreviewPayload, draw);
    issuesElement.textContent = composed.issues.join("\n");
    rebuildRuns();
    draw();
  } else if (message.type === "glyphs" && isRecord(message.glyphs)) {
    for (const [codepoint, glyph] of Object.entries(message.glyphs))
      glyphs.set(Number(codepoint), glyph as TooltipGlyph);
    draw();
  } else if (message.type === "recompose") {
    requestCompose();
  } else if (message.type === "setText" && typeof message.text === "string") {
    input.value = message.text;
    requestCompose();
  }
});

element("rows-field", HTMLElement).hidden = scene() !== "container";
renderImages();
requestCompose();
