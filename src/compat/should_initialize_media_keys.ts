import EnvDetector from "./env_detector.ts";

/**
 * Returns `true` when the current environment is affected by an Edge issue
 * where attaching PlayReady MediaKeys before its native CDM is initialized can
 * prevent clear content from starting (Microsoft internal bug 64150527).
 */
export default function shouldInitializeMediaKeys(keySystem: string): boolean {
  if (
    EnvDetector.browser !== EnvDetector.BROWSERS.EdgeChromium ||
    !EnvDetector.isWindows ||
    keySystem.toLowerCase().indexOf("playready") < 0
  ) {
    return false;
  }
  return true;
}
