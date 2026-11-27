import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../src/log.ts";
import { getMDHDTimescale } from "../../../../../src/parsers/containers/isobmff/index.ts";
import textTrackParser from "../../../../../src/transports/local/text_parser.ts";
import type { ISegmentContext } from "../../../../../src/transports/types.ts";
import getISOBMFFTimingInfos from "../../../../../src/transports/utils/get_isobmff_timing_infos.ts";
import { getISOBMFFEmbeddedTextTrackData } from "../../../../../src/transports/utils/parse_text_track.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");
vi.mock("../../../../../src/transports/utils/get_isobmff_timing_infos.ts");
vi.mock("../../../../../src/transports/utils/parse_text_track.ts");
vi.mock("../../../../../src/log.ts");

const THROWN_VALUES = [new Error("ISOBMFF: Size out of range"), "not an error"];

const mediaContext: ISegmentContext = {
  segment: createSegment(),
  type: "text",
  mimeType: "application/mp4",
  isLive: false,
  periodStart: 0,
  periodEnd: undefined,
  baseCodecs: [],
  chosenCodec: "stpp",
};

describe("local - text track parser - ISOBMFF segments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getMDHDTimescale).mockReturnValue(1000);
    vi.mocked(getISOBMFFTimingInfos).mockReturnValue({ time: 1, duration: 2 });
  });

  it("should give the timescale of an init segment", () => {
    const res = textTrackParser(
      { data: new Uint8Array([0, 1, 2]), isChunked: false },
      { ...mediaContext, segment: createSegment({ isInit: true }) },
      undefined,
    );
    expect(res.segmentType === "init" && res.initTimescale).toBe(1000);
  });

  for (const thrown of THROWN_VALUES) {
    it(`should give no timescale if it cannot be read (thrown: ${String(thrown)})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      const res = textTrackParser(
        { data: new Uint8Array([0, 1, 2]), isChunked: false },
        { ...mediaContext, segment: createSegment({ isInit: true }) },
        undefined,
      );
      expect(res.segmentType).toBe("init");
      expect(res.segmentType === "init" && res.initTimescale).toBe(undefined);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read mdhd timescale from text segment",
        thrown instanceof Error ? thrown : "",
      );
    });

    it(`should throw what reading the text data threw (thrown: ${String(thrown)})`, () => {
      vi.mocked(getISOBMFFEmbeddedTextTrackData).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        textTrackParser(
          { data: new Uint8Array([0, 1, 2]), isChunked: false },
          mediaContext,
          1000,
        );
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });
  }
});
