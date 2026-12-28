import { describe, it, expect } from "vitest";
import clearTimelineFromPosition from "../../../../../../src/parsers/manifest/utils/clear_timeline_from_position.ts";
import type { IIndexSegment } from "../../../../../../src/parsers/manifest/utils/index_helpers.ts";

describe("Manifest Parsers utils - clearTimelineFromPosition", () => {
  it("should not remove anything if the first segment starts at the position", () => {
    const timeline: IIndexSegment[] = [{ start: 30, duration: 10, repeatCount: 2 }];
    expect(clearTimelineFromPosition(timeline, 30)).toEqual(0);
    expect(timeline).toEqual([{ start: 30, duration: 10, repeatCount: 2 }]);
  });

  it("should count every repetition of a run removed before the next run", () => {
    const timeline: IIndexSegment[] = [
      { start: 0, duration: 10, repeatCount: 2 },
      { start: 30, duration: 10, repeatCount: 0 },
    ];
    expect(clearTimelineFromPosition(timeline, 30)).toEqual(3);
    expect(timeline).toEqual([{ start: 30, duration: 10, repeatCount: 0 }]);
  });

  it("should add a fully expired last run to the segments already removed", () => {
    const timeline: IIndexSegment[] = [
      { start: 0, duration: 10, repeatCount: 0 },
      { start: 10, duration: 10, repeatCount: 2 },
    ];
    expect(clearTimelineFromPosition(timeline, 45)).toEqual(4);
    expect(timeline).toEqual([]);
  });

  it("should count several runs removed one after the other", () => {
    const timeline: IIndexSegment[] = [
      { start: 0, duration: 10, repeatCount: 1 },
      { start: 20, duration: 5, repeatCount: 3 },
      { start: 40, duration: 10, repeatCount: 4 },
    ];
    // 2 + 4 segments for the first two runs, 2 more from the last one
    expect(clearTimelineFromPosition(timeline, 55)).toEqual(8);
    expect(timeline).toEqual([{ start: 60, duration: 10, repeatCount: 2 }]);
  });

  it("should replace a partially expired run without mutating it", () => {
    const firstRun = Object.freeze({ start: 0, duration: 10, repeatCount: 0 });
    const secondRun = Object.freeze({ start: 10, duration: 10, repeatCount: 4 });
    const timeline: Array<Readonly<IIndexSegment>> = [firstRun, secondRun];
    expect(clearTimelineFromPosition(timeline, 25)).toEqual(3);
    expect(timeline).toEqual([{ start: 30, duration: 10, repeatCount: 2 }]);
    expect(timeline[0]).not.toBe(secondRun);
    expect(secondRun).toEqual({ start: 10, duration: 10, repeatCount: 4 });
  });

  it("should stop at a run with an unknown repeat count", () => {
    const timeline: IIndexSegment[] = [
      { start: 0, duration: 10, repeatCount: 0 },
      { start: 10, duration: 10, repeatCount: -1 },
    ];
    expect(clearTimelineFromPosition(timeline, 50)).toEqual(1);
    expect(timeline).toEqual([{ start: 10, duration: 10, repeatCount: -1 }]);
  });
});
