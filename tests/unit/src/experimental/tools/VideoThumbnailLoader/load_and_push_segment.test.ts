import { describe, it, expect, vi } from "vitest";
import type {
  ISegmentFetcher,
  ISegmentLoaderContent,
} from "../../../../../../src/core/fetchers/segment/segment_fetcher.ts";
import loadAndPushSegment from "../../../../../../src/experimental/tools/VideoThumbnailLoader/load_and_push_segment.ts";
import type { ISegmentParserParsedMediaChunk } from "../../../../../../src/transports/types.ts";
import type { CancellationSignal } from "../../../../../../src/utils/task_canceller.ts";
import TaskCanceller, {
  CancellationError,
} from "../../../../../../src/utils/task_canceller.ts";

import {
  createSegment,
  DummyAdaptation,
  DummyManifest,
  DummyPeriod,
  DummyRepresentation,
} from "../../../../mocks/manifest.ts";
import { DummyMainSourceBufferInterface } from "../../../../mocks/mse.ts";

function makeSegmentInfo(): ISegmentLoaderContent {
  return {
    manifest: new DummyManifest(),
    period: new DummyPeriod({ end: 100 }),
    adaptation: new DummyAdaptation(),
    representation: new DummyRepresentation({
      getMimeTypeString: () => 'video/mp4;codecs="avc1"',
    }),
    segment: createSegment(),
    nextSegment: undefined,
  };
}

const parsedMedia: ISegmentParserParsedMediaChunk<ArrayBuffer> = {
  segmentType: "media",
  chunkData: new Uint8Array([1, 2, 3]).buffer,
  chunkInfos: null,
  chunkSize: 3,
  chunkOffset: 0,
  appendWindow: [undefined, undefined],
  protectionData: [],
};

describe("loadAndPushSegment", () => {
  it("cancels the request and rejects with the parse error of a chunk", async () => {
    const parseError = new Error("Cannot parse the chunk");
    let requestSignal: CancellationSignal | undefined;
    const segmentFetcher: ISegmentFetcher<ArrayBuffer> = (_content, callbacks, signal) =>
      new Promise<void>((_resolve, reject) => {
        requestSignal = signal;
        signal.register(reject);
        callbacks.onChunk(() => {
          throw parseError;
        });
        callbacks.onChunk(() => parsedMedia);
      });
    const appendBuffer = vi.fn();

    await expect(
      loadAndPushSegment(
        makeSegmentInfo(),
        new DummyMainSourceBufferInterface({ appendBuffer }),
        segmentFetcher,
        new TaskCanceller("test").signal,
      ),
    ).rejects.toBe(parseError);
    expect(requestSignal?.isCancelled()).toBe(true);
    expect(appendBuffer).not.toHaveBeenCalled();
  });

  it("rejects with the parse error when the request still resolves", async () => {
    const parseError = new Error("Cannot parse the segment");
    const segmentFetcher: ISegmentFetcher<ArrayBuffer> = async (_content, callbacks) => {
      callbacks.onChunk(() => {
        throw parseError;
      });
    };
    const appendBuffer = vi.fn();

    await expect(
      loadAndPushSegment(
        makeSegmentInfo(),
        new DummyMainSourceBufferInterface({ appendBuffer }),
        segmentFetcher,
        new TaskCanceller("test").signal,
      ),
    ).rejects.toBe(parseError);
    expect(appendBuffer).not.toHaveBeenCalled();
  });

  it("still cancels the request when the caller cancels", async () => {
    let requestSignal: CancellationSignal | undefined;
    const segmentFetcher: ISegmentFetcher<ArrayBuffer> = (_content, _callbacks, signal) =>
      new Promise<void>((_resolve, reject) => {
        requestSignal = signal;
        signal.register(reject);
      });
    const canceller = new TaskCanceller("test");

    const loading = loadAndPushSegment(
      makeSegmentInfo(),
      new DummyMainSourceBufferInterface(),
      segmentFetcher,
      canceller.signal,
    );
    canceller.cancel("test");

    await expect(loading).rejects.toBeInstanceOf(CancellationError);
    expect(requestSignal?.isCancelled()).toBe(true);
  });
});
