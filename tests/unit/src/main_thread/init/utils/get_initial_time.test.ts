import { describe, expect, it } from "vitest";
import getInitialTime from "../../../../../../src/main_thread/init/utils/get_initial_time.ts";
import type { IManifestMetadata } from "../../../../../../src/manifest/index.ts";
import { DummyManifest } from "../../../../mocks/manifest.ts";

function generateStaticManifest(
  minimumSafePosition: number,
  maximumSafePosition: number,
): IManifestMetadata {
  return new DummyManifest({
    isDynamic: false,
    isLive: false,
    timeBounds: {
      minimumSafePosition,
      timeshiftDepth: null,
      maximumTimeData: {
        isLinear: false,
        maximumSafePosition,
        livePosition: undefined,
        time: 0,
      },
    },
  });
}

describe("init - getInitialTime", () => {
  describe("static content with a finite maximum position", () => {
    const manifest = generateStaticManifest(10, 110);

    it("should compute `fromLastPosition` relative to the maximum", () => {
      expect(getInitialTime(manifest, false, { fromLastPosition: -20 })).toBe(90);
      expect(getInitialTime(manifest, false, { fromLastPosition: 0 })).toBe(110);
      expect(getInitialTime(manifest, false, { fromLastPosition: -200 })).toBe(10);
    });

    it("should compute `fromLivePosition` relative to the maximum", () => {
      expect(getInitialTime(manifest, false, { fromLivePosition: -20 })).toBe(90);
      expect(getInitialTime(manifest, false, { fromLivePosition: 5 })).toBe(110);
    });

    it("should compute `percentage` between the minimum and the maximum", () => {
      expect(getInitialTime(manifest, false, { percentage: 0 })).toBe(10);
      expect(getInitialTime(manifest, false, { percentage: 50 })).toBe(60);
      expect(getInitialTime(manifest, false, { percentage: 100 })).toBe(110);
      expect(getInitialTime(manifest, false, { percentage: 150 })).toBe(110);
      expect(getInitialTime(manifest, false, { percentage: -5 })).toBe(10);
    });
  });

  describe("static content with an infinite maximum position", () => {
    const manifest = generateStaticManifest(10, Infinity);

    it("should start at the minimum for `fromLastPosition`", () => {
      expect(getInitialTime(manifest, false, { fromLastPosition: -20 })).toBe(10);
      expect(getInitialTime(manifest, false, { fromLastPosition: 0 })).toBe(10);
      expect(getInitialTime(manifest, false, { fromLastPosition: 20 })).toBe(10);
    });

    it("should start at the minimum for `fromLivePosition`", () => {
      expect(getInitialTime(manifest, false, { fromLivePosition: -20 })).toBe(10);
      expect(getInitialTime(manifest, false, { fromLivePosition: 0 })).toBe(10);
      expect(getInitialTime(manifest, false, { fromLivePosition: 20 })).toBe(10);
    });

    it("should start at the minimum for `percentage`", () => {
      expect(getInitialTime(manifest, false, { percentage: 0 })).toBe(10);
      expect(getInitialTime(manifest, false, { percentage: 50 })).toBe(10);
      expect(getInitialTime(manifest, false, { percentage: 100 })).toBe(10);
      expect(getInitialTime(manifest, false, { percentage: 150 })).toBe(10);
      expect(getInitialTime(manifest, false, { percentage: -5 })).toBe(10);
    });

    it("should still clamp `position` and `fromFirstPosition`", () => {
      expect(getInitialTime(manifest, false, { position: 50 })).toBe(50);
      expect(getInitialTime(manifest, false, { position: 5 })).toBe(10);
      expect(getInitialTime(manifest, false, { fromFirstPosition: 20 })).toBe(30);
    });
  });
});
