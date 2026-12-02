import { describe, it, expect, vi, afterEach } from "vitest";
import { createBox } from "../../../../../../src/parsers/containers/isobmff/create_box.ts";
import parseMp4EmbeddedWebVtt from "../../../../../../src/parsers/texttracks/webvtt/parse_mp4_embedded_wvtt.ts";
import { concat, itobe4, itobe8 } from "../../../../../../src/utils/byte_parsing.ts";
import { strToUtf8 } from "../../../../../../src/utils/string_parsing.ts";

const logWarn = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../src/log", () => ({
  default: { warn: logWarn, debug: vi.fn(), error: logError, info: vi.fn() },
}));

/** A `free` box announcing a size of 5, smaller than its header. */
const BAD_BOX = concat(itobe4(5), strToUtf8("free"));

/**
 * Build a `vttc` box with the given text.
 * @param {string} text
 * @returns {Uint8Array}
 */
function createVttc(text: string): Uint8Array {
  return createBox("vttc", createBox("payl", strToUtf8(text)));
}

/**
 * Build a `moof` box whose `traf` has one sample per given sample.
 * @param {number} decodeTime
 * @param {Array.<Object>} samples
 * @param {Uint8Array} [beforeTraf] - Data put in `moof` before its `traf`.
 * @returns {Uint8Array}
 */
function createMoof(
  decodeTime: number,
  samples: Array<{ duration: number; size: number }>,
  beforeTraf: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const tfdt = createBox("tfdt", concat([0, 0, 0, 0], itobe4(decodeTime)));
  return createBox(
    "moof",
    concat(beforeTraf, createBox("traf", concat(tfdt, createTrun(samples)))),
  );
}

function createTrun(
  samples: Array<{ duration: number; size: number }>,
  dataOffset?: number,
): Uint8Array {
  return createBox(
    "trun",
    concat(
      [0, 0, 0x03, dataOffset === undefined ? 0 : 1],
      itobe4(samples.length),
      dataOffset === undefined ? [] : itobe4(dataOffset),
      ...samples.map((s) => concat(itobe4(s.duration), itobe4(s.size))),
    ),
  );
}

function cueProducer(cue: { start: number; end: number; payload: string[] }) {
  return { start: cue.start, end: cue.end, payload: cue.payload };
}

describe("parseMp4EmbeddedWebVtt", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  const vttc1 = createVttc("first");
  const vttc2 = createVttc("second");
  const firstSegment = concat(
    createMoof(1000, [{ duration: 500, size: vttc1.length }]),
    createBox("mdat", vttc1),
  );
  const firstCue = { start: 1, end: 1.5, payload: ["first"] };

  it("should parse cues", () => {
    const data = createBox("mdat", concat(vttc1, vttc2));
    const moof = createMoof(1000, [
      { duration: 500, size: vttc1.length },
      { duration: 250, size: vttc2.length },
    ]);
    expect(parseMp4EmbeddedWebVtt(concat(moof, data), 1000, 0, cueProducer)).toEqual([
      firstCue,
      { start: 1.5, end: 1.75, payload: ["second"] },
    ]);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("uses each moof's own decode time and media data", () => {
    const secondSegment = concat(
      createMoof(3000, [{ duration: 250, size: vttc2.length }]),
      createBox("mdat", vttc2),
    );
    expect(
      parseMp4EmbeddedWebVtt(concat(firstSegment, secondSegment), 1000, 0, cueProducer),
    ).toEqual([firstCue, { start: 3, end: 3.25, payload: ["second"] }]);
  });

  it("locates runs from their moof and continues a run with no explicit offset", () => {
    const third = createVttc("third");
    const tfhd = createBox("tfhd", concat([0, 0x02, 0, 0], itobe4(1)));
    const tfdt = createBox("tfdt", concat([0, 0, 0, 0], itobe4(3000)));
    const makeMoof = (firstRunOffset: number, lastRunOffset: number) =>
      createBox(
        "moof",
        createBox(
          "traf",
          concat(
            tfhd,
            tfdt,
            createTrun([{ duration: 250, size: vttc1.length }], firstRunOffset),
            createTrun([{ duration: 250, size: vttc2.length }]),
            createTrun([{ duration: 250, size: third.length }], lastRunOffset),
          ),
        ),
      );
    const prefix = Uint8Array.of(1, 2, 3);
    const firstMdat = createBox("mdat", concat(prefix, vttc1, vttc2));
    const moofLength = makeMoof(0, 0).length;
    const moof = makeMoof(
      moofLength + 8 + prefix.length,
      moofLength + firstMdat.length + 8,
    );
    const segment = concat(firstSegment, moof, firstMdat, createBox("mdat", third));
    expect(parseMp4EmbeddedWebVtt(segment, 1000, 0, cueProducer)).toEqual([
      firstCue,
      { start: 3, end: 3.25, payload: ["first"] },
      { start: 3.25, end: 3.5, payload: ["second"] },
      { start: 3.5, end: 3.75, payload: ["third"] },
    ]);
  });

  it("keeps a malformed cue box within its declared sample", () => {
    const truncatedBox = concat(itobe4(8 + vttc2.length), strToUtf8("vttc"));
    const moof = createMoof(1000, [
      { duration: 500, size: truncatedBox.length },
      { duration: 250, size: vttc2.length },
    ]);
    const mdat = createBox("mdat", concat(truncatedBox, vttc2));
    expect(parseMp4EmbeddedWebVtt(concat(moof, mdat), 1000, 0, cueProducer)).toEqual([
      { start: 1.5, end: 1.75, payload: ["second"] },
    ]);
  });

  it("should parse an extended vttc followed by a regular vttc in the same sample", () => {
    // Fail on lost box alignment instead of letting the old loop run indefinitely.
    logError.mockImplementation(() => {
      throw new Error("Unexpected WebVTT parsing error");
    });
    const payload = createBox("payl", strToUtf8("first"));
    const extendedVttc = concat(
      itobe4(1),
      strToUtf8("vttc"),
      itobe8(16 + payload.length),
      payload,
    );
    const sample = concat(extendedVttc, vttc2);
    const moof = createMoof(1000, [{ duration: 500, size: sample.length }]);
    expect(
      parseMp4EmbeddedWebVtt(
        concat(moof, createBox("mdat", sample)),
        1000,
        0,
        cueProducer,
      ),
    ).toEqual([firstCue, { start: 1, end: 1.5, payload: ["second"] }]);
  });

  for (const name of ["vttc", "vtte"]) {
    it(`should skip an empty extended ${name} between regular cues`, () => {
      logError.mockImplementation(() => {
        throw new Error("Unexpected WebVTT parsing error");
      });
      const emptyBox = concat(itobe4(1), strToUtf8(name), itobe8(16));
      const moof = createMoof(1000, [
        { duration: 500, size: vttc1.length },
        { duration: 250, size: emptyBox.length },
        { duration: 500, size: vttc2.length },
      ]);
      expect(
        parseMp4EmbeddedWebVtt(
          concat(moof, createBox("mdat", concat(vttc1, emptyBox, vttc2))),
          1000,
          0,
          cueProducer,
        ),
      ).toEqual([firstCue, { start: 1.75, end: 2.25, payload: ["second"] }]);
    });
  }

  it("should keep cues read before a later moof with a size smaller than its header", () => {
    const data = concat(
      firstSegment,
      createMoof(1500, [{ duration: 500, size: vttc2.length }], BAD_BOX),
      createBox("mdat", vttc2),
    );
    expect(parseMp4EmbeddedWebVtt(data, 1000, 0, cueProducer)).toEqual([firstCue]);
    expect(logWarn).toHaveBeenCalledWith(
      "vtt",
      "Could not read further trun samples",
      new Error("ISOBMFF: Size out of range"),
    );
  });

  it("should keep cues read before a later box with a size smaller than its header", () => {
    const data = concat(
      firstSegment,
      BAD_BOX,
      createMoof(1500, [{ duration: 500, size: vttc2.length }]),
    );
    expect(parseMp4EmbeddedWebVtt(data, 1000, 0, cueProducer)).toEqual([firstCue]);
    expect(logWarn).toHaveBeenCalledWith(
      "vtt",
      "Could not read further trun samples",
      new Error("ISOBMFF: Size out of range"),
    );
  });

  it("should throw when the first moof has a box with a size smaller than its header", () => {
    const data = concat(
      createMoof(1000, [{ duration: 500, size: vttc1.length }], BAD_BOX),
      createBox("mdat", vttc1),
    );
    expect(() => parseMp4EmbeddedWebVtt(data, 1000, 0, cueProducer)).toThrow(
      "ISOBMFF: Size out of range",
    );
  });
});
