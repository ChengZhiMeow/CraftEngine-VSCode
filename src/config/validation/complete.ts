import type { ConfigurationCandidateInput, PackSource } from "../model.js";
import type { SchemaValidationSource } from "./schema.js";
import type { TextRange } from "../../diagnostics/model.js";
import { CURRENT_CONFIG_VERSION } from "../registry/legacyKeys.js";
import { resolveMiscResourceSection } from "../resource/schema.js";
import type {
  GeneratedOpaqueSection,
  ParsedPackFile,
} from "../template/expander.js";
import type { CoreIssue } from "../../diagnostics/model.js";
import { validateDeepCandidate } from "./deep.js";
import { validateImage } from "./image.js";
import { validateOpaqueSection } from "./opaque.js";
import { validateRecipe } from "./recipe.js";
import {
  miscSectionForKind,
  MISC_OPAQUE_SECTIONS,
  validateMiscCandidate,
} from "./resource.js";
import type {
  DeepCandidateKind,
  OpaqueSectionValidationInput,
} from "./shared.js";
import { validateWorldgen } from "./worldgen.js";

// 校验结果只取决于条目本身 (kind、ID、展开后的值、来源位置与所在包) 和配置版本.
// 每次编辑都会全量重建索引, 这里按条目指纹复用上一次的结果, 只有改动过的条目才重新校验.
// 只保留最近一次用到的条目, 不会无限增长.
let previousIssues = new Map<string, readonly CoreIssue[]>();
let currentIssues = new Map<string, readonly CoreIssue[]>();
const packFingerprints = new WeakMap<PackSource, string>();

class NotFingerprintable extends Error {}

function jsonReplacer(this: unknown, _key: string, value: unknown): unknown {
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "function" || typeof value === "symbol")
    throw new NotFingerprintable();
  if (
    value !== null &&
    typeof value === "object" &&
    Object.getOwnPropertySymbols(value).length > 0
  )
    throw new NotFingerprintable();
  if (value === undefined) return { "\u0000undefined": true };
  return value;
}

function rangeText(range: TextRange | undefined): string {
  return range ? `${range.start},${range.end}` : "-";
}

function rangesText(ranges: ReadonlyMap<string, TextRange>): string {
  let text = "";
  for (const [path, range] of ranges)
    text += `${path}\u0001${range.start},${range.end}\u0002`;
  return text;
}

function packFingerprint(pack: PackSource): string {
  let cached = packFingerprints.get(pack);
  if (cached === undefined) {
    cached = JSON.stringify(pack, jsonReplacer);
    packFingerprints.set(pack, cached);
  }
  return cached;
}

function sourceFingerprint(source: SchemaValidationSource): string {
  return [
    source.uri,
    source.kind ?? "-",
    source.sectionKey ?? "-",
    rangeText(source.idRange),
    rangeText(source.entryRange),
    source.pack ? packFingerprint(source.pack) : "-",
    rangesText(source.fieldKeyRanges),
    rangesText(source.fieldValueRanges),
  ].join("\u0003");
}

function cachedIssues(
  key: () => string,
  validate: () => readonly CoreIssue[],
): readonly CoreIssue[] {
  let fingerprint: string;
  try {
    fingerprint = key();
  } catch (error) {
    if (error instanceof NotFingerprintable) return validate();
    throw error;
  }
  const known =
    currentIssues.get(fingerprint) ?? previousIssues.get(fingerprint);
  if (known) {
    currentIssues.set(fingerprint, known);
    return known;
  }
  const issues = validate();
  currentIssues.set(fingerprint, issues);
  return issues;
}

function rotateIssueCache(): void {
  previousIssues = currentIssues;
  currentIssues = new Map();
}

export function validateExpandedConfigurationSchemas(
  configurations: readonly ConfigurationCandidateInput[],
  opaqueSections: readonly GeneratedOpaqueSection[] = [],
  configVersion: number = CURRENT_CONFIG_VERSION,
): readonly CoreIssue[] {
  rotateIssueCache();
  const customBlockIds = new Set(
    configurations
      .filter((candidate) => candidate.kind === "block")
      .map((candidate) => candidate.rawId),
  );
  let blockIdsText: string | undefined;
  const blockIdsFingerprint = (): string =>
    (blockIdsText ??= [...customBlockIds].sort().join("\u0001"));
  return [
    ...configurations.flatMap((candidate) =>
      cachedIssues(
        () =>
          [
            "candidate",
            configVersion,
            candidate.kind,
            candidate.rawId,
            candidate.kind === "configured-feature" ||
            candidate.kind === "placed-feature"
              ? blockIdsFingerprint()
              : "",
            sourceFingerprint(candidate.source),
            JSON.stringify(candidate.value, jsonReplacer),
          ].join("\u0004"),
        () => validateCandidate(candidate),
      ),
    ),
    ...opaqueSections.flatMap((section) =>
      cachedIssues(
        () =>
          [
            "opaque",
            configVersion,
            section.sectionType,
            section.sectionKey,
            sourceFingerprint(section.source),
            JSON.stringify(section.value, jsonReplacer),
          ].join("\u0004"),
        () => validateOpaqueSection(section, configVersion),
      ),
    ),
  ];

  function validateCandidate(
    candidate: ConfigurationCandidateInput,
  ): readonly CoreIssue[] {
    // miscSectionForKind 对 misc 组的 9 个 kind 都返回已定义的 section
    const section = miscSectionForKind(candidate.kind);
    switch (candidate.kind) {
      case "item":
      case "block":
      case "furniture":
      case "loot":
      case "vanilla-loot":
        return validateDeepCandidate(
          candidate as ConfigurationCandidateInput & {
            readonly kind: DeepCandidateKind;
          },
          configVersion,
        );
      case "image":
        return validateImage(candidate, configVersion);
      case "recipe":
        return validateRecipe(candidate, configVersion);
      case "emoji":
      case "category":
      case "painting":
      case "advancement":
      case "entity":
      case "attribute":
      case "attribute-operation":
      case "equipment-set":
      case "atlas":
        return validateMiscCandidate(candidate, section!, configVersion);
      case "configured-feature":
        return validateWorldgen(
          candidate,
          "configured-feature",
          customBlockIds,
          configVersion,
        );
      case "placed-feature":
        return validateWorldgen(
          candidate,
          "placed-feature",
          customBlockIds,
          configVersion,
        );
      default:
        return [];
    }
  }
}

export function validateDirectParsedConfigurationSections(
  files: readonly ParsedPackFile[],
  configVersion: number = CURRENT_CONFIG_VERSION,
): readonly CoreIssue[] {
  const sections: OpaqueSectionValidationInput[] = [];
  for (const file of files) {
    for (const section of file.parsed.sections) {
      const resolved = resolveMiscResourceSection(section.type);
      if (resolved === undefined || !MISC_OPAQUE_SECTIONS.has(resolved))
        continue;
      sections.push({
        sectionType: section.type,
        sectionKey: section.key,
        value: section.value,
        source: {
          uri: file.parsed.uri,
          idRange: section.keyRange,
          entryRange: section.valueRange,
          fieldKeyRanges: section.ranges.keys,
          fieldValueRanges: section.ranges.values,
          pack: file.pack,
          kind: "direct",
          sectionKey: section.key,
        },
      });
    }
  }
  return sections.flatMap((section) =>
    cachedIssues(
      () =>
        [
          "direct",
          configVersion,
          section.sectionType,
          section.sectionKey,
          sourceFingerprint(section.source),
          JSON.stringify(section.value, jsonReplacer),
        ].join("\u0004"),
      () => validateOpaqueSection(section, configVersion),
    ),
  );
}

export { validateStandaloneParsedFile } from "./standalone.js";
