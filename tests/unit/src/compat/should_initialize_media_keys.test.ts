import { afterEach, describe, expect, it } from "vitest";
import EnvDetector, {
  mockEnvironment,
  resetEnvironment,
} from "../../../../src/compat/env_detector.ts";
import shouldInitializeMediaKeys from "../../../../src/compat/should_initialize_media_keys.ts";

describe("compat - shouldInitializeMediaKeys", () => {
  afterEach(() => {
    resetEnvironment();
  });

  it("returns true for PlayReady on Edge and Windows", () => {
    mockEnvironment(
      EnvDetector.BROWSERS.EdgeChromium,
      EnvDetector.DEVICES.Other,
      false,
      true,
    );

    expect(shouldInitializeMediaKeys("com.microsoft.playready")).toBe(true);
  });

  it("returns false for Widevine", () => {
    mockEnvironment(
      EnvDetector.BROWSERS.EdgeChromium,
      EnvDetector.DEVICES.Other,
      false,
      true,
    );

    expect(shouldInitializeMediaKeys("com.widevine.alpha")).toBe(false);
  });

  it("returns false outside Edge", () => {
    mockEnvironment(EnvDetector.BROWSERS.Other, EnvDetector.DEVICES.Other, false, true);

    expect(shouldInitializeMediaKeys("com.microsoft.playready")).toBe(false);
  });

  it("returns false outside Windows", () => {
    mockEnvironment(EnvDetector.BROWSERS.EdgeChromium, EnvDetector.DEVICES.Other);

    expect(shouldInitializeMediaKeys("com.microsoft.playready")).toBe(false);
  });
});
