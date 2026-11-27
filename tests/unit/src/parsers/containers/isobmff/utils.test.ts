import { afterEach, describe, it, expect, vi } from "vitest";
import log from "../../../../../../src/log.ts";
import {
  getTrunSamplesFromTraf,
  parseEmsgBoxes,
} from "../../../../../../src/parsers/containers/isobmff/utils.ts";
import { concat, itobe4 } from "../../../../../../src/utils/byte_parsing.ts";
import { strToUtf8 } from "../../../../../../src/utils/string_parsing.ts";

vi.mock("../../../../../../src/log", () => ({
  default: { warn: vi.fn(), debug: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

/**
 * Create an ISOBMFF box from its name and content.
 * @param {string} name
 * @param {Uint8Array} content
 * @returns {Uint8Array}
 */
function createBox(name: string, content: Uint8Array): Uint8Array {
  return concat(itobe4(8 + content.length), strToUtf8(name), content);
}

/**
 * Create a version 0 "emsg" box.
 * @param {Object} args
 * @returns {Uint8Array}
 */
function createEmsgV0(args: {
  schemeIdUri: string;
  value: string;
  id: number;
  messageData: Uint8Array;
  version?: number;
}): Uint8Array {
  return createBox(
    "emsg",
    concat(
      new Uint8Array([args.version ?? 0, 0, 0, 0]), // version + flags
      strToUtf8(args.schemeIdUri),
      new Uint8Array([0]),
      strToUtf8(args.value),
      new Uint8Array([0]),
      itobe4(1000), // timescale
      itobe4(500), // presentation_time_delta
      itobe4(2000), // event_duration
      itobe4(args.id),
      args.messageData,
    ),
  );
}

describe("parseEmsgBoxes", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("should return undefined when there's no emsg box", () => {
    const data = createBox("free", new Uint8Array([1, 2, 3]));
    expect(parseEmsgBoxes(data)).toBe(undefined);
  });

  it("should parse a single emsg box", () => {
    const messageData = new Uint8Array([1, 2, 3, 4]);
    const data = createEmsgV0({ schemeIdUri: "urn:a", value: "1", id: 7, messageData });
    expect(parseEmsgBoxes(data)).toEqual([
      {
        schemeIdUri: "urn:a",
        value: "1",
        timescale: 1000,
        presentationTimeDelta: 500,
        eventDuration: 2000,
        id: 7,
        messageData,
      },
    ]);
  });

  it("should parse multiple adjacent emsg boxes", () => {
    const data = concat(
      createEmsgV0({
        schemeIdUri: "urn:a",
        value: "1",
        id: 1,
        messageData: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      }),
      createEmsgV0({
        schemeIdUri: "urn:b",
        value: "2",
        id: 2,
        messageData: new Uint8Array([11, 12]),
      }),
      createEmsgV0({
        schemeIdUri: "urn:c",
        value: "3",
        id: 3,
        messageData: new Uint8Array([]),
      }),
    );
    const res = parseEmsgBoxes(data);
    expect(res?.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(res?.map((e) => e.schemeIdUri)).toEqual(["urn:a", "urn:b", "urn:c"]);
    expect(res?.[0].messageData).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    expect(res?.[1].messageData).toEqual(new Uint8Array([11, 12]));
    expect(res?.[2].messageData).toEqual(new Uint8Array([]));
  });

  it("should parse emsg boxes placed after or between other boxes", () => {
    const data = concat(
      createBox("styp", new Uint8Array([1, 2, 3, 4])),
      createEmsgV0({
        schemeIdUri: "urn:a",
        value: "1",
        id: 1,
        messageData: new Uint8Array([5, 6, 7]),
      }),
      createBox("free", new Uint8Array(20)),
      createEmsgV0({
        schemeIdUri: "urn:b",
        value: "2",
        id: 2,
        messageData: new Uint8Array([8]),
      }),
      createBox("moof", new Uint8Array(16)),
    );
    expect(parseEmsgBoxes(data)?.map((e) => e.id)).toEqual([1, 2]);
  });

  it("should skip unsupported emsg versions without stopping", () => {
    const data = concat(
      createEmsgV0({
        schemeIdUri: "urn:a",
        value: "1",
        id: 1,
        messageData: new Uint8Array([]),
        version: 1,
      }),
      createEmsgV0({
        schemeIdUri: "urn:b",
        value: "2",
        id: 2,
        messageData: new Uint8Array([]),
      }),
    );
    expect(parseEmsgBoxes(data)?.map((e) => e.id)).toEqual([2]);
  });
});

/** Box header with a 32-bit size of 5 (smaller than its header). */
const MALFORMED_32 = concat(itobe4(5), strToUtf8("free"), new Uint8Array(16));
/** Box header with a 64-bit size of 0 (smaller than its header). */
const MALFORMED_64 = concat(itobe4(1), strToUtf8("free"), new Uint8Array(8), 16);
/** A lone 32-bit size of 4, which is skipped over. */
const FILLER_4 = itobe4(4);

function emsg(id: number): Uint8Array {
  return createEmsgV0({ schemeIdUri: "urn:a", value: "1", id, messageData: concat(2) });
}

describe("parseEmsgBoxes - unreadable boxes", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const cases: Array<{ desc: string; data: Uint8Array; ids: number[] | undefined }> = [
    { desc: "emsg, then bad box", data: concat(emsg(1), MALFORMED_32), ids: [1] },
    {
      desc: "2 emsg, then bad box",
      data: concat(emsg(1), emsg(2), MALFORMED_32),
      ids: [1, 2],
    },
    {
      desc: "emsg, bad box, emsg",
      data: concat(emsg(1), MALFORMED_32, emsg(2)),
      ids: [1],
    },
    {
      desc: "emsg, other box, bad box, emsg",
      data: concat(emsg(1), createBox("free", concat(3)), MALFORMED_32, emsg(2)),
      ids: [1],
    },
    { desc: "bad box, emsg", data: concat(MALFORMED_32, emsg(1)), ids: undefined },
    {
      desc: "other box, bad box, emsg",
      data: concat(createBox("styp", concat(4)), MALFORMED_32, emsg(1)),
      ids: undefined,
    },
    {
      desc: "emsg, then 64-bit size of 0",
      data: concat(emsg(1), MALFORMED_64),
      ids: [1],
    },
    {
      desc: "64-bit size of 0, emsg",
      data: concat(MALFORMED_64, emsg(1)),
      ids: undefined,
    },
  ];

  for (const { desc, data, ids } of cases) {
    it(`should give ${JSON.stringify(ids)} and warn for: ${desc}`, () => {
      expect(parseEmsgBoxes(data)?.map((e) => e.id)).toEqual(ids);
      expect(log.warn).toHaveBeenCalledWith(
        "isobmff",
        "Could not read further emsg boxes",
        expect.any(Error),
      );
    });
  }

  it("should give undefined and warn for an emsg with a 64-bit size of 0", () => {
    const box = emsg(1);
    const data = concat(itobe4(1), strToUtf8("emsg"), new Uint8Array(8), box.subarray(8));
    expect(parseEmsgBoxes(data)).toBe(undefined);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("should skip a 32-bit size of 4 between emsg boxes", () => {
    const data = concat(emsg(1), FILLER_4, emsg(2), FILLER_4);
    expect(parseEmsgBoxes(data)?.map((e) => e.id)).toEqual([1, 2]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  for (const len of [1, 2, 3]) {
    it(`should ignore ${len} trailing byte(s) without warning`, () => {
      const data = concat(emsg(1), emsg(2), len);
      expect(parseEmsgBoxes(data)?.map((e) => e.id)).toEqual([1, 2]);
      expect(log.warn).not.toHaveBeenCalled();
    });
  }

  it("should parse a last emsg with a 32-bit size of 0", () => {
    const last = emsg(2);
    last.set(itobe4(0), 0);
    expect(parseEmsgBoxes(concat(emsg(1), last))?.map((e) => e.id)).toEqual([1, 2]);
  });
});

const TRUN_DATA_OFFSET = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_SAMPLE_DURATION = 0x000100;
const TRUN_SAMPLE_SIZE = 0x000200;
const TRUN_SAMPLE_FLAGS = 0x000400;
const TRUN_SAMPLE_CTO = 0x000800;

/**
 * Create a trun box.
 * @param {number} version
 * @param {number} flags
 * @param {Array.<Array.<number>>} samples - fields of each sample, in order,
 * for the ones announced by `flags`.
 */
function createTrun(version: number, flags: number, samples: number[][]): Uint8Array {
  return createBox(
    "trun",
    concat(
      new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]),
      itobe4(samples.length),
      (flags & TRUN_DATA_OFFSET) !== 0 ? itobe4(0xaaaaaaaa) : 0,
      (flags & TRUN_FIRST_SAMPLE_FLAGS) !== 0 ? itobe4(0xbbbbbbbb) : 0,
      ...samples.map((fields) => concat(...fields.map((f) => itobe4(f >>> 0)))),
    ),
  );
}

/**
 * Create a tfhd box.
 * @param {number} flags
 * @param {number|undefined} defaultDuration
 */
function createTfhd(flags: number, defaultDuration?: number): Uint8Array {
  return createBox(
    "tfhd",
    concat(
      new Uint8Array([0, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]),
      itobe4(1), // track_ID
      (flags & 0x01) !== 0 ? new Uint8Array(8).fill(0xcc) : 0, // base_data_offset
      (flags & 0x02) !== 0 ? itobe4(0xdddddddd) : 0, // sample_description_index
      (flags & 0x08) !== 0 ? itobe4(defaultDuration ?? 0) : 0,
    ),
  );
}

describe("getTrunSamplesFromTraf", () => {
  it("should return an empty array when there's no trun", () => {
    expect(getTrunSamplesFromTraf(createTfhd(0x08, 10))).toEqual([]);
  });

  it("should return an empty array for empty traf content", () => {
    expect(getTrunSamplesFromTraf(new Uint8Array(0))).toEqual([]);
  });

  it("should return an empty array for a trun with no sample", () => {
    const traf = createTrun(0, TRUN_SAMPLE_DURATION, []);
    expect(getTrunSamplesFromTraf(traf)).toEqual([]);
  });

  it("should parse sample durations and sizes", () => {
    const traf = createTrun(0, TRUN_SAMPLE_DURATION | TRUN_SAMPLE_SIZE, [
      [100, 10],
      [200, 20],
    ]);
    expect(getTrunSamplesFromTraf(traf)).toEqual([
      { duration: 100, size: 10, flags: undefined, compositionTimeOffset: undefined },
      { duration: 200, size: 20, flags: undefined, compositionTimeOffset: undefined },
    ]);
  });

  it("should parse every per-sample field and skip data offset and first sample flags", () => {
    const flags =
      TRUN_DATA_OFFSET |
      TRUN_FIRST_SAMPLE_FLAGS |
      TRUN_SAMPLE_DURATION |
      TRUN_SAMPLE_SIZE |
      TRUN_SAMPLE_FLAGS |
      TRUN_SAMPLE_CTO;
    const traf = createTrun(0, flags, [
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ]);
    expect(getTrunSamplesFromTraf(traf)).toEqual([
      { duration: 1, size: 2, flags: 3, compositionTimeOffset: 4 },
      { duration: 5, size: 6, flags: 7, compositionTimeOffset: 8 },
    ]);
  });

  it("should read composition time offsets as unsigned in version 0", () => {
    const traf = createTrun(0, TRUN_SAMPLE_DURATION | TRUN_SAMPLE_CTO, [[1, -1]]);
    expect(getTrunSamplesFromTraf(traf)?.[0].compositionTimeOffset).toBe(0xffffffff);
  });

  it("should read composition time offsets as signed in version 1", () => {
    const traf = createTrun(1, TRUN_SAMPLE_DURATION | TRUN_SAMPLE_CTO, [[1, -1]]);
    expect(getTrunSamplesFromTraf(traf)?.[0].compositionTimeOffset).toBe(-1);
  });

  for (const tfhdFlags of [0x08, 0x08 | 0x01, 0x08 | 0x02, 0x08 | 0x01 | 0x02]) {
    it(`should use tfhd's default duration (tfhd flags 0x${tfhdFlags.toString(16)})`, () => {
      const traf = concat(
        createTfhd(tfhdFlags, 42),
        createTrun(0, TRUN_SAMPLE_SIZE, [[10], [20]]),
      );
      expect(getTrunSamplesFromTraf(traf)?.map((s) => s.duration)).toEqual([42, 42]);
    });
  }

  it("should return null without sample duration nor tfhd", () => {
    const traf = createTrun(0, TRUN_SAMPLE_SIZE, [[10]]);
    expect(getTrunSamplesFromTraf(traf)).toBe(null);
  });

  it("should return null without sample duration nor tfhd default duration", () => {
    const traf = concat(createTfhd(0x01 | 0x02), createTrun(0, TRUN_SAMPLE_SIZE, [[10]]));
    expect(getTrunSamplesFromTraf(traf)).toBe(null);
  });

  for (const version of [2, 0xff]) {
    it(`should return null for a trun version of ${version}`, () => {
      const traf = createTrun(version, TRUN_SAMPLE_DURATION, [[10]]);
      expect(getTrunSamplesFromTraf(traf)).toBe(null);
    });
  }

  it("should throw on an unreadable box before the trun", () => {
    const traf = concat(MALFORMED_32, createTrun(0, TRUN_SAMPLE_DURATION, [[10]]));
    expect(() => getTrunSamplesFromTraf(traf)).toThrow("ISOBMFF: Size out of range");
  });

  it("should throw on an unreadable box before the tfhd when it is needed", () => {
    const traf = concat(
      createTrun(0, TRUN_SAMPLE_SIZE, [[10]]),
      MALFORMED_32,
      createTfhd(0x08, 42),
    );
    expect(() => getTrunSamplesFromTraf(traf)).toThrow("ISOBMFF: Size out of range");
  });

  it("should not care about an unreadable box after the trun", () => {
    const traf = concat(createTrun(0, TRUN_SAMPLE_DURATION, [[10]]), MALFORMED_32);
    expect(getTrunSamplesFromTraf(traf)?.map((s) => s.duration)).toEqual([10]);
  });

  it("should skip a 32-bit size of 4 before the trun", () => {
    const traf = concat(FILLER_4, createTrun(0, TRUN_SAMPLE_DURATION, [[10]]));
    expect(getTrunSamplesFromTraf(traf)?.map((s) => s.duration)).toEqual([10]);
  });
});
