import { afterEach, describe, expect, it, vi } from "vitest";
import loadChunkedSegmentData from "../../../../../src/transports/dash/load_chunked_segment_data.ts";
import * as fetchModule from "../../../../../src/utils/request/fetch.ts";
import TaskCanceller, {
  CancellationError,
} from "../../../../../src/utils/task_canceller.ts";

// A reader with data already buffered: aborting the request won't change EOF
// into a rejection. Each moof/mdat pair is a separate decodable chunk.
function mockBufferedResponse(chunkCount: number): void {
  const chunk = [0, 0, 0, 8, 109, 111, 111, 102, 0, 0, 0, 8, 109, 100, 97, 116];
  const data = new Uint8Array(chunkCount * chunk.length);
  for (let i = 0; i < chunkCount; i++) {
    data.set(chunk, i * chunk.length);
  }
  const read = vi
    .fn()
    .mockResolvedValueOnce({ done: false, value: data })
    .mockResolvedValue({ done: true });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ read }) },
    }),
  );
}

const options = { headers: undefined, timeout: undefined, connectionTimeout: undefined };

describe("DASH chunked segment cancellation at EOF", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects if cancellation suppresses the entire read", async () => {
    mockBufferedResponse(1);
    const canceller = new TaskCanceller("test");
    const callbacks = { onNewChunk: vi.fn(), onProgress: vi.fn() };
    const result = loadChunkedSegmentData(
      "segment",
      options,
      callbacks,
      canceller.signal,
    );
    canceller.cancel("interrupted");
    await expect(result).rejects.toBe(canceller.signal.cancellationError);
    expect(callbacks.onNewChunk).not.toHaveBeenCalled();
  });

  it("rejects if cancellation suppresses the second chunk of the same read", async () => {
    mockBufferedResponse(2);
    const canceller = new TaskCanceller("test");
    const onNewChunk = vi.fn(() => canceller.cancel("interrupted"));
    const result = loadChunkedSegmentData(
      "segment",
      options,
      { onNewChunk, onProgress: vi.fn() },
      canceller.signal,
    );
    const error: unknown = await result.catch((err: unknown) => err);
    expect(onNewChunk).toHaveBeenCalledOnce();
    expect(error).toBe(canceller.signal.cancellationError);
  });

  it("rejects if cancelled from the last chunk", async () => {
    mockBufferedResponse(1);
    const canceller = new TaskCanceller("test");
    const onNewChunk = vi.fn(() => canceller.cancel("interrupted"));
    const onProgress = vi.fn();
    const result = loadChunkedSegmentData(
      "segment",
      options,
      { onNewChunk, onProgress },
      canceller.signal,
    );
    await expect(result).rejects.toBeInstanceOf(CancellationError);
    expect(onNewChunk).toHaveBeenCalledOnce();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("resolves if cancelled after fetch succeeded but before the loader returns", async () => {
    vi.spyOn(fetchModule, "default").mockResolvedValueOnce({
      url: "segment",
      status: 200,
      size: 16,
      sendingTime: 0,
      receivedTime: 1,
      requestDuration: 1,
    });
    const canceller = new TaskCanceller("test");
    const result = loadChunkedSegmentData(
      "segment",
      options,
      { onNewChunk: vi.fn(), onProgress: vi.fn() },
      canceller.signal,
    );
    canceller.cancel("interrupted");
    await expect(result).resolves.toMatchObject({ resultType: "chunk-complete" });
  });

  it("rejects if chunks were dropped even if fetch resolves", async () => {
    const chunk = [0, 0, 0, 8, 109, 111, 111, 102, 0, 0, 0, 8, 109, 100, 97, 116];
    const data = new Uint8Array([...chunk, ...chunk]);
    vi.spyOn(fetchModule, "default").mockImplementationOnce((opts) => {
      opts.onData({
        url: "segment",
        currentTime: 1,
        duration: 1,
        sendingTime: 0,
        chunkSize: data.byteLength,
        chunk: data.buffer,
        size: data.byteLength,
        totalSize: undefined,
      });
      return Promise.resolve({
        url: "segment",
        status: 200,
        size: data.byteLength,
        sendingTime: 0,
        receivedTime: 1,
        requestDuration: 1,
      });
    });
    const canceller = new TaskCanceller("test");
    const onNewChunk = vi.fn(() => canceller.cancel("interrupted"));
    const result = loadChunkedSegmentData(
      "segment",
      options,
      { onNewChunk, onProgress: vi.fn() },
      canceller.signal,
    );
    const error: unknown = await result.catch((err: unknown) => err);
    expect(onNewChunk).toHaveBeenCalledOnce();
    expect(error).toBe(canceller.signal.cancellationError);
  });
});
