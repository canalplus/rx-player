import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import DashWasmParser from "../../src/parsers/manifest/dash/wasm-parser/index.ts";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const encoder = new TextEncoder();

describe("DASH WASM parser with an inherited SegmentTimeline", () => {
  const wasmParser = new DashWasmParser();

  beforeAll(async () => {
    const wasm = readFileSync(resolve(repositoryRoot, "dist/mpd-parser.wasm"));
    const wasmBytes = new Uint8Array(wasm).slice().buffer;
    await wasmParser.initialize({ wasmUrl: wasmBytes });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function getSegmentUrlsAt80s(xml) {
    // At a live edge of 101s, the first available segment starts at 80s.
    vi.spyOn(performance, "now").mockReturnValue(0);
    const result = wasmParser.runWasmParser(encoder.encode(xml).buffer, {
      unsafelyBaseOnPreviousManifest: null,
      externalClockOffset: 101000,
    });
    const { representations } = result.value.parsed.periods[0].adaptations.video[0];
    return representations.map((r) => r.index.getSegments(80, 1)[0].url);
  }

  it("trims repetitions independently when inheriting from an AdaptationSet", () => {
    const urls = getSegmentUrlsAt80s(`
      <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"
           availabilityStartTime="1970-01-01T00:00:00Z" timeShiftBufferDepth="PT20S">
        <Period id="p0" start="PT0S">
          <AdaptationSet contentType="video" mimeType="video/mp4">
            <SegmentTemplate startNumber="100" media="$RepresentationID$_$Number$.mp4">
              <SegmentTimeline><S t="0" d="2" r="49"/></SegmentTimeline>
            </SegmentTemplate>
            <Representation id="r1" bandwidth="1000000"/>
            <Representation id="r2" bandwidth="2000000"/>
          </AdaptationSet>
        </Period>
      </MPD>`);
    expect(urls).toEqual(["r1_140.mp4", "r2_140.mp4"]);
  });

  it("removes whole entries independently when inheriting a Period timeline", () => {
    const urls = getSegmentUrlsAt80s(`
      <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"
           availabilityStartTime="1970-01-01T00:00:00Z" timeShiftBufferDepth="PT20S">
        <Period id="p0" start="PT0S">
          <SegmentTemplate startNumber="100">
            <SegmentTimeline><S t="78" d="2"/><S t="80" d="2" r="9"/></SegmentTimeline>
          </SegmentTemplate>
          <AdaptationSet contentType="video" mimeType="video/mp4">
            <Representation id="r1" bandwidth="1000000">
              <SegmentTemplate media="r1_$Number$.mp4"/>
            </Representation>
            <Representation id="r2" bandwidth="2000000">
              <SegmentTemplate media="r2_$Number$.mp4"/>
            </Representation>
          </AdaptationSet>
        </Period>
      </MPD>`);
    expect(urls).toEqual(["r1_101.mp4", "r2_101.mp4"]);
  });
});
