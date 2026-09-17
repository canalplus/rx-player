import { afterEach, describe, expect, it } from "vitest";
import EnvDetector, { resetEnvironment } from "../../../../src/compat/env_detector.ts";

const initialUserAgentDataDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "userAgentData",
);
const initialPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");

function setUserAgentData(platform: string | undefined): void {
  if (platform === undefined) {
    Reflect.deleteProperty(navigator, "userAgentData");
  } else {
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: { platform },
    });
  }
}

function setNavigatorPlatform(platform: string): void {
  Object.defineProperty(navigator, "platform", {
    configurable: true,
    value: platform,
  });
}

describe("compat - EnvDetector", () => {
  afterEach(() => {
    if (initialUserAgentDataDescriptor === undefined) {
      Reflect.deleteProperty(navigator, "userAgentData");
    } else {
      Object.defineProperty(navigator, "userAgentData", initialUserAgentDataDescriptor);
    }
    if (initialPlatformDescriptor === undefined) {
      Reflect.deleteProperty(navigator, "platform");
    } else {
      Object.defineProperty(navigator, "platform", initialPlatformDescriptor);
    }
    resetEnvironment();
  });

  it("detects Windows through User-Agent Client Hints", () => {
    setUserAgentData("Windows");
    setNavigatorPlatform("Linux x86_64");

    resetEnvironment();

    expect(EnvDetector.isWindows).toBe(true);
  });

  it("prefers User-Agent Client Hints over navigator.platform", () => {
    setUserAgentData("macOS");
    setNavigatorPlatform("Win32");

    resetEnvironment();

    expect(EnvDetector.isWindows).toBe(false);
  });

  it("falls back to navigator.platform", () => {
    setUserAgentData(undefined);
    setNavigatorPlatform("Win32");

    resetEnvironment();

    expect(EnvDetector.isWindows).toBe(true);
  });
});
