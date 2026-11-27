import { afterEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../../src/log.ts";
import * as isobmff from "../../../../../../src/parsers/containers/isobmff/index.ts";
import patchSegment from "../../../../../../src/transports/smooth/isobmff/patch_segment.ts";
import { concat, itobe4 } from "../../../../../../src/utils/byte_parsing.ts";

const SENC_UUID = concat(
  itobe4(0xa2394f52),
  itobe4(0x5a9b4f14),
  itobe4(0xa2446c42),
  itobe4(0x7c648df4),
);

/** Creates a new Smooth media segment, with a senc box. */
function createSegment(): Uint8Array<ArrayBuffer> {
  const mfhd = isobmff.createBox("mfhd", concat(4, itobe4(1)));
  const tfhd = isobmff.createBox("tfhd", concat(4, itobe4(7)));
  const trun = isobmff.createBox(
    "trun",
    concat(
      [0, 0, 0x02, 0x01], // data offset + sample size
      itobe4(1),
      itobe4(0),
      itobe4(4),
    ),
  );
  const senc = isobmff.createBox("uuid", concat(SENC_UUID, 8));
  const traf = isobmff.createBoxWithChildren("traf", [tfhd, trun, senc]);
  const moof = isobmff.createBoxWithChildren("moof", [mfhd, traf]);
  return concat(moof, isobmff.createBox("mdat", new Uint8Array([1, 2, 3, 4])));
}

describe("Smooth - patchSegment", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should keep the senc box", () => {
    const logWarn = vi.spyOn(log, "warn");
    const withSenc = patchSegment(createSegment(), 1000);
    vi.spyOn(isobmff, "getUuidContent").mockReturnValueOnce(undefined);
    const withoutSenc = patchSegment(createSegment(), 1000);
    expect(withSenc).not.toEqual(withoutSenc);
    expect(logWarn).not.toHaveBeenCalled();
  });

  for (const thrown of [new Error("ISOBMFF: Size out of range"), "not an error"]) {
    const desc = `thrown: ${String(thrown)}`;

    it(`should patch as if there was no senc if it cannot be read (${desc})`, () => {
      const logWarn = vi.spyOn(log, "warn");
      const getUuidContent = vi
        .spyOn(isobmff, "getUuidContent")
        .mockReturnValueOnce(undefined);
      const withoutSenc = patchSegment(createSegment(), 1000);
      getUuidContent.mockImplementation(() => {
        throw thrown;
      });
      expect(patchSegment(createSegment(), 1000)).toEqual(withoutSenc);
      expect(logWarn).toHaveBeenCalledWith(
        "smooth",
        "could not read senc box",
        thrown instanceof Error ? thrown : "",
      );
    });

    it(`should rethrow errors from getBox (${desc})`, () => {
      vi.spyOn(isobmff, "getBox").mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        patchSegment(createSegment(), 1000);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should rethrow errors from getBoxContent (${desc})`, () => {
      vi.spyOn(isobmff, "getBoxContent").mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        patchSegment(createSegment(), 1000);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should rethrow errors from getBoxOffsets (${desc})`, () => {
      vi.spyOn(isobmff, "getBoxOffsets").mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        patchSegment(createSegment(), 1000);
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });
  }
});
