import { describe, expect, it, vi } from "vitest";

vi.mock("../components/reader/PdfReaderContent", () => ({
  PdfReaderContent: vi.fn(),
}));

import { NovelMergeResourceNotFoundError } from "../lib/novel-merge";
import {
  NovelMergePluginNotInstalledError,
  NovelMergePreviewValidationError,
} from "../lib/plugins/novel-merge-preview";
import {
  filterMergeTargetSearchResult,
  formatNovelMergeError,
  NovelMergeSameIdentityError,
  validateNovelMergeDecisions,
  type NovelMergeChapterDecision,
  type NovelMergeDecisionSourceChapter,
} from "./novel-merge";

const sourceChapters: NovelMergeDecisionSourceChapter[] = [
  { id: 11, isDownloaded: false },
  { id: 12, isDownloaded: true },
  { id: 13, isDownloaded: true },
];
const targetChapterPaths = ["/target/1", "/target/2"];

function validate(
  decisions: NovelMergeChapterDecision[],
  artifactSourceChapterIdByTargetPath: Record<string, number> = {},
) {
  return validateNovelMergeDecisions({
    artifactSourceChapterIdByTargetPath,
    decisions,
    sourceChapters,
    targetChapterPaths,
  });
}

describe("same-plugin migration candidates", () => {
  it("filters only the exact source edition, keeping a distinct ID from the same source", () => {
    const source = { pluginId: "bookkor-novel", path: "/work/6579" };
    const result = {
      pluginId: "bookkor-novel", pluginName: "Bookkor",
      novels: [{ name: "Self", path: "/work/6579" }, { name: "Other edition", path: "/work/6157" }],
    };
    expect(filterMergeTargetSearchResult(source, result).novels).toEqual([{ name: "Other edition", path: "/work/6157" }]);
    expect(filterMergeTargetSearchResult({ ...source, pluginId: "another-source" }, result).novels).toHaveLength(2);
  });
});

describe("validateNovelMergeDecisions", () => {
  it("keeps every source chapter undecided until the user explicitly decides", () => {
    const result = validate([]);

    expect(result.canConfirm).toBe(false);
    expect(result.undecidedSourceChapterIds).toEqual([11, 12, 13]);
  });

  it("accepts exclusions as explicit decisions", () => {
    const result = validate([
      { kind: "exclude", sourceChapterId: 11 },
      { kind: "map", sourceChapterId: 12, targetChapterPath: "/target/1" },
      { kind: "exclude", sourceChapterId: 13 },
    ]);

    expect(result.canConfirm).toBe(true);
    expect(result.undecidedSourceChapterIds).toEqual([]);
  });

  it("allows multiple source chapters to map to one target chapter", () => {
    const decisions: NovelMergeChapterDecision[] = [
      { kind: "exclude", sourceChapterId: 11 },
      { kind: "map", sourceChapterId: 12, targetChapterPath: "/target/1" },
      { kind: "map", sourceChapterId: 13, targetChapterPath: "/target/1" },
    ];

    expect(validate(decisions).artifactChoiceRequiredTargetPaths).toEqual([
      "/target/1",
    ]);
    expect(validate(decisions, { "/target/1": 13 }).canConfirm).toBe(true);
  });

  it("does not require an artifact choice when only one mapped source is downloaded", () => {
    const result = validate([
      { kind: "map", sourceChapterId: 11, targetChapterPath: "/target/1" },
      { kind: "map", sourceChapterId: 12, targetChapterPath: "/target/1" },
      { kind: "exclude", sourceChapterId: 13 },
    ]);

    expect(result.canConfirm).toBe(true);
    expect(result.artifactChoiceRequiredTargetPaths).toEqual([]);
  });

  it("rejects an artifact source that is not a downloaded chapter mapped to that target", () => {
    const result = validate(
      [
        { kind: "exclude", sourceChapterId: 11 },
        { kind: "map", sourceChapterId: 12, targetChapterPath: "/target/1" },
        { kind: "map", sourceChapterId: 13, targetChapterPath: "/target/1" },
      ],
      { "/target/1": 11 },
    );

    expect(result.canConfirm).toBe(false);
    expect(result.invalidArtifactChoiceTargetPaths).toEqual(["/target/1"]);
  });

  it("rejects missing source chapters, duplicate decisions, and unknown targets", () => {
    const result = validate([
      { kind: "exclude", sourceChapterId: 11 },
      { kind: "map", sourceChapterId: 11, targetChapterPath: "/target/1" },
      { kind: "map", sourceChapterId: 12, targetChapterPath: "/missing" },
      { kind: "exclude", sourceChapterId: 99 },
    ]);

    expect(result.canConfirm).toBe(false);
    expect(result.duplicateSourceChapterIds).toEqual([11]);
    expect(result.unknownSourceChapterIds).toEqual([99]);
    expect(result.unknownTargetPathSourceChapterIds).toEqual([12]);
    expect(result.undecidedSourceChapterIds).toEqual([13]);
  });
});

describe("formatNovelMergeError", () => {
  const t = (key: string) => key;

  it("maps missing novel, uninstalled plugin, and preview validation errors to locale keys", () => {
    expect(
      formatNovelMergeError(new NovelMergePreviewValidationError("bad preview"), t),
    ).toBe("novelMerge.findTarget.previewInvalid");
    expect(
      formatNovelMergeError(new NovelMergePluginNotInstalledError("missing-plugin"), t),
    ).toBe("novelMerge.error.targetPluginNotInstalled");
    expect(
      formatNovelMergeError(new NovelMergeResourceNotFoundError("source-novel-not-found"), t),
    ).toBe("novelMerge.error.sourceNotFound");
    expect(
      formatNovelMergeError(new NovelMergeResourceNotFoundError("target-plugin-not-installed"), t),
    ).toBe("novelMerge.error.targetPluginNotInstalled");
    expect(
      formatNovelMergeError(new NovelMergeSameIdentityError("target-must-differ"), t),
    ).toBe("novelMerge.error.targetMustDiffer");
    expect(
      formatNovelMergeError(new NovelMergeSameIdentityError("same-work-identity"), t),
    ).toBe("novelMerge.error.sameWorkIdentity");
    expect(formatNovelMergeError(new Error("Unexpected error"), t)).toBe(
      "Unexpected error",
    );
  });
});
