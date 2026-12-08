import { beforeEach, describe, expect, it, vi } from "vitest";
import addTextTrack from "../../../../../../src/compat/add_text_track.ts";
import parseTextTrackToCues from "../../../../../../src/main_thread/text_displayer/native/native_parsers.ts";
import NativeTextDisplayer from "../../../../../../src/main_thread/text_displayer/native/native_text_displayer.ts";
import type { ITextDisplayerData } from "../../../../../../src/main_thread/text_displayer/types.ts";

vi.mock("../../../../../../src/compat/add_text_track.ts");
vi.mock("../../../../../../src/main_thread/text_displayer/native/native_parsers.ts");

describe("NativeTextDisplayer - append window", () => {
  const addCue = vi.fn<(cue: VTTCue) => void>();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(addTextTrack).mockReturnValue({
      track: { cues: [], addCue } as unknown as TextTrack,
      trackElement: undefined,
    });
  });

  it.each([
    {
      name: "keeps all cues inside the window",
      input: [
        [2, 4],
        [6, 8],
      ],
      expected: [
        [2, 4],
        [6, 8],
      ],
    },
    {
      name: "keeps the last valid cue before removing later ones",
      input: [
        [2, 4],
        [6, 8],
        [10, 12],
        [12, 14],
      ],
      expected: [
        [2, 4],
        [6, 8],
      ],
    },
    {
      name: "clips the last cue crossing the window end",
      input: [
        [2, 4],
        [8, 12],
      ],
      expected: [
        [2, 4],
        [8, 10],
      ],
    },
    {
      name: "removes all cues starting at or after the window end",
      input: [
        [10, 12],
        [12, 14],
      ],
      expected: [],
    },
    { name: "keeps a single valid cue", input: [[2, 4]], expected: [[2, 4]] },
    { name: "handles an empty cue list", input: [], expected: [] },
  ])("$name", ({ input, expected }) => {
    const cues = input.map(([startTime, endTime]) => ({ startTime, endTime }) as VTTCue);
    vi.mocked(parseTextTrackToCues).mockReturnValue(cues);
    const displayer = new NativeTextDisplayer(document.createElement("video"));
    const ranges = displayer.pushTextData({
      timestampOffset: 0,
      appendWindow: [1, 10],
      chunk: { start: 0, end: 15, data: "", type: "vtt", initTimescale: null },
    });
    expect(addCue.mock.calls.map(([cue]) => [cue.startTime, cue.endTime])).toEqual(
      expected,
    );
    expect(ranges).toEqual([{ start: 1, end: 10 }]);
  });

  const input = [
    [0, 2],
    [2, 5],
    [4, 6],
    [8, 12],
    [12, 14],
  ];
  const startOnly = [
    [5, 6],
    [8, 12],
    [12, 14],
  ];
  const endOnly = [
    [0, 2],
    [2, 5],
    [4, 6],
    [8, 10],
  ];
  it.each<{
    name: string;
    appendWindow: ITextDisplayerData["appendWindow"];
    expected: number[][];
  }>([
    {
      name: "applies only the start boundary",
      appendWindow: [5, Infinity],
      expected: startOnly,
    },
    { name: "applies only the end boundary", appendWindow: [0, 10], expected: endOnly },
    {
      name: "defaults an unspecified end",
      appendWindow: [5, undefined],
      expected: startOnly,
    },
    {
      name: "defaults an unspecified start",
      appendWindow: [undefined, 10],
      expected: endOnly,
    },
    {
      name: "applies both boundaries",
      appendWindow: [5, 10],
      expected: [
        [5, 6],
        [8, 10],
      ],
    },
    {
      name: "keeps cues with the default window",
      appendWindow: [undefined, undefined],
      expected: input,
    },
  ])("$name", ({ appendWindow, expected }) => {
    vi.mocked(parseTextTrackToCues).mockReturnValue(
      input.map(([startTime, endTime]) => ({ startTime, endTime }) as VTTCue),
    );
    const displayer = new NativeTextDisplayer(document.createElement("video"));
    const ranges = displayer.pushTextData({
      timestampOffset: 0,
      appendWindow,
      chunk: { data: "", type: "vtt", initTimescale: null },
    });
    expect(addCue.mock.calls.map(([cue]) => [cue.startTime, cue.endTime])).toEqual(
      expected,
    );
    // Without segment times, the range is inferred from the filtered cues.
    expect(ranges).toEqual([
      { start: expected[0][0], end: expected[expected.length - 1][1] },
    ]);
  });
});
