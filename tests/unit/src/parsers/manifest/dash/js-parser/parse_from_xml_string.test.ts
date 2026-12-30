import { afterEach, describe, it, expect, vi } from "vitest";
import getInitialTime from "../../../../../../../src/main_thread/init/utils/get_initial_time.ts";
import Manifest from "../../../../../../../src/manifest/classes/manifest.ts";
import type { IManifest } from "../../../../../../../src/manifest/index.ts";
import parseFromString from "../../../../../../../src/parsers/manifest/dash/js-parser/parse_from_xml_string.ts";

describe("parseFromString", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const { addressing, segmentInfo } of [
    {
      addressing: "SegmentList",
      segmentInfo: `<SegmentList duration="4" indexRange="637-680">
        <Initialization range="0-636"/>
        <SegmentURL mediaRange="681-900"/>
      </SegmentList>`,
    },
    {
      addressing: "SegmentTemplate",
      segmentInfo: `<SegmentTemplate duration="4" media="$Number$.m4s"
                                     indexRange="637-680">
        <Initialization range="0-636"/>
      </SegmentTemplate>`,
    },
    {
      addressing: "SegmentTemplate with SegmentTimeline",
      segmentInfo: `<SegmentTemplate media="$Time$.m4s" indexRange="637-680">
        <Initialization range="0-636"/>
        <SegmentTimeline><S t="0" d="4"/></SegmentTimeline>
      </SegmentTemplate>`,
    },
  ]) {
    it(`ignores indexRange on ${addressing}`, () => {
      const xml = `<MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="video" bandwidth="1000000" codecs="avc1.4D401E">
            <BaseURL>media.mp4</BaseURL>
            ${segmentInfo}
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
      const result = parseFromString(xml, { unsafelyBaseOnPreviousManifest: null });
      if (result.type !== "done") {
        throw new Error("Unexpected external resource request");
      }
      const index =
        result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
      expect(index?.getInitSegment()).toMatchObject({
        range: [0, 636],
        indexRange: undefined,
      });
      expect(index?.isInitialized()).toBe(true);
    });
  }

  for (const { addressing, segmentInfo } of [
    {
      addressing: "SegmentBase",
      segmentInfo: `<SegmentBase indexRange="637-680">
        <Initialization range="0-636"/>
      </SegmentBase>`,
    },
    {
      addressing: "SegmentBase with an inferred initialization range",
      segmentInfo: '<SegmentBase indexRange="637-680"/>',
    },
  ]) {
    it(`keeps the indexRange for ${addressing}`, () => {
      const xml = `<MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="video" bandwidth="1000000" codecs="avc1.4D401E">
            <BaseURL>media.mp4</BaseURL>
            ${segmentInfo}
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
      const result = parseFromString(xml, { unsafelyBaseOnPreviousManifest: null });
      if (result.type !== "done") {
        throw new Error("Unexpected external resource request");
      }
      const index =
        result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
      expect(index?.getInitSegment()).toMatchObject({
        range: [0, 636],
        indexRange: [637, 680],
      });
      expect(index?.isInitialized()).toBe(false);
    });
  }

  for (const { periodStart, presentationTimeOffset, timestampOffset } of [
    { periodStart: 0, presentationTimeOffset: 0, timestampOffset: 0 },
    { periodStart: 10, presentationTimeOffset: 90000, timestampOffset: -80 },
  ]) {
    it(`represents a whole file with SegmentBase on the Representation at ${periodStart}s`, () => {
      const xml = `<MPD type="static" mediaPresentationDuration="PT${periodStart + 4}S">
          <Period start="PT${periodStart}S" duration="PT4S">
            <AdaptationSet mimeType="video/mp4">
              <Representation id="video" bandwidth="1000000" codecs="avc1.4D401E">
                <BaseURL>media.mp4</BaseURL>
                <SegmentBase timescale="1000" presentationTimeOffset="${presentationTimeOffset}"/>
              </Representation>
            </AdaptationSet>
          </Period>
        </MPD>`;
      const result = parseFromString(xml, { unsafelyBaseOnPreviousManifest: null });
      if (result.type !== "done") {
        throw new Error("Unexpected external resource request");
      }
      const index =
        result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
      expect(index?.getInitSegment()).toBeNull();
      expect(index?.isInitialized()).toBe(true);
      const segments = index?.getSegments(periodStart, 4);
      expect(segments).toHaveLength(1);
      expect(segments?.[0]).toMatchObject({
        isInit: false,
        url: null,
        range: undefined,
        time: periodStart,
        end: periodStart + 4,
        duration: 4,
        complete: true,
      });
      expect(segments?.[0].timestampOffset).toBeCloseTo(timestampOffset);
      expect(index?.getSegments(periodStart + 2, 1)).toEqual(segments);
      expect(index?.getSegments(periodStart + 4, 1)).toEqual([]);
      expect(index?.getFirstAvailablePosition()).toBe(periodStart);
      expect(index?.getLastAvailablePosition()).toBe(periodStart + 4);
      expect(index?.getEnd()).toBe(periodStart + 4);
      expect(index?.isStillAwaitingFutureSegments()).toBe(false);
    });

    it(`inherits a whole-file SegmentBase from the AdaptationSet at ${periodStart}s`, () => {
      const xml = `<MPD type="static" mediaPresentationDuration="PT${periodStart + 4}S">
          <Period start="PT${periodStart}S" duration="PT4S">
            <AdaptationSet mimeType="video/mp4">
              <SegmentBase timescale="1000" presentationTimeOffset="${presentationTimeOffset}"/>
              <Representation id="video" bandwidth="1000000" codecs="avc1.4D401E">
                <BaseURL>media.mp4</BaseURL>
              </Representation>
            </AdaptationSet>
          </Period>
        </MPD>`;
      const result = parseFromString(xml, { unsafelyBaseOnPreviousManifest: null });
      if (result.type !== "done") {
        throw new Error("Unexpected external resource request");
      }
      const index =
        result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
      expect(index?.getInitSegment()).toBeNull();
      expect(index?.isInitialized()).toBe(true);
      const segments = index?.getSegments(periodStart, 4);
      expect(segments).toHaveLength(1);
      expect(segments?.[0]).toMatchObject({
        isInit: false,
        url: null,
        range: undefined,
        time: periodStart,
        end: periodStart + 4,
        duration: 4,
        complete: true,
      });
      expect(segments?.[0].timestampOffset).toBeCloseTo(timestampOffset);
      expect(index?.getSegments(periodStart + 2, 1)).toEqual(segments);
      expect(index?.getSegments(periodStart + 4, 1)).toEqual([]);
      expect(index?.getFirstAvailablePosition()).toBe(periodStart);
      expect(index?.getLastAvailablePosition()).toBe(periodStart + 4);
      expect(index?.getEnd()).toBe(periodStart + 4);
      expect(index?.isStillAwaitingFutureSegments()).toBe(false);
    });
  }

  it("keeps the end unknown for a whole file without a Period duration", () => {
    const result = parseFromString(
      `<MPD type="static"><Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="video" bandwidth="1000000">
            <BaseURL>media.mp4</BaseURL><SegmentBase/>
          </Representation>
        </AdaptationSet>
      </Period></MPD>`,
      { unsafelyBaseOnPreviousManifest: null },
    );
    if (result.type !== "done") {
      throw new Error("Unexpected external resource request");
    }
    const index =
      result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
    expect(index?.getInitSegment()).toBeNull();
    expect(index?.isInitialized()).toBe(true);
    expect(index?.getSegments(0, 4)).toHaveLength(1);
    expect(index?.getLastAvailablePosition()).toBeUndefined();
    expect(index?.getEnd()).toBeUndefined();
  });

  it("keeps an explicit initialization without an index range", () => {
    const result = parseFromString(
      `<MPD type="static" mediaPresentationDuration="PT4S"><Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="video" bandwidth="1000000">
            <BaseURL>media.mp4</BaseURL>
            <SegmentBase><Initialization range="0-636"/></SegmentBase>
          </Representation>
        </AdaptationSet>
      </Period></MPD>`,
      { unsafelyBaseOnPreviousManifest: null },
    );
    if (result.type !== "done") {
      throw new Error("Unexpected external resource request");
    }
    const index =
      result.value.parsed.periods[0].adaptations.video?.[0].representations[0].index;
    expect(index?.getInitSegment()).toMatchObject({ isInit: true, range: [0, 636] });
    expect(index?.isInitialized()).toBe(false);
    expect(index?.getSegments(0, 4)).toEqual([]);
  });

  it.each([
    { availabilityTimeOffset: -15.559, expectedTip: 84, expectedStart: 74 },
    { availabilityTimeOffset: 0, expectedTip: 100, expectedStart: 90 },
    { availabilityTimeOffset: 5, expectedTip: 100, expectedStart: 90 },
  ])(
    "uses the available timeline tip for initial positioning with ATO=$availabilityTimeOffset",
    ({ availabilityTimeOffset, expectedTip, expectedStart }) => {
      vi.spyOn(performance, "now").mockReturnValue(0);
      const xml = `
        <MPD type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z"
             minimumUpdatePeriod="PT2S" minBufferTime="PT1S">
          <Period start="PT30S">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate timescale="1000" presentationTimeOffset="90000"
                               media="$Time$.m4s"
                               availabilityTimeOffset="${availabilityTimeOffset}">
                <SegmentTimeline><S t="120000" d="2000" r="19"/></SegmentTimeline>
              </SegmentTemplate>
              <Representation id="video" bandwidth="1000000" codecs="avc1.4D401E"/>
            </AdaptationSet>
          </Period>
          <UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014"
                     value="1970-01-01T00:01:40Z"/>
        </MPD>`;
      const result = parseFromString(xml, {
        unsafelyBaseOnPreviousManifest: null,
        manifestReceivedTime: 0,
      });

      expect(result.type).toBe("done");
      if (result.type !== "done") {
        throw new Error("Unexpected external resource request");
      }
      expect(result.value.parsed.timeBounds.maximumTimeData.maximumSafePosition).toBe(
        expectedTip,
      );
      const manifest = new Manifest(result.value.parsed, {});
      expect(getInitialTime(manifest, false)).toBe(expectedStart);
    },
  );

  it("throws root if not MPD", function () {
    const xml = "<foo></foo>";

    expect(function () {
      parseFromString(xml, {
        url: "",
        externalClockOffset: 10,
        unsafelyBaseOnPreviousManifest: null,
      });
    }).toThrow("document root should be MPD");

    expect(function () {
      const prevManifest = {} as unknown as IManifest;
      parseFromString(xml, {
        url: "",
        unsafelyBaseOnPreviousManifest: prevManifest,
      });
    }).toThrow("document root should be MPD");
  });

  it("uses the manifest URL as refresh URL when no Location is present", () => {
    const response = parseFromString("<MPD><Period /></MPD>", {
      url: "https://example.com/path/manifest.mpd",
      unsafelyBaseOnPreviousManifest: null,
    });

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([
        { baseUrl: "https://example.com/path/manifest.mpd", id: undefined },
      ]);
    }
  });

  it("uses Locations instead of the manifest URL for refreshes", () => {
    const response = parseFromString(
      '<MPD><Location serviceLocation="first">refresh.mpd</Location>' +
        '<Location serviceLocation="second">https://other.example/manifest.mpd</Location>' +
        "<Period /></MPD>",
      {
        url: "https://example.com/path/manifest.mpd",
        unsafelyBaseOnPreviousManifest: null,
      },
    );

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([
        { baseUrl: "https://example.com/path/refresh.mpd", id: "first" },
        { baseUrl: "https://other.example/manifest.mpd", id: "second" },
      ]);
    }
  });

  it("warns and ignores a relative Location when the manifest URL is unknown", () => {
    const response = parseFromString(
      "<MPD><Location>refresh.mpd</Location><Period /></MPD>",
      {
        unsafelyBaseOnPreviousManifest: null,
      },
    );

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([]);
      expect(response.value.warnings).toHaveLength(1);
      expect(response.value.warnings[0].message).toBe(
        'DASH Parser: Cannot resolve relative <Location> URL without a manifest URL: "refresh.mpd"',
      );
    }
  });

  it("keeps an absolute Location when the manifest URL is unknown", () => {
    const response = parseFromString(
      "<MPD><Location>https://example.com/refresh.mpd</Location><Period /></MPD>",
      { unsafelyBaseOnPreviousManifest: null },
    );

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([
        { baseUrl: "https://example.com/refresh.mpd", id: undefined },
      ]);
      expect(response.value.warnings).toEqual([]);
    }
  });

  it("resolves an empty Location to the manifest URL and keeps its serviceLocation", () => {
    const response = parseFromString(
      '<MPD><Location serviceLocation="origin" /><Period /></MPD>',
      {
        url: "https://example.com/path/manifest.mpd",
        unsafelyBaseOnPreviousManifest: null,
      },
    );

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([
        { baseUrl: "https://example.com/path/manifest.mpd", id: "origin" },
      ]);
    }
  });

  it("ignores an empty Location when the manifest URL is unknown", () => {
    const response = parseFromString(
      '<MPD><Location serviceLocation="origin" /><Period /></MPD>',
      { unsafelyBaseOnPreviousManifest: null },
    );

    expect(response.type).toBe("done");
    if (response.type === "done") {
      expect(response.value.parsed.refreshUrls).toEqual([]);
      expect(response.value.warnings).toHaveLength(1);
      expect(response.value.warnings[0].message).toBe(
        'DASH Parser: Cannot resolve relative <Location> URL without a manifest URL: ""',
      );
    }
  });
});
