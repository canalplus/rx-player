import { describe, expect, it } from "vitest";
import constructTimelineFromPreviousTimeline from "../../../../../../../../../src/parsers/manifest/dash/common/indexes/timeline/construct_timeline_from_previous_timeline.ts";
import type { ITNode } from "../../../../../../../../../src/utils/xml-parser.ts";
import { parseXml } from "../../../../../../../../../src/utils/xml-parser.ts";

describe("constructTimelineFromPreviousTimeline", () => {
  it("removes repetitions from the beginning without changing the previous timeline", () => {
    const previous = [{ start: 0, duration: 2, repeatCount: 2 }];
    const elements = parseXml('<S t="2" d="2" r="1"/>') as ITNode[];

    expect(constructTimelineFromPreviousTimeline(elements, previous)).toEqual([
      { start: 2, duration: 2, repeatCount: 1 },
    ]);
    expect(previous).toEqual([{ start: 0, duration: 2, repeatCount: 2 }]);
  });

  it("uses the updated repeat count to infer the next segment's start time", () => {
    const previous = [{ start: 0, duration: 2, repeatCount: 2 }];
    const elements = parseXml('<S t="0" d="2" r="3"/><S d="4"/>') as ITNode[];

    expect(constructTimelineFromPreviousTimeline(elements, previous)).toEqual([
      { start: 0, duration: 2, repeatCount: 3 },
      { start: 8, duration: 4, repeatCount: 0 },
    ]);
    expect(previous).toEqual([{ start: 0, duration: 2, repeatCount: 2 }]);
  });

  it("leaves the previous timeline unchanged when falling back to a full parse", () => {
    const previous = [{ start: 0, duration: 2, repeatCount: 2 }];
    const elements = parseXml('<S t="2" d="4"/>') as ITNode[];

    expect(constructTimelineFromPreviousTimeline(elements, previous)).toEqual([
      { start: 2, duration: 4, repeatCount: 0 },
    ]);
    expect(previous).toEqual([{ start: 0, duration: 2, repeatCount: 2 }]);
  });
});
