import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../src/log.ts";
import {
  getMDHDTimescale,
  extractPssh,
} from "../../../../../src/parsers/containers/isobmff/index.ts";
import { getKeyIdFromInitSegment } from "../../../../../src/parsers/containers/isobmff/utils.ts";
import segmentParser from "../../../../../src/transports/local/segment_parser.ts";
import type { ISegmentContext } from "../../../../../src/transports/types.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");
vi.mock("../../../../../src/parsers/containers/isobmff/utils.ts");
vi.mock("../../../../../src/log.ts");

const NON_ERROR = "not an error";
const KEY_ID = new Uint8Array(16).fill(0x42);

function parseInit(mimeType: string | undefined) {
  const context: ISegmentContext = {
    segment: createSegment({ isInit: true }),
    type: "video",
    mimeType,
    isLive: false,
    periodStart: 0,
    periodEnd: undefined,
    baseCodecs: [],
    chosenCodec: undefined,
  };
  const res = segmentParser(
    { data: new Uint8Array([0, 1, 2]), isChunked: false },
    context,
    undefined,
  );
  if (res.segmentType !== "init") {
    throw new Error("Expected an init segment");
  }
  return res;
}

describe("local - segment parser - init segments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(extractPssh).mockReturnValue([]);
    vi.mocked(getKeyIdFromInitSegment).mockReturnValue(KEY_ID);
    vi.mocked(getMDHDTimescale).mockReturnValue(90000);
  });

  for (const mimeType of ["video/mp4", undefined]) {
    it(`should give key id and timescale (mimeType: ${String(mimeType)})`, () => {
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(res.initTimescale).toBe(90000);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it(`should give no key id when reading it throws an Error (mimeType: ${String(mimeType)})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(90000);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read key id from init segment",
        error,
      );
    });

    it(`should give no key id when reading it throws a string (mimeType: ${String(mimeType)})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(90000);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read key id from init segment",
        "",
      );
    });

    it(`should keep PSSH when reading the key id throws an Error (mimeType: ${String(mimeType)})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      const pssh = [{ systemId: "1077efecc0b24d02ace33c1e52e2fb4b", data: KEY_ID }];
      vi.mocked(extractPssh).mockReturnValue(pssh);
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: undefined, initData: pssh },
      ]);
    });

    it(`should keep PSSH when reading the key id throws a string (mimeType: ${String(mimeType)})`, () => {
      const pssh = [{ systemId: "1077efecc0b24d02ace33c1e52e2fb4b", data: KEY_ID }];
      vi.mocked(extractPssh).mockReturnValue(pssh);
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: undefined, initData: pssh },
      ]);
    });

    it(`should give no timescale when reading it throws an Error (mimeType: ${String(mimeType)})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType);
      expect(res.initTimescale).toBe(undefined);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read mdhd timescale from segment",
        error,
      );
    });

    it(`should give no timescale when reading it throws a string (mimeType: ${String(mimeType)})`, () => {
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType);
      expect(res.initTimescale).toBe(undefined);
      expect(res.protectionData).toEqual([
        { initDataType: "cenc", keyId: KEY_ID, initData: [] },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read mdhd timescale from segment",
        "",
      );
    });

    it(`should still parse when both readers throw an Error (mimeType: ${String(mimeType)})`, () => {
      const error = new Error("ISOBMFF: Size out of range");
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw error;
      });
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw error;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(2);
    });

    it(`should still parse when both readers throw a string (mimeType: ${String(mimeType)})`, () => {
      vi.mocked(getKeyIdFromInitSegment).mockImplementation(() => {
        throw NON_ERROR;
      });
      vi.mocked(getMDHDTimescale).mockImplementation(() => {
        throw NON_ERROR;
      });
      const res = parseInit(mimeType);
      expect(res.protectionData).toEqual([]);
      expect(res.initTimescale).toBe(undefined);
      expect(log.warn).toHaveBeenCalledTimes(2);
    });
  }
});
