import { afterEach, describe, expect, it, vi } from "vitest";
import parseTextTrackToElements from "../../../../../../src/main_thread/text_displayer/html/html_parsers.ts";
import HTMLTextDisplayer from "../../../../../../src/main_thread/text_displayer/html/html_text_displayer.ts";
import TextTrackCuesStore from "../../../../../../src/main_thread/text_displayer/html/text_track_cues_store.ts";
import type { ITextDisplayerData } from "../../../../../../src/main_thread/text_displayer/types.ts";

vi.mock("../../../../../../src/main_thread/text_displayer/html/html_parsers.ts");

describe("HTMLTextDisplayer - append window", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
    vi.mocked(parseTextTrackToElements).mockReturnValueOnce(
      input.map(([start, end]) => ({
        start,
        end,
        element: document.createElement("span"),
      })),
    );
    // Observe the stored cues without starting the HTML refresh timer.
    const insert = vi
      .spyOn(TextTrackCuesStore.prototype, "insert")
      .mockImplementation(() => undefined);
    const displayer = new HTMLTextDisplayer(
      document.createElement("video"),
      document.createElement("div"),
    );
    const ranges = displayer.pushTextData({
      timestampOffset: 0,
      appendWindow,
      chunk: { data: "", type: "vtt", initTimescale: null },
    });
    expect(insert.mock.calls[0][0].map(({ start, end }) => [start, end])).toEqual(
      expected,
    );
    // Without segment times, the range is inferred from the filtered cues.
    expect(ranges).toEqual([
      { start: expected[0][0], end: expected[expected.length - 1][1] },
    ]);
  });
});
