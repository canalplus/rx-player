import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../src/log.ts";
import {
  getMDHDTimescale,
  getSegmentsFromSidx,
  type ISidxSegment,
} from "../../../../../src/parsers/containers/isobmff/index.ts";
import generateTextTrackParser from "../../../../../src/transports/dash/text_parser.ts";
import type {
  ISegmentContext,
  ITextTrackSegmentData,
} from "../../../../../src/transports/types.ts";
import getISOBMFFTimingInfos from "../../../../../src/transports/utils/get_isobmff_timing_infos.ts";
import { getISOBMFFEmbeddedTextTrackData } from "../../../../../src/transports/utils/parse_text_track.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");
vi.mock("../../../../../src/transports/utils/get_isobmff_timing_infos.ts");
vi.mock("../../../../../src/transports/utils/parse_text_track.ts");
vi.mock("../../../../../src/log.ts");

const range: [number, number] = [0, 100];
const SEGMENT_LIST: ISidxSegment[] = [
  { time: 0, duration: 2, timescale: 1, range: [0, 99] },
];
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

const parser = generateTextTrackParser({});

function parseInit(indexRange: [number, number] | undefined) {
  const res = parser(
    { data: new Uint8Array([0, 1, 2]), isChunked: false },
    { ...mediaContext, segment: createSegment({ isInit: true, indexRange }) },
    undefined,
  );
  if (res.segmentType !== "init") {
    throw new Error("Expected an init segment");
  }
  return res;
}

describe("DASH - text track parser - ISOBMFF init segments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getMDHDTimescale).mockReturnValue(1000);
    vi.mocked(getSegmentsFromSidx).mockReturnValue(SEGMENT_LIST);
  });

  for (const indexRange of [range, undefined]) {
    it(`should give timescale and segment list (indexRange: ${String(indexRange)})`, () => {
      const res = parseInit(indexRange);
      expect(res.initTimescale).toBe(1000);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).not.toHaveBeenCalled();
    });
  }

  for (const thrown of THROWN_VALUES) {
    const loggedErr = thrown instanceof Error ? thrown : "";

    it(`should throw what reading the sidx threw if a sidx is announced (thrown: ${String(thrown)})`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        parseInit([0, 100]);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should give no segment list if the sidx cannot be read and none is announced (thrown: ${String(thrown)})`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined);
      expect(res.segmentList).toBe(undefined);
      expect(res.initTimescale).toBe(1000);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read sidx from text segment",
        loggedErr,
      );
    });

    it(`should keep the announced sidx when mdhd is unreadable (thrown: ${String(thrown)})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit([0, 100]);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read mdhd timescale from text segment",
        loggedErr,
      );
    });

    it(`should keep an unannounced sidx when mdhd is unreadable (thrown: ${String(thrown)})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read mdhd timescale from text segment",
        loggedErr,
      );
    });

    it(`should not throw if nothing can be read and no sidx is announced (thrown: ${String(thrown)})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(2);
    });
  }
});

describe("DASH - text track parser - ISOBMFF media segments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getISOBMFFTimingInfos).mockReturnValue({ time: 1, duration: 2 });
  });

  it("should give the text data", () => {
    const textData: ITextTrackSegmentData = {
      data: "",
      type: "ttml",
      initTimescale: 1000,
    };
    vi.mocked(getISOBMFFEmbeddedTextTrackData).mockReturnValue(textData);
    const res = parser(
      { data: new Uint8Array([0, 1, 2]), isChunked: false },
      mediaContext,
      1000,
    );
    expect(res.segmentType).toBe("media");
    expect(res.segmentType === "media" && res.chunkData).toBe(textData);
  });

  for (const thrown of THROWN_VALUES) {
    it(`should throw what reading the text data threw (thrown: ${String(thrown)})`, () => {
      vi.mocked(getISOBMFFEmbeddedTextTrackData).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        parser({ data: new Uint8Array([0, 1, 2]), isChunked: false }, mediaContext, 1000);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });
  }
});
