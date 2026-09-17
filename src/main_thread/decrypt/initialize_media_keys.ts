import type { IMediaKeys } from "../../compat/browser_compatibility_types.ts";
import log from "../../log.ts";

const initializationPromises = new WeakMap<IMediaKeys, Promise<void>>();

/**
 * Force initialization of the CDM backing a MediaKeys instance without
 * creating a MediaKeySession.
 *
 * The invalid certificate is intentional: on affected Edge/PlayReady
 * versions, processing it is enough to initialize the native CDM. The call is
 * expected either to resolve with `false` or reject. The API is called
 * synchronously so attachment can immediately follow, without waiting for the
 * returned promise to settle.
 */
export default function initializeMediaKeys(mediaKeys: IMediaKeys): Promise<void> {
  const previousPromise = initializationPromises.get(mediaKeys);
  if (previousPromise !== undefined) {
    return previousPromise;
  }

  const onRejected = (error: unknown): void => {
    log.debug(
      "DRM",
      "MediaKeys initialization probe rejected as expected",
      error instanceof Error ? error : "",
    );
  };
  let initializationPromise: Promise<void>;
  try {
    initializationPromise = mediaKeys
      .setServerCertificate(new Uint8Array([0x50, 0x52, 0x4f, 0x42, 0x45]))
      .then(() => {
        log.debug("DRM", "MediaKeys initialization probe completed");
      }, onRejected);
  } catch (error) {
    // Some EME implementations throw synchronously despite the Promise-based
    // API. This is also an expected outcome for the invalid certificate.
    onRejected(error);
    initializationPromise = Promise.resolve();
  }
  initializationPromises.set(mediaKeys, initializationPromise);
  return initializationPromise;
}
