import { describe, expect, it } from "vitest";
import {
  BACKUP_FORMAT_VERSION,
  BackupFormatError,
  encodeBackupManifest,
  parseBackupManifest,
  type BackupManifest,
} from "./format";

const VALID_MANIFEST: BackupManifest = {
  version: BACKUP_FORMAT_VERSION,
  exportedAt: 1_700_000_000,
  novels: [
    {
      id: 1,
      pluginId: "demo",
      sourceNovelId: "1",
      path: "/n/1",
      name: "Sample Novel",
      cover: null,
      summary: null,
      author: null,
      artist: null,
      status: null,
      genres: null,
      rating: null,
      inLibrary: true,
      isLocal: false,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      libraryAddedAt: 1_700_000_000,
      lastReadAt: null,
    },
  ],
  chapters: [
    {
      id: 10,
      novelId: 1,
      path: "/c/1",
      name: "Chapter 1",
      chapterNumber: "1",
      position: 1,
      page: "1",
      bookmark: false,
      progress: 0,
      isDownloaded: false,
      contentType: "html",
      sourceContentType: "text",
      content: null,
      contentBytes: 0,
      mediaBytes: 0,
      releaseTime: null,
      readAt: null,
      createdAt: 1_700_000_000,
      foundAt: 1_700_000_000,
      foundByCheck: false,
      updatedAt: 1_700_000_000,
    },
  ],
  categories: [{ id: 1, name: "Default", sort: 0, isSystem: true }],
  novelCategories: [{ id: 1, novelId: 1, categoryId: 1 }],
  repositories: [
    {
      id: 1,
      url: "https://example.test/p.json",
      name: "Example",
      addedAt: 1_700_000_000,
      priority: 1,
      enabled: true,
    },
    {
      id: 2,
      url: "https://second.test/p.json",
      name: null,
      addedAt: 1_700_000_100,
      priority: 2,
      enabled: false,
    },
  ],
  installedPlugins: [
    {
      id: "demo",
      name: "Demo",
      lang: "en",
      version: "1.0.0",
      iconUrl: "https://example.test/icon.png",
      sourceUrl: "https://example.test/index.js",
      sourceCode: "module.exports.default = {};",
      installedAt: 1_700_000_000,
      repositoryUrl: "https://example.test/p.json",
    },
    {
      id: "local",
      name: "Local",
      lang: "en",
      version: "1.0.0",
      iconUrl: "",
      sourceUrl: "local:local.js",
      sourceCode: "module.exports.default = {};",
      installedAt: 1_700_000_000,
      repositoryUrl: null,
    },
  ],
  settings: [
    {
      key: "reader-settings",
      value: JSON.stringify({ state: { general: {} }, version: 0 }),
    },
  ],
  vpnGateServerVerdicts: [
    {
      ip: "198.51.100.10",
      verdict: "works",
      updatedAt: 1_700_000_000,
    },
    {
      ip: "203.0.113.20",
      verdict: "fails",
      updatedAt: 1_700_000_001,
    },
  ],
  downloadGoals: [
    { novelId: 1, kind: "keep_ahead", count: 3, updatedAt: 1_700_000_000 },
    { novelId: 2, kind: "none", count: null, updatedAt: 1_700_000_001 },
  ],
};

describe("encodeBackupManifest + parseBackupManifest", () => {
  it("round-trips stable category IDs while accepting categories without a stableId", () => {
    const categories = [
      ...VALID_MANIFEST.categories,
      { id: 7, name: "Favorites", sort: 1, isSystem: false, stableId: "legacy-deadbeef" },
      { id: 8, name: "Earlier backup", sort: 2, isSystem: false },
    ];
    expect(parseBackupManifest(encodeBackupManifest({ ...VALID_MANIFEST, categories })).categories).toEqual(categories);
  });

  it.each(["", "space not allowed", "../category", "x".repeat(129), null])(
    "rejects invalid portable category identity %s",
    (stableId) => {
      expect(() => parseBackupManifest(JSON.stringify({
        ...VALID_MANIFEST,
        categories: [{ id: 7, name: "Favorites", sort: 1, isSystem: false, stableId }],
      }))).toThrow(BackupFormatError);
    },
  );

  it("rejects duplicate stable identities and identities attached to system categories", () => {
    const category = { id: 7, name: "Favorites", sort: 1, isSystem: false, stableId: "same-category" };
    expect(() => parseBackupManifest(JSON.stringify({
      ...VALID_MANIFEST, categories: [category, { ...category, id: 8, name: "Second" }],
    }))).toThrow(BackupFormatError);
    expect(() => parseBackupManifest(JSON.stringify({
      ...VALID_MANIFEST, categories: [{ ...category, isSystem: true }],
    }))).toThrow(BackupFormatError);
  });

  it("round-trips a valid manifest losslessly", () => {
    const json = encodeBackupManifest(VALID_MANIFEST);
    const parsed = parseBackupManifest(json);
    expect(parsed).toEqual(VALID_MANIFEST);
  });

  it("preserves unknown creation times for recovered chapters", () => {
    const manifest: BackupManifest = {
      ...VALID_MANIFEST,
      chapters: [{ ...VALID_MANIFEST.chapters[0]!, createdAt: null, foundAt: 0 }],
    };

    expect(parseBackupManifest(encodeBackupManifest(manifest))).toEqual(manifest);
  });

  it.each(["unknown", true, {}])("rejects an invalid chapter creation time %j", (createdAt) => {
    const manifest = {
      ...VALID_MANIFEST,
      chapters: [{ ...VALID_MANIFEST.chapters[0]!, createdAt }],
    };

    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /chapters contains a malformed entry/,
    );
  });

  it("rejects inline chapter bodies from earlier development builds", () => {
    const manifest = {
      ...VALID_MANIFEST,
      chapters: [
        { ...VALID_MANIFEST.chapters[0]!, content: "<p>hi</p>" },
      ],
    };
    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /chapters contains a malformed entry/,
    );
  });

  it("preserves chapter content byte counts in the round trip", () => {
    const manifest: BackupManifest = {
      ...VALID_MANIFEST,
      chapters: [
        {
          ...VALID_MANIFEST.chapters[0]!,
          isDownloaded: true,
          contentBytes: 4096,
        },
      ],
    };
    const round = parseBackupManifest(encodeBackupManifest(manifest));
    expect(round.chapters[0]?.contentBytes).toBe(4096);
  });

  it("rejects obsolete physical chapter content types", () => {
    const manifest = {
      ...VALID_MANIFEST,
      chapters: [{ ...VALID_MANIFEST.chapters[0]!, contentType: "markdown" }],
    };
    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /chapters contains a malformed entry/,
    );
  });

  it("preserves epub chapter content type in the round trip", () => {
    const manifest: BackupManifest = {
      ...VALID_MANIFEST,
      chapters: [
        {
          ...VALID_MANIFEST.chapters[0]!,
          contentType: "epub",
        },
      ],
    };

    const round = parseBackupManifest(encodeBackupManifest(manifest));

    expect(round.chapters[0]?.contentType).toBe("epub");
  });

  it.each(["createdAt", "foundAt", "contentType", "sourceContentType", "contentBytes", "mediaBytes"])(
    "rejects chapter metadata missing %s",
    (field) => {
      const chapter: Record<string, unknown> = { ...VALID_MANIFEST.chapters[0]! };
      delete chapter[field];
      expect(() => parseBackupManifest(JSON.stringify({
        ...VALID_MANIFEST,
        chapters: [chapter],
      }))).toThrow(/chapters contains a malformed entry/);
    },
  );

  it.each(["installedPlugins", "settings", "vpnGateServerVerdicts", "downloadGoals"])(
    "rejects a manifest missing %s",
    (field) => {
      const manifest: Record<string, unknown> = { ...VALID_MANIFEST };
      delete manifest[field];
      expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
        `${field} is not an array`,
      );
    },
  );

  it("allows absent nullable library timestamps without inventing values", () => {
    const novel: Record<string, unknown> = { ...VALID_MANIFEST.novels[0]! };
    delete novel.libraryAddedAt;
    delete novel.lastReadAt;
    const parsed = parseBackupManifest(JSON.stringify({
      ...VALID_MANIFEST,
      novels: [novel],
    }));
    expect(parsed.novels[0]?.libraryAddedAt).toBeNull();
    expect(parsed.novels[0]?.lastReadAt).toBeNull();
  });

  it("round-trips novel rating and accepts older version-7 manifests omitting rating", () => {
    const withRating = parseBackupManifest(encodeBackupManifest({
      ...VALID_MANIFEST,
      novels: [{ ...VALID_MANIFEST.novels[0]!, rating: 4.5 }],
    }));
    expect(withRating.novels[0]?.rating).toBe(4.5);

    const legacyNovel: Record<string, unknown> = { ...VALID_MANIFEST.novels[0]! };
    delete legacyNovel.rating;
    const withoutRating = parseBackupManifest(JSON.stringify({
      ...VALID_MANIFEST,
      novels: [legacyNovel],
    }));
    expect(withoutRating.novels[0]?.rating).toBeNull();

    expect(() => parseBackupManifest(JSON.stringify({
      ...VALID_MANIFEST,
      novels: [{ ...VALID_MANIFEST.novels[0]!, rating: "4.5" }],
    }))).toThrow(/novels contains a malformed entry/);
  });

});

describe("parseBackupManifest error cases", () => {
  it("throws on invalid JSON", () => {
    expect(() => parseBackupManifest("not json")).toThrow(
      BackupFormatError,
    );
  });

  it("throws on a non-object root", () => {
    expect(() => parseBackupManifest("[]")).toThrow(BackupFormatError);
  });

  it.each([1, 2, 3, 4])("rejects version %i manifests written by earlier builds", (version) => {
    const legacy = JSON.stringify({ ...VALID_MANIFEST, version });
    expect(() => parseBackupManifest(legacy)).toThrow(new RegExp(`version ${version}`));
  });

  it("throws on a wrong version", () => {
    const wrong = JSON.stringify({ ...VALID_MANIFEST, version: 99 });
    expect(() => parseBackupManifest(wrong)).toThrow(/version 99/);
  });

  it("throws on a missing exportedAt", () => {
    const broken = { ...VALID_MANIFEST, exportedAt: undefined };
    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /exportedAt/,
    );
  });

  it("throws on a non-array novels field", () => {
    const broken = { ...VALID_MANIFEST, novels: { wrong: true } };
    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /novels is not an array/,
    );
  });

  it("throws on a malformed novel row", () => {
    const broken = {
      ...VALID_MANIFEST,
      novels: [{ id: "not a number" }],
    };
    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /novels contains a malformed entry/,
    );
  });

  it("throws on a malformed chapter row", () => {
    const broken = {
      ...VALID_MANIFEST,
      chapters: [{ id: 1, novelId: 1 }],
    };
    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /chapters contains a malformed entry/,
    );
  });

  it("keeps every repository with its order, enabled state and plugin publishers", () => {
    const parsed = parseBackupManifest(encodeBackupManifest(VALID_MANIFEST));
    expect(parsed.repositories).toEqual(VALID_MANIFEST.repositories);
    expect(parsed.installedPlugins.map(({ id, repositoryUrl }) => [id, repositoryUrl]))
      .toEqual([["demo", "https://example.test/p.json"], ["local", null]]);
  });

  it("rejects a repository URL listed twice", () => {
    const manifest = {
      ...VALID_MANIFEST,
      repositories: [
        VALID_MANIFEST.repositories[0],
        { ...VALID_MANIFEST.repositories[0], id: 3, priority: 3 },
      ],
    };
    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /repository URL more than once/,
    );
  });

  it.each([
    { priority: 0 },
    { priority: 1.5 },
    { enabled: 1 },
    { enabled: undefined },
  ])("rejects a malformed repository entry %o", (change) => {
    const manifest = {
      ...VALID_MANIFEST,
      repositories: [{ ...VALID_MANIFEST.repositories[0], ...change }],
    };
    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /repositories contains a malformed entry/,
    );
  });

  it("rejects an installed plugin without a publisher field", () => {
    const { repositoryUrl: _omitted, ...plugin } = VALID_MANIFEST.installedPlugins[0]!;
    const manifest = { ...VALID_MANIFEST, installedPlugins: [plugin] };
    expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(
      /installedPlugins contains a malformed entry/,
    );
  });

  it("throws on a non-numeric chapter contentBytes", () => {
    const json = encodeBackupManifest({
      ...VALID_MANIFEST,
      chapters: [
        {
          ...VALID_MANIFEST.chapters[0]!,
          contentBytes: "4096" as unknown as number,
        },
      ],
    });
    expect(() => parseBackupManifest(json)).toThrow(BackupFormatError);
  });

  it("throws on a malformed VPN Gate server verdict row", () => {
    const broken = {
      ...VALID_MANIFEST,
      vpnGateServerVerdicts: [
        {
          ip: "198.51.100.10",
          verdict: "unknown",
          updatedAt: 1_700_000_000,
        },
      ],
    };

    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /vpnGateServerVerdicts contains a malformed entry/,
    );
  });

  it("throws on a VPN Gate server verdict with a non-canonical IPv4 address", () => {
    const broken = {
      ...VALID_MANIFEST,
      vpnGateServerVerdicts: [
        {
          ip: "198.051.100.10",
          verdict: "works",
          updatedAt: 1_700_000_000,
        },
      ],
    };

    expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
      /vpnGateServerVerdicts contains a malformed entry/,
    );
  });

  it("keeps a verdict for an imported profile's domain host", () => {
    const manifest = {
      ...VALID_MANIFEST,
      vpnGateServerVerdicts: [{ ip: "vpn.example.com", verdict: "works", updatedAt: 1_700_000_000 }],
    };

    expect(parseBackupManifest(JSON.stringify(manifest)).vpnGateServerVerdicts).toEqual(manifest.vpnGateServerVerdicts);
  });

  it.each(["VPN.example.com", "-vpn.example.com", "vpn..example.com", "2001:db8::1"])(
    "throws on a VPN server verdict host %s",
    (ip) => {
      const broken = { ...VALID_MANIFEST, vpnGateServerVerdicts: [{ ip, verdict: "works", updatedAt: 1 }] };
      expect(() => parseBackupManifest(JSON.stringify(broken))).toThrow(
        /vpnGateServerVerdicts contains a malformed entry/,
      );
    },
  );

  it.each([
    { novelId: 1, kind: "keep_ahead", count: null, updatedAt: 1 },
    { novelId: 1, kind: "keep_ahead", count: 0, updatedAt: 1 },
    { novelId: 1, kind: "entire", count: 3, updatedAt: 1 },
    { novelId: 1, kind: "none", count: 3, updatedAt: 1 },
    { novelId: 1, kind: "next10", count: null, updatedAt: 1 },
    { novelId: "1", kind: "entire", count: null, updatedAt: 1 },
  ])("throws on a malformed download goal %j", (goal) => {
    expect(() => parseBackupManifest(JSON.stringify({ ...VALID_MANIFEST, downloadGoals: [goal] }))).toThrow(
      /downloadGoals contains a malformed entry/,
    );
  });
});

it("rejects version 5 archives rather than silently dropping chapter composition", () => {
  expect(() => parseBackupManifest(JSON.stringify({ ...VALID_MANIFEST, version: 5 }))).toThrow(/version 5/);
});
it("rejects malformed chapter composition before any restore can run", () => {
  const manifest = { ...VALID_MANIFEST, novels: [{ ...VALID_MANIFEST.novels[0], chapterComposition: {
    version: 1, updatedAt: 1, entries: [{ id: "broken" }],
  } }] };
  expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(/chapter composition/);
});
it("keeps a novel override with unknown fields, upgrades legacy completed to status, and treats a missing or empty one as no override", () => {
  const legacyOverride = { fields: {
    completed: { value: true, updatedAt: 1_763_350_000_000 },
    futureField: { value: "kept", updatedAt: 5 },
  } };
  const upgradedOverride = { fields: {
    futureField: { value: "kept", updatedAt: 5 },
    status: { value: "Completed", updatedAt: 1_763_350_000_000 },
  } };
  const withOverride = { ...VALID_MANIFEST, novels: [{ ...VALID_MANIFEST.novels[0]!, override: legacyOverride }] };
  const parsed = parseBackupManifest(encodeBackupManifest(withOverride));
  expect(parsed.novels[0]!.override).toEqual(upgradedOverride);
  expect(parseBackupManifest(encodeBackupManifest(parsed))).toEqual(parsed);

  expect("override" in parseBackupManifest(JSON.stringify(VALID_MANIFEST)).novels[0]!).toBe(false);
  for (const absent of [null, { fields: {} }]) {
    const manifest = { ...VALID_MANIFEST, novels: [{ ...VALID_MANIFEST.novels[0], override: absent }] };
    expect("override" in parseBackupManifest(JSON.stringify(manifest)).novels[0]!).toBe(false);
  }
});
it.each([
  "completed",
  { completed: { value: true, updatedAt: 1 } },
  { fields: { completed: { value: "yes", updatedAt: 1 } } },
  { fields: { completed: { value: true, updatedAt: 0 } } },
  { fields: { "bad name": { value: true, updatedAt: 1 } } },
  { fields: { completed: { value: true, updatedAt: 1, extra: 1 } } },
])("rejects a malformed novel override %j before any restore can run", (override) => {
  const manifest = { ...VALID_MANIFEST, novels: [{ ...VALID_MANIFEST.novels[0], override }] };
  expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(BackupFormatError);
  expect(() => parseBackupManifest(JSON.stringify(manifest))).toThrow(/invalid override/);
});
