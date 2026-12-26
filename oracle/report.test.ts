import { describe, expect, test } from "vitest";

import { mergeShardReports, renderReport, type Report } from "./report";

describe("oracle interaction evidence", () => {
  test("identifies a camera mismatch even when both runtimes pick the same feature", () => {
    const trace = { maplibre: [{ kind: "wheel", deltaY: -120 }], maps: [{ kind: "wheel", deltaY: -120 }] };
    const scenario = {
      capability: "wheel and pick parity",
      errors: { maplibre: null, maps: null },
      files: { flip: "flip.png", maplibre: "maplibre.png", maps: "maps.png" },
      gates: { image: true, interaction: false, time: true },
      image: { floor: { mean: 0, p99: 0 }, mean: 0, meanMax: 0.01, p99: 0, p99Max: 0.01 },
      interaction: {
        ok: false,
        steps: [
          {
            bounds: { px: 7.25 },
            boundsOk: false,
            events: { maplibre: [], maps: [] },
            hovered: { maplibre: { source: "same" }, maps: { source: "same" } },
            inputs: trace,
            label: "wheel zoom in",
            ok: false,
            picksOk: true,
            readiness: { maplibre: { moving: false }, maps: { pendingTiles: "0" } },
            selected: { maplibre: {}, maps: {} },
          },
        ],
      },
      knownGaps: [],
      mapsBaseRenderer: "wgpu",
      name: "source-location",
      origin: "oracle",
      passed: false,
      time: {
        attribution: { maplibre: null, maps: null },
        maxHostLoad: null,
        validity: "not-run" as const,
        ratio: null,
        mapsMs: null,
        maplibreMs: null,
        rounds: { maplibre: [], maps: [] },
        attempts: [],
        invalidReasons: [],
      },
      unsupported: null,
      verdict: "interaction FAILS",
    };
    const report = {
      adapter: { renderer: "SwiftShader", software: true },
      boundsTolerancePx: 1,
      commit: "abc",
      flipMeanMax: 0.01,
      flipP99Max: 0.01,
      frameTimeGate: false,
      frameTimeMargin: 1.1,
      generatedAt: "2026-11-04T00:00:00Z",
      maplibreVersion: "6.15",
      timingEnvironment: null,
      passed: false,
      scenarios: [scenario],
      timing: { batchFrames: 1, batches: 1, retries: 0, rounds: 1, warmupMs: 0 },
    } as Parameters<typeof renderReport>[0];

    const html = renderReport(report);
    expect(html).toContain("pick same; camera DIFFER");
    expect(html).toContain("Failed input steps: event ordering and readiness");
    expect(html).toContain("&quot;deltaY&quot;: -120");
    expect(html).toContain("7.25");
    expect(html).toContain("interaction FAILS");
  });
});

describe("a report reused from CI's shards", () => {
  const shard = (names: string[], over: Partial<Report> = {}) =>
    ({
      adapter: { renderer: "none", software: true },
      boundsTolerancePx: 1,
      commit: "head",
      flipMeanMax: 0.01,
      flipP99Max: 0.01,
      frameTimeGate: false,
      frameTimeMargin: 1.1,
      generatedAt: `2026-12-26T00:0${names.length}:00Z`,
      maplibreVersion: "6.23.1",
      passed: true,
      scenarios: names.map((name) => ({ name })),
      timing: { batchFrames: 1, batches: 1, retries: 0, rounds: 1, warmupMs: 0 },
      timingEnvironment: null,
      ...over,
    }) as unknown as Report;

  test("holds every scenario once, in the oracle's order", () => {
    const report = mergeShardReports([shard(["b"]), shard(["a", "c"])], ["a", "b", "c"]);
    expect(report.scenarios.map((scenario) => scenario.name)).toEqual(["a", "b", "c"]);
    expect(report.generatedAt).toBe("2026-12-26T00:02:00Z");
  });

  test("is refused unless the shards passed, agree and are complete", () => {
    const merge = (...shards: Report[]) => () => mergeShardReports(shards, ["a", "b"]);
    expect(merge()).toThrow("no shard");
    expect(merge(shard(["a"]))).toThrow("b is in the shards 0 times");
    expect(merge(shard(["a", "b"]), shard(["b"]))).toThrow("b is in the shards 2 times");
    expect(merge(shard(["a", "b", "z"]))).toThrow("unknown scenario");
    expect(merge(shard(["a"]), shard(["b"], { commit: "other" }))).toThrow("differ");
    expect(merge(shard(["a"], { passed: false }), shard(["b"], { passed: false }))).toThrow("pass");
  });

  test("names its run and says that it has no frame times", () => {
    const report = shard([]);
    expect(renderReport(report)).not.toContain("CI run");
    report.source = { publishedCommit: "merged", runUrl: "https://example.test/runs/7" };
    const html = renderReport(report);
    expect(html).toContain('href="https://example.test/runs/7"');
    expect(html).toContain("commit head and published with commit merged");
    expect(html).toContain("no frame times");
  });
});
