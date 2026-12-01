import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../src/log.ts";
import {
  getMDHDTimescale,
  getSegmentsFromSidx,
  type ISidxSegment,
  extractPssh,
} from "../../../../../src/parsers/containers/isobmff/index.ts";
import {
  getKeyIdFromInitSegment,
  parseEmsgBoxes,
} from "../../../../../src/parsers/containers/isobmff/utils.ts";
import generateAudioVideoSegmentParser from "../../../../../src/transports/dash/segment_parser.ts";
import type { ISegmentContext } from "../../../../../src/transports/types.ts";
import getISOBMFFTimingInfos from "../../../../../src/transports/utils/get_isobmff_timing_infos.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");
vi.mock("../../../../../src/parsers/containers/isobmff/utils.ts");
vi.mock("../../../../../src/transports/utils/get_isobmff_timing_infos.ts");
vi.mock("../../../../../src/log.ts");

const NON_ERROR = "not an error";
const KEY_ID = new Uint8Array(16).fill(0x42);
const SEGMENT_LIST: ISidxSegment[] = [
  { time: 0, duration: 2, timescale: 1, range: [0, 99] },
];

const mediaContext: ISegmentContext = {
  segment: createSegment(),
  type: "video",
  mimeType: "video/mp4",
  isLive: false,
  periodStart: 0,
  periodEnd: undefined,
  baseCodecs: [],
  chosenCodec: undefined,
};

const parser = generateAudioVideoSegmentParser({});

function parseInit(
  mimeType: string | undefined,
  indexRange: [number, number] | undefined,
) {
  const res = parser(
    { data: new Uint8Array([0, 1, 2]), isChunked: false },
    { ...mediaContext, mimeType, segment: createSegment({ isInit: true, indexRange }) },
    undefined,
  );
  if (res.segmentType !== "init") {
    throw new Error("Expected an init segment");
  }
  return res;
}

const range: [number, number] = [0, 100];
const THROWN_VALUES = [new Error("ISOBMFF: Size out of range"), NON_ERROR];

describe("DASH - audio/video segment parser - init segments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(extractPssh).mockReturnValue([]);
    vi.mocked(getKeyIdFromInitSegment).mockReturnValue(KEY_ID);
    vi.mocked(getMDHDTimescale).mockReturnValue(90000);
    vi.mocked(getSegmentsFromSidx).mockReturnValue(SEGMENT_LIST);
  });

  for (const { mimeType, indexRange } of [
    { mimeType: "video/mp4", indexRange: range },
    { mimeType: "audio/mp4", indexRange: range },
    { mimeType: "video/mp4", indexRange: undefined },
    { mimeType: undefined, indexRange: range },
    { mimeType: undefined, indexRange: undefined },
  ]) {
    const context = `mimeType: ${String(mimeType)}, indexRange: ${String(indexRange)}`;

    it(`should give key id, timescale and segment list (${context})`, () => {
      const res = parseInit(mimeType, indexRange);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(res.initTimescale).toBe(90000);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it(`should give no key id when reading it throws an Error (${context})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(90000);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read key id from init segment",
        error,
      );
    });

    it(`should give no key id when reading it throws a string (${context})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(90000);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read key id from init segment",
        "",
      );
    });

    it(`should keep PSSH when reading the key id throws an Error (${context})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      const pssh = [{ systemId: "1077efecc0b24d02ace33c1e52e2fb4b", data: KEY_ID }];
      vi.mocked(extractPssh).mockReturnValue(pssh);
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: undefined, initData: pssh },
      ]);
    });

    it(`should keep PSSH when reading the key id throws a string (${context})`, () => {
      const pssh = [{ systemId: "1077efecc0b24d02ace33c1e52e2fb4b", data: KEY_ID }];
      vi.mocked(extractPssh).mockReturnValue(pssh);
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: undefined, initData: pssh },
      ]);
    });

    it(`should give no timescale when reading it throws an Error (${context})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.initTimescale).toBe(undefined);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read mdhd timescale from segment",
        error,
      );
    });

    it(`should give no timescale when reading it throws a string (${context})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType, indexRange);
      expect(res.initTimescale).toBe(undefined);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(res.segmentList).toBe(SEGMENT_LIST);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read mdhd timescale from segment",
        "",
      );
    });
  }

  for (const thrown of THROWN_VALUES) {
    const loggedErr = thrown instanceof Error ? thrown : "";

    it(`should rethrow ${String(thrown)} for an announced video/mp4 sidx`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        parseInit("video/mp4", [0, 100]);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should rethrow ${String(thrown)} for an announced audio/mp4 sidx`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        parseInit("audio/mp4", [0, 100]);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should ignore an unreadable sidx for MP4 without an index range (${String(thrown)})`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit("video/mp4", undefined);
      expect(res.segmentList).toBe(undefined);
      expect(res.initTimescale).toBe(90000);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read sidx from segment",
        loggedErr,
      );
    });

    it(`should tolerate unreadable boxes for MP4 without an index range (${String(thrown)})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit("video/mp4", undefined);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(3);
    });

    it(`should ignore an unreadable sidx for an unknown container with an index range (${String(thrown)})`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined, [0, 100]);
      expect(res.segmentList).toBe(undefined);
      expect(res.initTimescale).toBe(90000);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read sidx from segment",
        loggedErr,
      );
    });

    it(`should tolerate unreadable boxes for an unknown container with an index range (${String(thrown)})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined, [0, 100]);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(3);
    });

    it(`should ignore an unreadable sidx for an unknown container without an index range (${String(thrown)})`, () => {
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined, undefined);
      expect(res.segmentList).toBe(undefined);
      expect(res.initTimescale).toBe(90000);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read sidx from segment",
        loggedErr,
      );
    });

    it(`should tolerate unreadable boxes for an unknown container without an index range (${String(thrown)})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw thrown;
      });
      vi.mocked(getSegmentsFromSidx).mockImplementation(() => {
        throw thrown;
      });
      const res = parseInit(undefined, undefined);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(undefined);
      expect(res.segmentList).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(3);
    });
  }

  it("should not read the sidx with a webm container", () => {
    const res = parseInit("video/webm", [0, 100]);
    expect(getSegmentsFromSidx).not.toHaveBeenCalled();
    expect(getMDHDTimescale).not.toHaveBeenCalled();
    expect(res.segmentList).toBe(undefined);
  });
});

describe("DASH - audio/video segment parser - media segments", () => {
  const timingInfos = { time: 1, duration: 2 };
  const emsg = {
    schemeIdUri: "urn:test",
    value: "1",
    timescale: 1000,
    presentationTimeDelta: 0,
    eventDuration: 1000,
    id: 1,
    messageData: new Uint8Array(0),
  };

  function parseMedia() {
    const res = parser(
      { data: new Uint8Array([0, 1, 2]), isChunked: false },
      {
        ...mediaContext,
        segment: createSegment({ privateInfos: { isEMSGWhitelisted: () => true } }),
      },
      90000,
    );
    if (res.segmentType !== "media") {
      throw new Error("Expected a media segment");
    }
    return res;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(extractPssh).mockReturnValue([]);
    vi.mocked(getISOBMFFTimingInfos).mockReturnValue(timingInfos);
    vi.mocked(parseEmsgBoxes).mockReturnValue([emsg]);
  });

  it("should give events and timing information", () => {
    const res = parseMedia();
    expect(res.inbandEvents).toEqual([{ type: "emsg", value: emsg }]);
    expect(res.chunkInfos).toBe(timingInfos);
    expect(getKeyIdFromInitSegment).not.toHaveBeenCalled();
  });

  it("should read the timescale from mdhd when none was supplied", () => {
    const data = new Uint8Array([0, 1, 2]);
    vi.mocked(getMDHDTimescale).mockReturnValue(48000);
    parser({ data, isChunked: false }, mediaContext, undefined);
    expect(getISOBMFFTimingInfos).toHaveBeenCalledWith(
      data,
      false,
      mediaContext.segment,
      48000,
    );
    expect(getMDHDTimescale).toHaveBeenCalledOnce();
  });

  it("should pass on an undefined timescale when there is no mdhd", () => {
    const data = new Uint8Array([0, 1, 2]);
    vi.mocked(getMDHDTimescale).mockReturnValue(undefined);
    parser({ data, isChunked: false }, mediaContext, undefined);
    expect(getISOBMFFTimingInfos).toHaveBeenCalledWith(
      data,
      false,
      mediaContext.segment,
      undefined,
    );
    expect(getMDHDTimescale).toHaveBeenCalledOnce();
  });

  it("should use the supplied timescale without reading mdhd", () => {
    const data = new Uint8Array([0, 1, 2]);
    vi.mocked(getMDHDTimescale).mockReturnValue(48000);
    parser({ data, isChunked: false }, mediaContext, 90000);
    expect(getISOBMFFTimingInfos).toHaveBeenCalledWith(
      data,
      false,
      mediaContext.segment,
      90000,
    );
    expect(getMDHDTimescale).not.toHaveBeenCalled();
  });

  it("should still parse media if the fallback timescale cannot be read", () => {
    const data = new Uint8Array([0, 1, 2]);
    const error = new Error("ISOBMFF: Size out of range");
    vi.mocked(getMDHDTimescale).mockImplementation(() => {
      throw error;
    });
    const res = parser({ data, isChunked: false }, mediaContext, undefined);
    expect(res.segmentType).toBe("media");
    expect(getISOBMFFTimingInfos).toHaveBeenCalledWith(
      data,
      false,
      mediaContext.segment,
      undefined,
    );
    expect(log.warn).toHaveBeenCalledWith(
      "dash",
      "Could not read mdhd timescale from segment",
      error,
    );
  });

  for (const thrown of THROWN_VALUES) {
    it(`should give no event but timing information if emsg cannot be read (thrown: ${String(thrown)})`, () => {
      vi.mocked(parseEmsgBoxes).mockImplementation(() => {
        throw thrown;
      });
      const res = parseMedia();
      expect(res.inbandEvents).toBe(undefined);
      expect(res.chunkInfos).toBe(timingInfos);
      expect(log.warn).toHaveBeenCalledWith(
        "dash",
        "Could not read emsg boxes from segment",
        thrown instanceof Error ? thrown : "",
      );
    });
  }
});
