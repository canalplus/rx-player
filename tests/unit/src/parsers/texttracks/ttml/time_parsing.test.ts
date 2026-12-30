import { describe, it, expect } from "vitest";
import parseTime from "../../../../../../src/parsers/texttracks/ttml/time_parsing.ts";

const params = {
  frameRate: 25,
  subFrameRate: 1,
  tickRate: 10,
  spaceStyle: "default" as const,
  cellResolution: { columns: 32, rows: 15 },
};

describe("parsers - ttml - parseTime", () => {
  it("should parse time correctly", () => {
    expect(parseTime("500ms", params)).toBeCloseTo(0.5, 6);
    expect(parseTime("1.5ms", params)).toBeCloseTo(0.0015, 6);
    expect(parseTime("2s500ms", params)).toBeCloseTo(2.5, 6);
    expect(parseTime("1m500ms", params)).toBeCloseTo(60.5, 6);
    expect(parseTime("1h2m3s4ms", params)).toBeCloseTo(3723.004, 6);
    expect(parseTime("3m", params)).toBeCloseTo(180, 6);
    expect(parseTime("1m5s", params)).toBeCloseTo(65, 6);
    expect(parseTime("3.45h", params)).toBeCloseTo(12420, 6);
    expect(parseTime("4.20s", params)).toBeCloseTo(4.2, 6);
    expect(parseTime(".5s", params)).toBeCloseTo(0.5, 6);
    expect(parseTime("5.s", params)).toBeCloseTo(5, 6);
    expect(parseTime("75.5f", params)).toBeCloseTo(3.02, 6);
    expect(parseTime("50.5t", params)).toBeCloseTo(5.05, 6);

    expect(parseTime("00:00:40", params)).toBeCloseTo(40, 6);
    expect(parseTime("02:43", params)).toBeCloseTo(163, 6);
    expect(parseTime("01:02:43", params)).toBeCloseTo(3763, 6);
    expect(parseTime("100:00:00", params)).toBeCloseTo(360000, 6);
    expect(parseTime("01:02:43.0345555", params)).toBeCloseTo(3763.0345555, 6);
    expect(parseTime("02:43.03", params)).toBeCloseTo(163.03, 6);
    expect(parseTime("00:00:40:07", params)).toBeCloseTo(40.28, 6);
    expect(parseTime("00:00:40:07.1", { ...params, subFrameRate: 2 })).toBeCloseTo(
      40.3,
      6,
    );
  });

  it("should not parse invalid times", () => {
    expect(parseTime("500", params)).toBeUndefined();
    expect(parseTime("abc", params)).toBeUndefined();
    expect(parseTime("5x", params)).toBeUndefined();
    expect(parseTime("-5s", params)).toBeUndefined();
    expect(parseTime("1.2.3s", params)).toBeUndefined();
    expect(parseTime("5s3m", params)).toBeUndefined();
    expect(parseTime("1:02:43", params)).toBeUndefined();
  });
});
