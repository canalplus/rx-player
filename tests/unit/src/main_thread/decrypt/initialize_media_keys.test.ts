import { describe, expect, it, vi } from "vitest";
import type { IMediaKeys } from "../../../../../src/compat/browser_compatibility_types.ts";
import initializeMediaKeys from "../../../../../src/main_thread/decrypt/initialize_media_keys.ts";

describe("initializeMediaKeys", () => {
  it("calls the probe synchronously and reports when it settles", async () => {
    let settle: (() => void) | undefined;
    const setServerCertificate = vi.fn(
      (_certificate: BufferSource) =>
        new Promise<boolean>((resolve) => (settle = () => resolve(false))),
    );
    const mediaKeys = { setServerCertificate } as unknown as IMediaKeys;

    let hasSettled = false;
    const initialization = initializeMediaKeys(mediaKeys).then(() => {
      hasSettled = true;
    });

    expect(hasSettled).toBe(false);
    expect(setServerCertificate).toHaveBeenCalledTimes(1);
    expect(Array.from(setServerCertificate.mock.calls[0][0] as Uint8Array)).toEqual([
      0x50, 0x52, 0x4f, 0x42, 0x45,
    ]);

    settle?.();
    await initialization;
    expect(hasSettled).toBe(true);
  });

  it("only probes a MediaKeys instance once", async () => {
    const setServerCertificate = vi.fn((_certificate: BufferSource) =>
      Promise.resolve(false),
    );
    const mediaKeys = { setServerCertificate } as unknown as IMediaKeys;

    await initializeMediaKeys(mediaKeys);
    await initializeMediaKeys(mediaKeys);

    expect(setServerCertificate).toHaveBeenCalledTimes(1);
  });

  it("considers a rejection an expected completed probe", async () => {
    const setServerCertificate = vi.fn((_certificate: BufferSource) =>
      Promise.reject(new TypeError("Invalid certificate")),
    );
    const mediaKeys = { setServerCertificate } as unknown as IMediaKeys;

    await expect(initializeMediaKeys(mediaKeys)).resolves.toBeUndefined();
    await initializeMediaKeys(mediaKeys);
    expect(setServerCertificate).toHaveBeenCalledTimes(1);
  });

  it("considers a synchronous throw an expected completed probe", async () => {
    const setServerCertificate = vi.fn((_certificate: BufferSource) => {
      throw new TypeError("Invalid certificate");
    });
    const mediaKeys = { setServerCertificate } as unknown as IMediaKeys;

    await expect(initializeMediaKeys(mediaKeys)).resolves.toBeUndefined();
    await initializeMediaKeys(mediaKeys);
    expect(setServerCertificate).toHaveBeenCalledTimes(1);
  });
});
