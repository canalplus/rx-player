import { beforeEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../src/log.ts";
import {
  getDurationFromTrun,
  getTRAF,
} from "../../../../../src/parsers/containers/isobmff/index.ts";
import extractTimingsInfos from "../../../../../src/transports/smooth/extract_timings_infos.ts";
import {
  parseTfrf,
  parseTfxd,
} from "../../../../../src/transports/smooth/isobmff/index.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");
vi.mock("../../../../../src/transports/smooth/isobmff/index.ts");
vi.mock("../../../../../src/log.ts");

const THROWN_VALUES = [new Error("ISOBMFF: Size out of range"), "not an error"];

const TIMESCALE = 1000;
const data = new Uint8Array([0, 1, 2]);
const traf = new Uint8Array([3, 4, 5]);
const segment = createSegment({ time: 10, end: 12, duration: 2 });

describe("Smooth - extractTimingsInfos", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getTRAF).mockReturnValue(traf);
    vi.mocked(parseTfrf).mockReturnValue([{ time: 12000, duration: 2000 }]);
    vi.mocked(parseTfxd).mockReturnValue({ time: 10000, duration: 2000 });
    vi.mocked(getDurationFromTrun).mockReturnValue(2100);
  });

  it("should use tfxd and tfrf for live contents", () => {
    const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
    expect(res.chunkInfos).toEqual({ time: 10, duration: 2 });
    expect(res.scaledSegmentTime).toBe(10000);
    expect(res.nextSegments).toEqual([{ time: 12000, duration: 2000, timescale: 1000 }]);
    expect(parseTfrf).toHaveBeenCalledWith(traf);
    expect(parseTfxd).toHaveBeenCalledWith(traf);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("should use trun for non-live contents", () => {
    const res = extractTimingsInfos(data, false, TIMESCALE, segment, false);
    expect(res.chunkInfos).toEqual({ time: 10, duration: 2.1 });
    expect(res.nextSegments).toEqual([]);
    expect(getTRAF).not.toHaveBeenCalled();
  });

  for (const thrown of THROWN_VALUES) {
    const loggedErr = thrown instanceof Error ? thrown : "";

    describe(`when reading boxes throws ${String(thrown)}`, () => {
      it("should fall back to trun if traf cannot be read", () => {
        vi.mocked(getTRAF).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2.1 });
        expect(res.nextSegments).toEqual([]);
        expect(parseTfrf).not.toHaveBeenCalled();
        expect(parseTfxd).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith(
          "smooth",
          "could not read traf atom",
          loggedErr,
        );
      });

      it("should still use tfxd if tfrf cannot be read", () => {
        vi.mocked(parseTfrf).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2 });
        expect(res.scaledSegmentTime).toBe(10000);
        expect(res.nextSegments).toEqual([]);
        expect(log.warn).toHaveBeenCalledWith(
          "smooth",
          "could not read tfrf box",
          loggedErr,
        );
      });

      it("should still use tfrf and fall back to trun if tfxd cannot be read", () => {
        vi.mocked(parseTfxd).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2.1 });
        expect(res.nextSegments).toEqual([
          { time: 12000, duration: 2000, timescale: 1000 },
        ]);
        expect(log.warn).toHaveBeenCalledWith(
          "smooth",
          "could not read tfxd box",
          loggedErr,
        );
      });

      it("should fall back to trun if neither tfrf nor tfxd can be read", () => {
        vi.mocked(parseTfrf).mockImplementation(() => {
          throw thrown;
        });
        vi.mocked(parseTfxd).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2.1 });
        expect(res.nextSegments).toEqual([]);
        expect(log.warn).toHaveBeenCalledTimes(2);
      });

      it("should use segment timing for live content when trun is unreadable", () => {
        vi.mocked(getTRAF).mockReturnValue(null);
        vi.mocked(getDurationFromTrun).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2 });
        expect(res.scaledSegmentTime).toBe(10000);
        expect(log.warn).toHaveBeenCalledWith(
          "smooth",
          "could not read duration from trun",
          loggedErr,
        );
      });

      it("should use segment timing for on-demand content when trun is unreadable", () => {
        vi.mocked(getTRAF).mockReturnValue(null);
        vi.mocked(getDurationFromTrun).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, false);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2 });
        expect(res.scaledSegmentTime).toBe(10000);
        expect(log.warn).toHaveBeenCalledWith(
          "smooth",
          "could not read duration from trun",
          loggedErr,
        );
      });

      it("should use segment timing if neither traf nor trun can be read", () => {
        vi.mocked(getTRAF).mockImplementation(() => {
          throw thrown;
        });
        vi.mocked(getDurationFromTrun).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, false, TIMESCALE, segment, true);
        expect(res.chunkInfos).toEqual({ time: 10, duration: 2 });
        expect(res.nextSegments).toEqual([]);
      });

      it("should not read trun for chunked segments", () => {
        vi.mocked(getTRAF).mockImplementation(() => {
          throw thrown;
        });
        vi.mocked(getDurationFromTrun).mockImplementation(() => {
          throw thrown;
        });
        const res = extractTimingsInfos(data, true, TIMESCALE, segment, true);
        expect(res.chunkInfos).toBe(null);
        expect(getDurationFromTrun).not.toHaveBeenCalled();
      });
    });
  }
});
