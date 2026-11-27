import { afterEach, describe, expect, it, vi } from "vitest";
import log from "../../../../../../src/log.ts";
import parseMp4EmbeddedWebVtt from "../../../../../../src/parsers/texttracks/webvtt/parse_mp4_embedded_wvtt.ts";
import { concat, itobe4 } from "../../../../../../src/utils/byte_parsing.ts";
import { strToUtf8 } from "../../../../../../src/utils/string_parsing.ts";

vi.mock("../../../../../../src/log", () => ({
  default: { warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function createBox(name: string, ...content: Uint8Array[]): Uint8Array {
  const c = concat(...content);
  return concat(itobe4(8 + c.length), strToUtf8(name), c);
}

/** Box header with a 32-bit size of 5 (smaller than its header). */
const MALFORMED_32 = concat(itobe4(5), strToUtf8("free"), new Uint8Array(16));
/** Box header with a 64-bit size of 0 (smaller than its header). */
const MALFORMED_64 = concat(itobe4(1), strToUtf8("free"), new Uint8Array(8), 16);

function createTfdt(time: number): Uint8Array {
  return createBox("tfdt", new Uint8Array(4), itobe4(time));
}

/** trun with per-sample durations and sizes. */
function createTrun(samples: Array<{ duration: number; size: number }>, version = 0) {
  return createBox(
    "trun",
    new Uint8Array([version, 0x00, 0x03, 0x00]),
    itobe4(samples.length),
    ...samples.map(({ duration, size }) => concat(itobe4(duration), itobe4(size))),
  );
}

function createVttc(text: string): Uint8Array {
  return createBox("vttc", createBox("payl", strToUtf8(text)));
}

/**
 * Creates a moof and its mdat for the given cues, each cue being one sample.
 * @returns {Object}
 */
function createFragment(
  startTime: number,
  cues: Array<{ duration: number; text: string }>,
  trafExtra: { beforeTfdt?: Uint8Array; beforeTrun?: Uint8Array } = {},
): { moof: Uint8Array; mdat: Uint8Array } {
  const vttcs = cues.map((c) => createVttc(c.text));
  const trun = createTrun(cues.map((c, i) => ({ duration: c.duration, size: vttcs[i].length })));
  const traf = createBox(
    "traf",
    trafExtra.beforeTfdt ?? new Uint8Array(0),
    createTfdt(startTime),
    trafExtra.beforeTrun ?? new Uint8Array(0),
    trun,
  );
  return { moof: createBox("moof", traf), mdat: createBox("mdat", ...vttcs) };
}

interface ICue {
  start: number;
  end: number;
  payload: string[];
}

function parse(data: Uint8Array): ICue[] {
  return parseMp4EmbeddedWebVtt(data, 10, 0, (cue) => ({
    start: cue.start,
    end: cue.end,
    payload: cue.payload,
  }));
}

const TWO_CUES = [
  { duration: 20, text: "a" },
  { duration: 30, text: "b" },
];
const TWO_CUES_RESULT = [
  { start: 10, end: 12, payload: ["a"] },
  { start: 12, end: 15, payload: ["b"] },
];

describe("parseMp4EmbeddedWebVtt", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("should parse cues from a moof and its mdat", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    expect(parse(concat(moof, mdat))).toEqual(TWO_CUES_RESULT);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("should apply the time offset", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    const cues = parseMp4EmbeddedWebVtt(concat(moof, mdat), 10, 5, (c) => c.start);
    expect(cues).toEqual([15, 17]);
  });

  it("should skip a 32-bit size of 4 before the moof and between moof and mdat", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    expect(parse(concat(itobe4(4), moof, itobe4(4), mdat))).toEqual(TWO_CUES_RESULT);
  });

  it("should return no cue when there's no tfdt", () => {
    const vttc = createVttc("a");
    const moof = createBox(
      "moof",
      createBox("traf", createTrun([{ duration: 10, size: vttc.length }])),
    );
    expect(parse(concat(moof, createBox("mdat", vttc)))).toEqual([]);
  });

  it("should return no cue when there's no mdat", () => {
    const { moof } = createFragment(100, TWO_CUES);
    expect(parse(moof)).toEqual([]);
  });

  for (const [desc, bad] of [
    ["32-bit size of 5", MALFORMED_32],
    ["64-bit size of 0", MALFORMED_64],
  ] as const) {
    it(`should keep the cues read before an unreadable box (${desc}) after the mdat`, () => {
      const { moof, mdat } = createFragment(100, TWO_CUES);
      expect(parse(concat(moof, mdat, bad))).toEqual(TWO_CUES_RESULT);
      expect(log.warn).toHaveBeenCalledWith(
        "vtt",
        "Could not read further trun samples",
        expect.any(Error),
      );
    });
  }

  it("should keep the first fragment's cues when a later moof is unreadable inside", () => {
    const first = createFragment(100, TWO_CUES);
    const second = createFragment(200, [{ duration: 10, text: "c" }]);
    const badMoof = createBox("moof", MALFORMED_32, second.moof.subarray(8));
    expect(parse(concat(first.moof, first.mdat, badMoof, second.mdat))).toEqual(
      TWO_CUES_RESULT,
    );
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("should keep the first fragment's cues when a later moof has no traf", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    const emptyMoof = createBox("moof", createBox("mfhd", new Uint8Array(8)));
    expect(parse(concat(moof, mdat, emptyMoof))).toEqual(TWO_CUES_RESULT);
  });

  it("should return no cue when a later trun has an unsupported version", () => {
    const first = createFragment(100, TWO_CUES);
    const vttc = createVttc("c");
    const badVersionMoof = createBox(
      "moof",
      createBox("traf", createTfdt(200), createTrun([{ duration: 10, size: vttc.length }], 2)),
    );
    expect(parse(concat(first.moof, first.mdat, badVersionMoof))).toEqual([]);
  });

  it("should return no cue when the trun cannot be read but the tfdt can", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES, { beforeTrun: MALFORMED_32 });
    expect(parse(concat(moof, mdat))).toEqual([]);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("should throw when the tfdt cannot be read", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES, { beforeTfdt: MALFORMED_32 });
    expect(() => parse(concat(moof, mdat))).toThrow("ISOBMFF: Size out of range");
  });

  it("should throw on an unreadable box before the moof", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    expect(() => parse(concat(MALFORMED_32, moof, mdat))).toThrow(
      "ISOBMFF: Size out of range",
    );
  });

  it("should throw on an unreadable box between the moof and the mdat", () => {
    const { moof, mdat } = createFragment(100, TWO_CUES);
    expect(() => parse(concat(moof, MALFORMED_32, mdat))).toThrow(
      "ISOBMFF: Size out of range",
    );
  });
});
