import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMDAT } from "../../../../../src/parsers/containers/isobmff/index.ts";
import { getISOBMFFEmbeddedTextTrackData } from "../../../../../src/transports/utils/parse_text_track.ts";
import { strToUtf8 } from "../../../../../src/utils/string_parsing.ts";
import { createSegment } from "../../../mocks/manifest.ts";

vi.mock("../../../../../src/parsers/containers/isobmff/index.ts");

const segment = createSegment();
const data = new Uint8Array([0, 1, 2]);

describe("transports utils - getISOBMFFEmbeddedTextTrackData", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  for (const codecs of ["stpp", "wvtt"]) {
    it(`should give the mdat as text (codecs: ${codecs})`, () => {
      vi.mocked(getMDAT).mockReturnValue(strToUtf8("WEBVTT\n"));
      const res = getISOBMFFEmbeddedTextTrackData(
        { segment, codecs, language: undefined },
        data,
        1000,
        { time: 1, duration: 2 },
        false,
      );
      expect(res?.data).toBe("WEBVTT\n");
      expect(getMDAT).toHaveBeenCalledWith(data);
    });

    it(`should rethrow an Error from getMDAT for ${codecs}`, () => {
      const thrown = new Error("ISOBMFF: Size out of range");
      vi.mocked(getMDAT).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        getISOBMFFEmbeddedTextTrackData(
          { segment, codecs, language: undefined },
          data,
          1000,
          { time: 1, duration: 2 },
          false,
        );
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });

    it(`should rethrow a string from getMDAT for ${codecs}`, () => {
      const thrown = "not an error";
      vi.mocked(getMDAT).mockImplementation(() => {
        throw thrown;
      });
      let error: unknown = null;
      try {
        getISOBMFFEmbeddedTextTrackData(
          { segment, codecs, language: undefined },
          data,
          1000,
          { time: 1, duration: 2 },
          false,
        );
      } catch (e) {
        error = e;
      }
      expect(error).toBe(thrown);
    });
  }
});
