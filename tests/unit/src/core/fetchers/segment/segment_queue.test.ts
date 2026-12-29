import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IPrioritizedSegmentFetcher } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import type { ISegmentQueueContext } from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import { OtherError } from "../../../../../../src/errors/index.ts";
import type {
  ISegmentParserParsedInitChunk,
  ISegmentParserParsedMediaChunk,
} from "../../../../../../src/transports/types.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import {
  createSegment,
  DummyAdaptation,
  DummyManifest,
  DummyPeriod,
  DummyRepresentation,
} from "../../../../mocks/manifest.ts";
import { createDeferredPromise } from "../../../../mocks/utils.ts";

type PrepareArgs = Parameters<IPrioritizedSegmentFetcher<unknown>["prepareRequest"]>;

const mockLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../../../../../../src/log.ts", () => ({ default: mockLog }));

const mockCreateRequest = vi.fn<(...args: PrepareArgs) => Promise<void> | void>();
const mockUpdatePriority = vi.fn<(context: PrepareArgs[0], priority: number) => void>();

function makeMediaSegment(id: string) {
  return createSegment({ id });
}

function makeInitSegment(id: string) {
  return createSegment({ id, isInit: true, duration: 0, end: 0 });
}

function makeContent(type: "audio" | "video" = "video"): ISegmentQueueContext {
  return {
    adaptation: new DummyAdaptation({ type }),
    manifest: new DummyManifest(),
    period: new DummyPeriod(),
    representation: new DummyRepresentation({ trackType: type }),
  };
}

function makeMediaChunk(chunkData = "data"): ISegmentParserParsedMediaChunk<string> {
  return {
    segmentType: "media",
    chunkData,
    chunkInfos: null,
    chunkSize: undefined,
    chunkOffset: 0,
    appendWindow: [undefined, undefined],
    protectionData: [],
  };
}

function makeInitChunk(initTimescale?: number): ISegmentParserParsedInitChunk<string> {
  return {
    segmentType: "init",
    initializationData: null,
    initializationDataSize: undefined,
    protectionData: [],
    initTimescale,
  };
}

/** Only starting the prepared request invokes the simulated fetcher. */
function makeSegmentFetcher(): IPrioritizedSegmentFetcher<unknown> {
  return {
    prepareRequest: (context, priority, callbacks, signal) => ({
      start: () => {
        mockCreateRequest(context, priority, callbacks, signal)?.catch(callbacks.onError);
      },
      updatePriority: (newPriority) => mockUpdatePriority(context, newPriority),
    }),
  };
}

/** Default interrupted reference (not interrupted). */
function makeInterruptedRef(initial = false) {
  return new SharedReference<boolean>(initial);
}

/**
 * Helper that captures the callbacks passed to `createRequest` for a given
 * call index and exposes controls to simulate request lifecycle events.
 */
function captureRequestCallbacks(callIndex = 0) {
  const [, , callbacks] = mockCreateRequest.mock.calls[callIndex];
  return callbacks;
}

function getRequestSignal(callIndex: number) {
  const [, , , signal] = mockCreateRequest.mock.calls[callIndex];
  return signal;
}

function completeInit(callIndex: number) {
  const callbacks = captureRequestCallbacks(callIndex);
  callbacks.onChunk(() => makeInitChunk(48000));
  callbacks.onAllChunksReceived();
  callbacks.onComplete();
}

describe("SegmentQueue", () => {
  let fetcher: ReturnType<typeof makeSegmentFetcher>;
  let interruptedRef: SharedReference<boolean>;

  beforeEach(() => {
    fetcher = makeSegmentFetcher();
    interruptedRef = makeInterruptedRef();
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it("owns the init request before synchronous startup callbacks", () => {
    const content = makeContent();
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const initSeg = makeInitSegment("I");
    let downloadQueue = queue.resetForContent(content, initSeg, undefined);

    let requestedDuringStart;
    mockCreateRequest.mockImplementationOnce((_ctx, _priority, callbacks) => {
      requestedDuringStart = queue.getRequestedInitSegment();
      downloadQueue.setValue([{ segment: initSeg, priority: 2 }]);
      queue.stop("replace init request");
      downloadQueue = queue.resetForContent(makeContent(), initSeg, undefined);
      downloadQueue.setValue([{ segment: initSeg, priority: 3 }]);
      // The cancelled request must not clear its replacement.
      callbacks.onComplete();
      return Promise.resolve();
    });
    downloadQueue.setValue([{ segment: initSeg, priority: 1 }]);

    expect(requestedDuringStart).toBe(initSeg);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
    expect(mockUpdatePriority).toHaveBeenCalledWith(
      { ...content, segment: initSeg, nextSegment: undefined },
      2,
    );
    expect(getRequestSignal(0).isCancelled()).toBe(true);
    expect(getRequestSignal(1).isCancelled()).toBe(false);
    expect(queue.getRequestedInitSegment()).toBe(initSeg);
  });

  it("owns the media request before synchronous startup callbacks", () => {
    const content = makeContent();
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const mediaSeg = makeMediaSegment("M");
    const downloadQueue = queue.resetForContent(content, null, undefined);

    let requestedDuringStart;
    mockCreateRequest.mockImplementationOnce((_ctx, _priority, callbacks) => {
      requestedDuringStart = queue.getRequestedMediaSegment();
      downloadQueue.setValue([{ segment: mediaSeg, priority: 2 }]);
      downloadQueue.setValue([]);
      downloadQueue.setValue([{ segment: mediaSeg, priority: 3 }]);
      // The cancelled request must not clear its replacement.
      callbacks.onComplete();
      return Promise.resolve();
    });
    downloadQueue.setValue([{ segment: mediaSeg, priority: 1 }]);

    expect(requestedDuringStart).toBe(mediaSeg);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
    expect(mockUpdatePriority).toHaveBeenCalledWith(
      { ...content, segment: mediaSeg, nextSegment: undefined },
      2,
    );
    expect(getRequestSignal(0).isCancelled()).toBe(true);
    expect(getRequestSignal(1).isCancelled()).toBe(false);
    expect(queue.getRequestedMediaSegment()).toBe(mediaSeg);
  });

  describe("constructor / initial state", () => {
    it("initialises with no pending requests", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });
  });

  describe("stop()", () => {
    it("does nothing when called before resetForContent", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      expect(() => queue.stop("test")).not.toThrow();
    });

    it("cancels ongoing content after resetForContent", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content = makeContent();
      const downloadQueue = queue.resetForContent(content, null, undefined);

      // Finishing the SharedReference signals the canceller propagated.
      // We check by verifying that further updates on the returned ref do
      // NOT trigger new requests after stop().
      queue.stop("reason");

      // NOTE: Doing this in dev build might trigger console.error calls, we
      // mute it in case
      vi.spyOn(console, "error").mockImplementation(noop);

      // Push a media segment – should not start a request.
      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      // createRequest should never have been called (no init, queue was stopped).
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it("keeps content installed by a cancellation callback during stop", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const firstSegment = makeMediaSegment("A");
      const nextSegment = makeMediaSegment("B");
      downloadQueue.setValue([{ segment: firstSegment, priority: 1 }]);
      const firstSignal = getRequestSignal(0);
      firstSignal.register(() => {
        const nextQueue = queue.resetForContent(makeContent(), null, undefined);
        nextQueue.setValue([{ segment: nextSegment, priority: 1 }]);
      });

      queue.stop("stop first content");

      expect(firstSignal.isCancelled()).toBe(true);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const nextSignal = getRequestSignal(1);
      expect(nextSignal.isCancelled()).toBe(false);
      expect(queue.getRequestedMediaSegment()).toBe(nextSegment);

      queue.stop("stop replacement content");

      expect(nextSignal.isCancelled()).toBe(true);
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("does not emit events from an init request restarted while stopping", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
      // Init is requested before media, so media is cancelled first
      downloadQueue.setValue([{ segment: init, priority: 1 }]);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const initCallbacks = captureRequestCallbacks(0);
      const initSignal = getRequestSignal(0);
      const onEvent = vi.fn();
      queue.addEventListener("requestRetry", onEvent);
      queue.addEventListener("parsedSegment", onEvent);
      queue.addEventListener("fullyLoadedSegment", onEvent);
      queue.addEventListener("segmentRequestEnded", onEvent);

      // As if cancelling media restarted init, served from the init cache
      let initCancelledFirst: boolean | undefined;
      getRequestSignal(1).register(() => {
        initCancelledFirst = initSignal.isCancelled();
        initCallbacks.onRetry(new OtherError("PIPELINE_LOAD_ERROR", "network error"));
        initCallbacks.onChunk(() => makeInitChunk(1000));
        initCallbacks.onAllChunksReceived();
        initCallbacks.onComplete();
      });

      queue.stop("stop content");

      expect(initCancelledFirst).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("does not report an error from an init request failing while stopping", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
      // Init is requested before media, so media is cancelled first
      downloadQueue.setValue([{ segment: init, priority: 1 }]);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const initCallbacks = captureRequestCallbacks(0);
      const onError = vi.fn();
      queue.addEventListener("error", onError);

      getRequestSignal(1).register(() => {
        initCallbacks.onError(new Error("init request failed"));
      });

      queue.stop("stop content");

      expect(onError).not.toHaveBeenCalled();
    });

    it("does not emit events from a media request restarted while stopping", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      // Media is requested before init, so init is cancelled first
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const mediaCallbacks = captureRequestCallbacks(0);
      const mediaSignal = getRequestSignal(0);
      // With init metadata known, media chunks are parsed right away
      captureRequestCallbacks(1).onChunk(() => makeInitChunk(1000));
      const onEvent = vi.fn();
      queue.addEventListener("requestRetry", onEvent);
      queue.addEventListener("parsedSegment", onEvent);
      queue.addEventListener("fullyLoadedSegment", onEvent);
      queue.addEventListener("segmentRequestEnded", onEvent);
      queue.addEventListener("queueEnded", onEvent);

      let mediaCancelledFirst: boolean | undefined;
      getRequestSignal(1).register(() => {
        mediaCancelledFirst = mediaSignal.isCancelled();
        mediaCallbacks.onRetry(new OtherError("PIPELINE_LOAD_ERROR", "network error"));
        mediaCallbacks.onChunk(() => makeMediaChunk());
        mediaCallbacks.onAllChunksReceived();
        mediaCallbacks.onComplete();
      });

      queue.stop("stop content");

      expect(mediaCancelledFirst).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("does not report an error from a media request failing while stopping", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      // Media is requested before init, so init is cancelled first
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const mediaCallbacks = captureRequestCallbacks(0);
      const onError = vi.fn();
      queue.addEventListener("error", onError);

      getRequestSignal(1).register(() => {
        mediaCallbacks.onError(new Error("media request failed"));
      });

      queue.stop("stop content");

      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe("resetForContent()", () => {
    it("cancels the previous content when called a second time", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content1 = makeContent("video");
      const downloadQueue1 = queue.resetForContent(content1, null, undefined);

      const content2 = makeContent("audio");
      queue.resetForContent(content2, null, undefined);

      // NOTE: Doing this in dev build might trigger console.error calls, we
      // mute it in case
      vi.spyOn(console, "error").mockImplementation(noop);

      // After the second call, the first downloadQueue should be finished;
      // pushing on it has no further effect.
      expect(() => downloadQueue1.setValue([])).not.toThrow();
    });

    it("keeps content installed by a cancellation callback during reset", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const firstSegment = makeMediaSegment("A");
      const nextSegment = makeMediaSegment("B");
      downloadQueue.setValue([{ segment: firstSegment, priority: 1 }]);
      const firstSignal = getRequestSignal(0);
      firstSignal.register(() => {
        const nextQueue = queue.resetForContent(makeContent(), null, undefined);
        nextQueue.setValue([{ segment: nextSegment, priority: 1 }]);
      });

      // The nested call is the latest one: this one is superseded.
      const supersededQueue = queue.resetForContent(makeContent(), null, undefined);

      expect(firstSignal.isCancelled()).toBe(true);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const nextSignal = getRequestSignal(1);
      expect(nextSignal.isCancelled()).toBe(false);
      expect(queue.getRequestedMediaSegment()).toBe(nextSegment);

      // NOTE: Doing this in dev build might trigger console.error calls, we
      // mute it in case
      vi.spyOn(console, "error").mockImplementation(noop);

      // The superseded reference is already finished
      supersededQueue.setValue([{ segment: makeMediaSegment("C"), priority: 1 }]);
      expect(supersededQueue.getValue()).toEqual([]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedMediaSegment()).toBe(nextSegment);

      queue.stop("stop replacement content");

      expect(nextSignal.isCancelled()).toBe(true);
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("does not expose the previous content's requests while resetting", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);

      const requestedDuringCancel: unknown[] = [];
      for (const signal of [getRequestSignal(0), getRequestSignal(1)]) {
        signal.register(() => {
          requestedDuringCancel.push(
            queue.getRequestedMediaSegment(),
            queue.getRequestedInitSegment(),
          );
        });
      }

      queue.resetForContent(makeContent(), init, undefined);

      expect(getRequestSignal(0).isCancelled()).toBe(true);
      expect(getRequestSignal(1).isCancelled()).toBe(true);
      expect(requestedDuringCancel).toEqual([null, null, null, null]);
    });

    it("does not emit events from an init request restarted while resetting", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
      // Init is requested before media, so media is cancelled first
      downloadQueue.setValue([{ segment: init, priority: 1 }]);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const initCallbacks = captureRequestCallbacks(0);
      const initSignal = getRequestSignal(0);
      const onEvent = vi.fn();
      queue.addEventListener("requestRetry", onEvent);
      queue.addEventListener("parsedSegment", onEvent);
      queue.addEventListener("fullyLoadedSegment", onEvent);
      queue.addEventListener("segmentRequestEnded", onEvent);

      // As if cancelling media restarted init, served from the init cache
      let initCancelledFirst: boolean | undefined;
      getRequestSignal(1).register(() => {
        initCancelledFirst = initSignal.isCancelled();
        initCallbacks.onRetry(new OtherError("PIPELINE_LOAD_ERROR", "network error"));
        initCallbacks.onChunk(() => makeInitChunk(1000));
        initCallbacks.onAllChunksReceived();
        initCallbacks.onComplete();
      });

      queue.resetForContent(makeContent(), null, undefined);

      expect(initCancelledFirst).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
    });

    it("does not report an error from an init request failing while resetting", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
      // Init is requested before media, so media is cancelled first
      downloadQueue.setValue([{ segment: init, priority: 1 }]);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const initCallbacks = captureRequestCallbacks(0);
      const onError = vi.fn();
      queue.addEventListener("error", onError);

      getRequestSignal(1).register(() => {
        initCallbacks.onError(new Error("init request failed"));
      });

      queue.resetForContent(makeContent(), null, undefined);

      expect(onError).not.toHaveBeenCalled();
    });

    it("does not emit events from a media request restarted while resetting", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      // Media is requested before init, so init is cancelled first
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const mediaCallbacks = captureRequestCallbacks(0);
      const mediaSignal = getRequestSignal(0);
      // With init metadata known, media chunks are parsed right away
      captureRequestCallbacks(1).onChunk(() => makeInitChunk(1000));
      const onEvent = vi.fn();
      queue.addEventListener("requestRetry", onEvent);
      queue.addEventListener("parsedSegment", onEvent);
      queue.addEventListener("fullyLoadedSegment", onEvent);
      queue.addEventListener("segmentRequestEnded", onEvent);
      queue.addEventListener("queueEnded", onEvent);

      let mediaCancelledFirst: boolean | undefined;
      getRequestSignal(1).register(() => {
        mediaCancelledFirst = mediaSignal.isCancelled();
        mediaCallbacks.onRetry(new OtherError("PIPELINE_LOAD_ERROR", "network error"));
        mediaCallbacks.onChunk(() => makeMediaChunk());
        mediaCallbacks.onAllChunksReceived();
        mediaCallbacks.onComplete();
      });

      queue.resetForContent(makeContent(), null, undefined);

      expect(mediaCancelledFirst).toBe(false);
      expect(onEvent).not.toHaveBeenCalled();
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("does not report an error from a media request failing while resetting", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      // Media is requested before init, so init is cancelled first
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const mediaCallbacks = captureRequestCallbacks(0);
      const onError = vi.fn();
      queue.addEventListener("error", onError);

      getRequestSignal(1).register(() => {
        mediaCallbacks.onError(new Error("media request failed"));
      });

      queue.resetForContent(makeContent(), null, undefined);

      expect(onError).not.toHaveBeenCalled();
    });

    it("returns a SharedReference with default empty value", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const ref = queue.resetForContent(makeContent(), null, undefined);
      expect(ref.getValue()).toEqual([]);
    });
  });

  describe("getRequestedInitSegment / getRequestedMediaSegment", () => {
    it("returns null when no requests are in flight", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      queue.resetForContent(makeContent(), null, undefined);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("returns the init segment once its request starts", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content = makeContent();
      const initSeg = makeInitSegment("init-1");
      const downloadQueue = queue.resetForContent(content, initSeg, undefined);
      downloadQueue.setValue([{ segment: initSeg, priority: 1 }]);

      expect(queue.getRequestedInitSegment()).toEqual(initSeg);
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("returns the media segment once its request starts", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content = makeContent();
      // This content has no init prerequisite.
      const downloadQueue = queue.resetForContent(content, null, undefined);

      const mediaSeg = makeMediaSegment("media-1");
      downloadQueue.setValue([{ segment: mediaSeg, priority: 2 }]);

      expect(queue.getRequestedMediaSegment()).toEqual(mediaSeg);
    });

    it("returns null for a media request being cancelled by a head change", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);

      // Runs before the SegmentQueue's own cancellation listener
      let requestedDuringCancel: unknown = "not called";
      getRequestSignal(0).register(() => {
        requestedDuringCancel = queue.getRequestedMediaSegment();
      });
      const segB = makeMediaSegment("B");
      downloadQueue.setValue([{ segment: segB, priority: 1 }]);

      expect(requestedDuringCancel).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBe(segB);
    });

    it("returns null for a media request being cancelled by an emptied queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);

      let requestedDuringCancel: unknown = "not called";
      getRequestSignal(0).register(() => {
        requestedDuringCancel = queue.getRequestedMediaSegment();
      });
      downloadQueue.setValue([]);

      expect(requestedDuringCancel).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("returns a media request started during the previous one's cancellation", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);

      let requestedDuringCancel: unknown = "not called";
      getRequestSignal(0).register(() => {
        downloadQueue.setValue([{ segment: segA, priority: 1 }]);
        requestedDuringCancel = queue.getRequestedMediaSegment();
      });
      downloadQueue.setValue([{ segment: makeMediaSegment("B"), priority: 1 }]);

      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(getRequestSignal(1).isCancelled()).toBe(false);
      expect(requestedDuringCancel).toBe(segA);
      expect(queue.getRequestedMediaSegment()).toBe(segA);
    });

    it("returns a downloaded media segment until it's done waiting for init", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const segA = makeMediaSegment("A");
      const requested: Record<string, unknown> = {};
      queue.addEventListener("parsedSegment", ({ segmentType }) => {
        if (segmentType === "media") {
          requested.parsed = queue.getRequestedMediaSegment();
        }
      });
      queue.addEventListener("fullyLoadedSegment", () => {
        requested.fullyLoaded = queue.getRequestedMediaSegment();
      });
      queue.addEventListener("segmentRequestEnded", () => {
        requested.ended = queue.getRequestedMediaSegment();
      });
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      expect(queue.getRequestedMediaSegment()).toBe(segA);

      completeInit(1);
      expect(requested).toEqual({ parsed: segA, fullyLoaded: segA, ended: null });
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("keeps a media segment waiting for init when the same head is wanted again", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const segA = makeMediaSegment("A");
      const parsed = vi.fn();
      const ended = vi.fn();
      queue.addEventListener("parsedSegment", (event) => {
        if (event.segmentType === "media") {
          parsed(event);
        }
      });
      queue.addEventListener("segmentRequestEnded", ended);
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      // What `RepresentationStream` does on a non-urgent termination
      const requested = queue.getRequestedMediaSegment();
      expect(requested).toBe(segA);
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);

      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedMediaSegment()).toBe(segA);

      completeInit(1);
      expect(parsed).toHaveBeenCalledTimes(1);
      expect(ended).toHaveBeenCalledWith(segA);
    });

    it("returns null for a media segment waiting for init dropped by a head change", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      let requestedDuringCancel: unknown = "not called";
      getRequestSignal(0).register(() => {
        requestedDuringCancel = queue.getRequestedMediaSegment();
      });
      const segB = makeMediaSegment("B");
      downloadQueue.setValue([{ segment: segB, priority: 1 }]);

      expect(requestedDuringCancel).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBe(segB);
    });

    it("returns null for a media segment waiting for init dropped by an emptied queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      let requestedDuringCancel: unknown = "not called";
      getRequestSignal(0).register(() => {
        requestedDuringCancel = queue.getRequestedMediaSegment();
      });
      downloadQueue.setValue([]);

      expect(requestedDuringCancel).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });
  });

  describe("media segment downloading", () => {
    it("does not start a request when queue is empty", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      queue.resetForContent(makeContent(), null, undefined);
      // The default wanted list is empty.
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it("starts a request when a segment is added to the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });

    it("updates priority when segment priority changes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const seg = makeMediaSegment("s1");
      downloadQueue.setValue([{ segment: seg, priority: 5 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Change priority of the same segment
      downloadQueue.setValue([{ segment: seg, priority: 1 }]);

      expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
      expect(mockUpdatePriority).toHaveBeenCalledWith(expect.anything(), 1);
    });

    it("restarts the queue when the next needed segment changes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Swap to a different segment at the head of the queue
      downloadQueue.setValue([{ segment: makeMediaSegment("s2"), priority: 1 }]);

      // A second createRequest should have been issued for the new segment
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("emits queueEnded after the last media request ended", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const events: string[] = [];
      queue.addEventListener("segmentRequestEnded", ({ id }) => events.push(id));
      queue.addEventListener("queueEnded", () => events.push("queueEnded"));

      downloadQueue.setValue([
        { segment: makeMediaSegment("A"), priority: 1 },
        { segment: makeMediaSegment("B"), priority: 1 },
      ]);
      captureRequestCallbacks(0).onAllChunksReceived();
      captureRequestCallbacks(0).onComplete();
      expect(events).toEqual(["A"]);

      captureRequestCallbacks(1).onAllChunksReceived();
      captureRequestCallbacks(1).onComplete();
      expect(events).toEqual(["A", "B", "queueEnded"]);
    });

    it("ignores an init entry when the content has no init segment", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const queueEndedHandler = vi.fn();
      queue.addEventListener("queueEnded", queueEndedHandler);

      downloadQueue.setValue([
        { segment: makeMediaSegment("A"), priority: 1 },
        { segment: makeInitSegment("other"), priority: 1 },
      ]);
      captureRequestCallbacks(0).onAllChunksReceived();
      captureRequestCallbacks(0).onComplete();

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(downloadQueue.getValue()).toEqual([]);
      expect(queueEndedHandler).toHaveBeenCalledTimes(1);
      expect(mockLog.error).toHaveBeenCalledTimes(1);
    });

    it("does not emit queueEnded when the queue is emptied through its reference", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const queueEndedHandler = vi.fn();
      queue.addEventListener("queueEnded", queueEndedHandler);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      // Now empty the queue while request is in-flight
      downloadQueue.setValue([]);

      expect(queueEndedHandler).not.toHaveBeenCalled();
    });

    it("does not emit queueEnded when interruption ends on an empty queue", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      queue.resetForContent(makeContent(), null, undefined);
      const queueEndedHandler = vi.fn();
      queue.addEventListener("queueEnded", queueEndedHandler);

      interruptedRef.setValue(true);
      interruptedRef.setValue(false);

      expect(queueEndedHandler).not.toHaveBeenCalled();
    });

    it("does not emit queueEnded when a cancellation callback clears the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const emptyQueueHandler = vi.fn();
      queue.addEventListener("queueEnded", emptyQueueHandler);
      downloadQueue.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);

      // The request's cancellation also clears the queue
      const signal = getRequestSignal(0);
      signal.register(() => downloadQueue.setValue([]));
      downloadQueue.setValue([]);

      expect(signal.isCancelled()).toBe(true);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      expect(emptyQueueHandler).not.toHaveBeenCalled();
    });

    it("can request the same media again from its cancellation callback", () => {
      const requested = vi.fn();
      mockCreateRequest.mockImplementation(({ segment }) => {
        requested(segment);
      });
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);

      // The request's cancellation asks for that same segment again
      const signal = getRequestSignal(0);
      signal.register(() => downloadQueue.setValue([{ segment: segA, priority: 1 }]));
      downloadQueue.setValue([{ segment: makeMediaSegment("B"), priority: 1 }]);

      expect(signal.isCancelled()).toBe(true);
      expect(requested).toHaveBeenCalledTimes(2);
      expect(requested).toHaveBeenNthCalledWith(1, segA);
      expect(requested).toHaveBeenNthCalledWith(2, segA);
      expect(queue.getRequestedMediaSegment()).toBe(segA);
    });

    it("emits requestRetry when onRetry callback is invoked", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const retryHandler = vi.fn();
      queue.addEventListener("requestRetry", retryHandler);

      const seg = makeMediaSegment("s1");
      downloadQueue.setValue([{ segment: seg, priority: 1 }]);

      const callbacks = captureRequestCallbacks(0);
      const fakeError = new OtherError("PIPELINE_LOAD_ERROR", "network error");
      callbacks.onRetry(fakeError);

      expect(retryHandler).toHaveBeenCalledWith({ segment: seg, error: fakeError });
    });

    it("emits fullyLoadedSegment after onAllChunksReceived (no init wait)", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const fullyLoadedHandler = vi.fn();
      queue.addEventListener("fullyLoadedSegment", fullyLoadedHandler);

      const seg = makeMediaSegment("s1");
      downloadQueue.setValue([{ segment: seg, priority: 1 }]);

      const callbacks = captureRequestCallbacks(0);
      callbacks.onAllChunksReceived();

      expect(fullyLoadedHandler).toHaveBeenCalledWith(seg);
    });

    it("emits parsedSegment for a media chunk without an init segment", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const parsedHandler = vi.fn();
      queue.addEventListener("parsedSegment", parsedHandler);

      const seg = makeMediaSegment("s1");
      downloadQueue.setValue([{ segment: seg, priority: 1 }]);

      const callbacks = captureRequestCallbacks(0);
      const fakeChunkData = makeMediaChunk("data");
      callbacks.onChunk(() => fakeChunkData);

      expect(parsedHandler).toHaveBeenCalled();
      expect(parsedHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          segmentType: "media",
          segment: seg,
        }),
      );
    });

    it("moves to the next segment after onComplete is called", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const seg1 = makeMediaSegment("s1");
      const seg2 = makeMediaSegment("s2");
      downloadQueue.setValue([
        { segment: seg1, priority: 1 },
        { segment: seg2, priority: 1 },
      ]);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Simulate end of first request
      const callbacks = captureRequestCallbacks(0);
      callbacks.onComplete();

      // A second request should have started for s2
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("emits segmentRequestEnded for a media segment before the next request", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const seg1 = makeMediaSegment("s1");
      const seg2 = makeMediaSegment("s2");
      let requestedOnEnd: unknown;
      const events: string[] = [];
      mockCreateRequest.mockImplementation(({ segment }) => {
        events.push(segment.id);
      });
      const requestEndedHandler = vi.fn(() => {
        requestedOnEnd = queue.getRequestedMediaSegment();
        events.push("first request ended");
      });
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);

      downloadQueue.setValue([
        { segment: seg1, priority: 1 },
        { segment: seg2, priority: 1 },
      ]);

      const callbacks = captureRequestCallbacks(0);
      callbacks.onAllChunksReceived();
      expect(requestEndedHandler).not.toHaveBeenCalled();

      callbacks.onComplete();
      expect(requestEndedHandler).toHaveBeenCalledTimes(1);
      expect(requestEndedHandler).toHaveBeenCalledWith(seg1);
      expect(requestedOnEnd).toBeNull();
      expect(events).toEqual([seg1.id, "first request ended", seg2.id]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("lets fully loaded media finish after a queue update", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      const segB = makeMediaSegment("B");
      const requestEndedHandler = vi.fn();
      let requestedBeforeEnd: unknown;
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);
      queue.addEventListener("fullyLoadedSegment", () => {
        downloadQueue.setValue([{ segment: segB, priority: 1 }]);
        requestedBeforeEnd = queue.getRequestedMediaSegment();
      });

      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      const callbacks = captureRequestCallbacks(0);
      const signal = getRequestSignal(0);
      callbacks.onChunk(() => makeMediaChunk());
      callbacks.onAllChunksReceived();
      callbacks.onComplete();

      expect(signal.isCancelled()).toBe(false);
      expect(requestedBeforeEnd).toBe(segA);
      expect(requestEndedHandler).toHaveBeenCalledTimes(1);
      expect(requestEndedHandler).toHaveBeenCalledWith(segA);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedMediaSegment()).toBe(segB);
    });

    it("lets fully loaded media waiting for init finish after a queue update", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const segA = makeMediaSegment("A");
      const segB = makeMediaSegment("B");
      const requestEndedHandler = vi.fn();
      let requestedBeforeEnd: unknown;
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);
      queue.addEventListener("fullyLoadedSegment", (segment) => {
        if (segment === segA) {
          downloadQueue.setValue([{ segment: segB, priority: 1 }]);
          requestedBeforeEnd = queue.getRequestedMediaSegment();
        }
      });

      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      const callbacks = captureRequestCallbacks(0);
      const signal = getRequestSignal(0);
      callbacks.onChunk(() => makeMediaChunk());
      callbacks.onAllChunksReceived();
      callbacks.onComplete();

      completeInit(1);

      expect(signal.isCancelled()).toBe(false);
      expect(requestedBeforeEnd).toBe(segA);
      expect(requestEndedHandler).toHaveBeenCalledTimes(2);
      expect(requestEndedHandler).toHaveBeenCalledWith(segA);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(queue.getRequestedMediaSegment()).toBe(segB);
    });

    it("emits init events before media events when media loads before init", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const events: string[] = [];
      queue.addEventListener("parsedSegment", ({ segment }) => {
        events.push(`${segment.id} parsed`);
      });
      queue.addEventListener("fullyLoadedSegment", ({ id }) => {
        events.push(`${id} loaded`);
      });
      queue.addEventListener("segmentRequestEnded", ({ id }) => {
        events.push(`${id} ended`);
      });
      queue.addEventListener("queueEnded", () => events.push("queueEnded"));
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);

      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();
      expect(events).toEqual([]);

      completeInit(1);
      expect(events).toEqual([
        "init parsed",
        "init loaded",
        "init ended",
        "A parsed",
        "A loaded",
        "A ended",
        "queueEnded",
      ]);
    });

    it("releases deferred media when init ends, then starts the next media once", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      const events: string[] = [];
      mockCreateRequest.mockImplementation(({ segment }) => {
        events.push(segment.id);
      });
      wanted.setValue([a]);
      const media = captureRequestCallbacks(0);
      media.onAllChunksReceived();
      media.onComplete();

      queue.addEventListener("fullyLoadedSegment", (segment) => {
        if (segment === a.segment) {
          events.push("A loaded");
          wanted.setValue([b]);
        }
      });
      queue.addEventListener("segmentRequestEnded", (segment) => {
        events.push(`${segment.id} ended`);
      });
      completeInit(1);

      expect(events).toEqual([
        a.segment.id,
        init.id,
        "init ended",
        "A loaded",
        "A ended",
        b.segment.id,
      ]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
    });

    it("doesn't request twice if a segmentRequestEnded listener restarts the queue", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const seg1 = makeMediaSegment("s1");
      const seg2 = makeMediaSegment("s2");
      queue.addEventListener("segmentRequestEnded", () => {
        downloadQueue.setValue([{ segment: seg2, priority: 1 }]);
      });

      downloadQueue.setValue([{ segment: seg1, priority: 1 }]);

      captureRequestCallbacks(0).onComplete();
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ segment: seg2 }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(queue.getRequestedMediaSegment()).toBe(seg2);
    });

    it("keeps a fresh request for the same head when interrupted during handoff", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(makeContent(), null, undefined);
      const item = { segment: makeMediaSegment("A"), priority: 1 };
      queue.addEventListener("segmentRequestEnded", () => {
        expect(wanted.getValue()).toEqual([]);
        interruptedRef.setValue(true);
        wanted.setValue([item]);
      });
      wanted.setValue([item]);
      captureRequestCallbacks().onAllChunksReceived();
      captureRequestCallbacks().onComplete();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      interruptedRef.setValue(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedMediaSegment()).toBe(item.segment);
    });

    it("discards waiting media when the queue is cleared, even while interrupted", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const empty = vi.fn();
      const parsed = vi.fn();
      queue.addEventListener("queueEnded", empty);
      queue.addEventListener("parsedSegment", parsed);
      wanted.setValue([{ segment: makeMediaSegment("media"), priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();
      interruptedRef.setValue(true);
      wanted.setValue([]);
      expect(getRequestSignal(0).isCancelled()).toBe(true);
      expect(getRequestSignal(1).isCancelled()).toBe(true);
      completeInit(1);
      expect(parsed).not.toHaveBeenCalled();
      expect(empty).not.toHaveBeenCalled();
    });

    it("keeps the init priority requested by a cancellation callback", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const b = { segment: makeMediaSegment("B"), priority: 1 };

      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 0 }]);

      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      const initSignal = getRequestSignal(1);
      getRequestSignal(0).register(() => {
        wanted.setValue([b]);
      });
      wanted.setValue([]);

      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(initSignal.isCancelled()).toBe(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
      expect(mockUpdatePriority).toHaveBeenCalledWith(
        expect.objectContaining({ segment: init }),
        1,
      );
    });

    it("does not restart init after a cancellation callback stops the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      const initSignal = getRequestSignal(1);
      getRequestSignal(0).register(() => queue.stop("test"));
      wanted.setValue([{ segment: init, priority: 2 }]);

      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(initSignal.isCancelled()).toBe(true);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("does not apply an obsolete media priority to init after a nested update", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const b = { segment: makeMediaSegment("B"), priority: 1 };

      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 0 }]);

      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();

      const initSignal = getRequestSignal(1);
      const mediaSignal = getRequestSignal(0);
      mediaSignal.register(() => wanted.setValue([b]));
      wanted.setValue([{ segment: makeMediaSegment("C"), priority: 2 }]);

      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(initSignal.isCancelled()).toBe(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
      expect(mockUpdatePriority).toHaveBeenCalledWith(
        expect.objectContaining({ segment: init }),
        1,
      );
    });

    it("does not process discarded media when init arrives during its cancellation", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const parse = vi.fn(() => makeMediaChunk());
      const loaded = vi.fn();
      const ended = vi.fn();
      const empty = vi.fn();
      queue.addEventListener("fullyLoadedSegment", loaded);
      queue.addEventListener("segmentRequestEnded", ended);
      queue.addEventListener("queueEnded", empty);
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      const media = captureRequestCallbacks(0);
      media.onChunk(parse);
      media.onAllChunksReceived();
      media.onComplete();
      const signal = getRequestSignal(0);
      signal.register(() => {
        completeInit(1);
      });
      wanted.setValue([]);
      expect(parse).not.toHaveBeenCalled();
      expect(loaded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ isInit: true }),
      );
      expect(ended).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ isInit: true }),
      );
      expect(empty).toHaveBeenCalledTimes(1);
    });

    it("can ask for A again from the callback that cancels its deferred parsing", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const first = [a];
      wanted.setValue(first);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();
      const signal = getRequestSignal(0);
      signal.register(() => wanted.setValue(first));
      wanted.setValue([]);
      expect(queue.getRequestedMediaSegment()).toBe(a.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("does not process a reused queue twice after a nested update", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const next = [{ segment: makeInitSegment("init"), priority: 0 }];
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      getRequestSignal(0).register(() => {
        wanted.setValue(next);
        captureRequestCallbacks(1).onComplete();
      });
      wanted.setValue(next);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedInitSegment()).toBeNull();
    });

    it("does not emit queueEnded after an end listener stops the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(makeContent(), null, undefined);
      const empty = vi.fn();
      queue.addEventListener("queueEnded", empty);
      queue.addEventListener("segmentRequestEnded", () => queue.stop("done"));
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      captureRequestCallbacks().onAllChunksReceived();
      captureRequestCallbacks().onComplete();
      expect(empty).not.toHaveBeenCalled();
    });

    it("discards a replaced waiter and keeps the new head until init", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const ended: string[] = [];
      queue.addEventListener("segmentRequestEnded", (segment) => ended.push(segment.id));
      const parsed = vi.fn();
      queue.addEventListener("parsedSegment", ({ segmentType, segment }) => {
        if (segmentType === "media") {
          parsed(segment.id);
        }
      });

      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);
      const segmentACallbacks = captureRequestCallbacks(0);
      segmentACallbacks.onChunk(() => makeMediaChunk());
      segmentACallbacks.onAllChunksReceived();
      segmentACallbacks.onComplete();
      wanted.setValue([...wanted.getValue()]); // Same head: keep the download.

      wanted.setValue([{ segment: makeMediaSegment("B"), priority: 1 }]);
      const segmentBCallbacks = captureRequestCallbacks(2);
      segmentBCallbacks.onChunk(() => makeMediaChunk());
      segmentBCallbacks.onAllChunksReceived();
      segmentBCallbacks.onComplete();
      wanted.setValue([...wanted.getValue()]); // Same head: keep the download.

      completeInit(1);
      expect(parsed).toHaveBeenCalledTimes(1);
      expect(parsed).toHaveBeenCalledWith("B");
      expect(ended).toEqual(["init", "B"]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(wanted.getValue()).toEqual([]);
    });

    it("cancels the active download when switching back to a discarded waiter", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      wanted.setValue([a]);
      const media = captureRequestCallbacks(0);
      const parseDiscarded = vi.fn(() => makeMediaChunk());
      media.onChunk(parseDiscarded);
      media.onAllChunksReceived();
      media.onComplete();
      wanted.setValue([b]);
      const bSignal = getRequestSignal(2);
      wanted.setValue([a]);
      expect(bSignal.isCancelled()).toBe(true);
      expect(queue.getRequestedMediaSegment()).toBe(a.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(4);
      completeInit(1);
      expect(parseDiscarded).not.toHaveBeenCalled();
    });

    it("discards remaining media work if its parsed listener asks for another segment", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      const completed = vi.fn();
      queue.addEventListener("fullyLoadedSegment", completed);
      queue.addEventListener("parsedSegment", ({ segmentType }) => {
        if (segmentType === "media") {
          wanted.setValue([b]);
        }
      });
      wanted.setValue([a]);
      const media = captureRequestCallbacks(0);
      media.onChunk(() => makeMediaChunk());
      media.onAllChunksReceived();
      media.onComplete();
      completeInit(1);
      expect(completed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ isInit: true }),
      );
      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("emits error and stops when the request promise rejects", async () => {
      const request = createDeferredPromise<void>();
      mockCreateRequest.mockReturnValueOnce(request.promise);

      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      const errorHandler = vi.fn();
      queue.addEventListener("error", errorHandler);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      const fakeErr = new Error("fatal");
      request.reject(fakeErr);
      await expect(request.promise).rejects.toBe(fakeErr);

      expect(errorHandler).toHaveBeenCalledWith(fakeErr);
    });
  });

  describe("init segment downloading", () => {
    it("starts just the configured init when explicitly requested without media", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([{ segment: init, priority: 2 }]);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        2,
        expect.anything(),
        expect.anything(),
      );
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("emits parsedSegment when an init chunk arrives", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const parsedInitHandler = vi.fn();
      queue.addEventListener("parsedSegment", parsedInitHandler);
      wanted.setValue([{ segment: init, priority: 0 }]);

      captureRequestCallbacks().onChunk(() => makeInitChunk(90000));

      expect(parsedInitHandler).toHaveBeenCalledTimes(1);
      expect(parsedInitHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          segmentType: "init",
          segment: init,
        }),
      );
    });

    it("uses the first media segment's priority for init and cancels init when the queue is cleared", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const a = { segment: makeMediaSegment("A"), priority: 5 };
      const b = { segment: makeMediaSegment("B"), priority: 0 };
      wanted.setValue([a, b]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ segment: init }),
        5,
        expect.anything(),
        expect.anything(),
      );
      const initSignal = getRequestSignal(1);

      wanted.setValue([{ ...a, priority: 1 }, b]);
      wanted.setValue([a, b]);
      wanted.setValue([]);

      expect(mockUpdatePriority).toHaveBeenCalledWith(
        expect.objectContaining({ segment: init }),
        1,
      );
      expect(mockUpdatePriority).toHaveBeenLastCalledWith(
        expect.objectContaining({ segment: init }),
        5,
      );
      expect(initSignal.isCancelled()).toBe(true);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("keeps the explicit init's priority when higher-priority media downloads", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([
        { segment: init, priority: 8 },
        { segment: makeMediaSegment("A"), priority: 1 },
      ]);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        8,
        expect.anything(),
        expect.anything(),
      );

      captureRequestCallbacks(1).onChunk(() => makeInitChunk());
      const media = captureRequestCallbacks(0);
      media.onAllChunksReceived();
      media.onComplete();

      expect(mockUpdatePriority).not.toHaveBeenCalled();
      expect(wanted.getValue()).toHaveLength(2);
      expect(wanted.getValue()[0]).toEqual({ segment: init, priority: 8 });
      captureRequestCallbacks(1).onAllChunksReceived();
      captureRequestCallbacks(1).onComplete();
      expect(wanted.getValue()).toEqual([]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("emits queueEnded after the init of an init-only queue ended", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const events: string[] = [];
      queue.addEventListener("segmentRequestEnded", ({ id }) => events.push(id));
      queue.addEventListener("queueEnded", () => events.push("queueEnded"));
      wanted.setValue([{ segment: init, priority: 2 }]);

      const initCallbacks = captureRequestCallbacks(0);
      initCallbacks.onChunk(() => makeInitChunk());
      initCallbacks.onAllChunksReceived();
      initCallbacks.onComplete();

      expect(wanted.getValue()).toEqual([]);
      expect(events).toEqual(["init", "queueEnded"]);
    });

    it("waits for the trailing init before emitting queueEnded", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const queueEndedHandler = vi.fn();
      queue.addEventListener("queueEnded", queueEndedHandler);
      wanted.setValue([
        { segment: makeMediaSegment("A"), priority: 1 },
        { segment: init, priority: 1 },
      ]);

      const initCallbacks = captureRequestCallbacks(1);
      initCallbacks.onChunk(() => makeInitChunk());
      initCallbacks.onAllChunksReceived();
      initCallbacks.onComplete();
      expect(queueEndedHandler).not.toHaveBeenCalled();

      captureRequestCallbacks(0).onAllChunksReceived();
      captureRequestCallbacks(0).onComplete();
      expect(queueEndedHandler).not.toHaveBeenCalled();
      expect(queue.getRequestedInitSegment()).toBe(init);
      completeInit(2);
      expect(queueEndedHandler).toHaveBeenCalledTimes(1);
    });

    it("cancels the init-only request when the wanted list is cleared", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([{ segment: init, priority: 2 }]);
      const signal = getRequestSignal(0);

      wanted.setValue([]);
      expect(signal.isCancelled()).toBe(true);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(mockUpdatePriority).not.toHaveBeenCalled();
    });

    it("keeps an explicit init request when only media still needs it", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([{ segment: init, priority: 2 }]);
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 1 }]);

      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(mockUpdatePriority).toHaveBeenCalledWith(
        expect.objectContaining({ segment: init }),
        1,
      );
    });

    it("loads consecutive initializations before starting media", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const initItem = { segment: init, priority: 1 };
      const media = { segment: makeMediaSegment("A"), priority: 2 };

      wanted.setValue([initItem, initItem, media]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(queue.getRequestedInitSegment()).toBe(init);
      completeInit(0);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      completeInit(1);
      expect(queue.getRequestedMediaSegment()).toBe(media.segment);
    });

    it("keeps a queued init between media segments even when an implicit init is needed", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const a = { segment: makeMediaSegment("A"), priority: 3 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      const initItem = { segment: init, priority: 2 };

      const queueEnded = vi.fn();
      queue.addEventListener("queueEnded", queueEnded);

      wanted.setValue([a, initItem, b]);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ segment: a.segment, nextSegment: init }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ segment: init }),
        a.priority,
        expect.anything(),
        expect.anything(),
      );
      const mediaCallbacks = captureRequestCallbacks(0);
      mediaCallbacks.onAllChunksReceived();
      mediaCallbacks.onComplete();
      expect(wanted.getValue()).toEqual([a, initItem, b]);

      completeInit(1);
      expect(wanted.getValue()).toEqual([initItem, b]);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      expect(mockCreateRequest.mock.calls[2][1]).toBe(initItem.priority);

      completeInit(2);
      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(wanted.getValue()).toEqual([b]);
      expect(mockLog.error).not.toHaveBeenCalled();

      const bCallbacks = captureRequestCallbacks(3);
      bCallbacks.onAllChunksReceived();
      bCallbacks.onComplete();
      expect(queueEnded).toHaveBeenCalledTimes(1);
    });

    it("can request the same init after resetting for new content", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const initItem = { segment: init, priority: 2 };
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      wanted.setValue([initItem]);
      const first = captureRequestCallbacks(0);
      first.onChunk(() => makeInitChunk());
      first.onAllChunksReceived();
      first.onComplete();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      const next = queue.resetForContent(makeContent(), init, undefined);
      next.setValue([initItem]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(queue.getRequestedInitSegment()).toBe(init);
    });

    it("delivers init to all parsedSegment listeners before media requested from an init event", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const initEntry = { segment: init, priority: 1 };
      const media = makeMediaSegment("media");
      const events: string[] = [];
      const parseMedia = vi.fn(() => makeMediaChunk());
      queue.addEventListener("parsedSegment", ({ segmentType, segment }) => {
        if (segmentType === "init") {
          expect(segment).toBe(init);
          wanted.setValue([{ segment: media, priority: 1 }]);
          captureRequestCallbacks(1).onChunk(parseMedia);
        }
      });
      queue.addEventListener("parsedSegment", ({ segmentType }) => {
        events.push(segmentType);
      });

      wanted.setValue([initEntry]);
      completeInit(0);
      expect(parseMedia).toHaveBeenCalledWith(48000);
      expect(events).toEqual(["init", "media"]);
    });

    it("ignores a different init without blocking media or its required init", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const other = { segment: makeInitSegment("other"), priority: 2 };
      const media = { segment: makeMediaSegment("media"), priority: 1 };
      const wanted = queue.resetForContent(makeContent(), init, undefined);

      wanted.setValue([other]);
      expect(mockCreateRequest).not.toHaveBeenCalled();
      expect(mockLog.error).toHaveBeenCalledTimes(1);
      wanted.setValue([other, media]);
      expect(wanted.getValue()).toEqual([media]);
      expect(queue.getRequestedMediaSegment()).toBe(media.segment);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("requests media again when its end listener queues a new init ahead of it", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const initEntry = { segment: init, priority: 2 };
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      wanted.setValue([a, b]);
      const media = captureRequestCallbacks(0);
      completeInit(1);
      queue.addEventListener("segmentRequestEnded", (segment) => {
        if (segment === a.segment) {
          wanted.setValue([initEntry, a, b]);
        }
      });

      media.onAllChunksReceived();
      media.onComplete();
      expect(wanted.getValue()).toEqual([initEntry, a, b]);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      completeInit(2);
      expect(wanted.getValue()).toEqual([a, b]);
      expect(queue.getRequestedMediaSegment()).toBe(a.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(4);
    });

    it("requests init again from its end listener before emitting queueEnded", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 2 };
      const ended = vi.fn();
      const parsed = vi.fn();
      const requestAgain = vi.fn().mockImplementationOnce(() => wanted.setValue([entry]));
      queue.addEventListener("segmentRequestEnded", requestAgain);
      queue.addEventListener("parsedSegment", parsed);
      queue.addEventListener("queueEnded", ended);
      interruptedRef.setValue(true);
      wanted.setValue([entry]);
      completeInit(0);
      interruptedRef.setValue(false);

      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(wanted.getValue()).toEqual([entry]);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(ended).not.toHaveBeenCalled();

      completeInit(1);
      expect(parsed).toHaveBeenCalledTimes(2);
      expect(requestAgain).toHaveBeenCalledTimes(2);
      expect(wanted.getValue()).toEqual([]);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(ended).toHaveBeenCalledTimes(1);
      expect(mockLog.warn).not.toHaveBeenCalled();

      wanted.setValue([{ segment: makeInitSegment("other"), priority: 2 }]);
      expect(mockLog.error).toHaveBeenCalledTimes(1);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("cancels media when init is requested again and restarts it only after init finishes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 2 };
      const media = { segment: makeMediaSegment("A"), priority: 1 };
      const parsed = vi.fn();
      queue.addEventListener("parsedSegment", (event) => {
        if (event.segmentType === "media") {
          parsed(event);
        }
      });
      wanted.setValue([media]);
      completeInit(1);
      const cancelled = captureRequestCallbacks(0);

      wanted.setValue([entry, media, entry]);
      expect(wanted.getValue()).toEqual([entry, media, entry]);
      expect(mockCreateRequest.mock.calls[0][3].isCancelled()).toBe(true);
      expect(mockCreateRequest.mock.calls[2][1]).toBe(entry.priority);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      cancelled.onChunk(() => makeMediaChunk());
      cancelled.onAllChunksReceived();
      cancelled.onComplete();
      expect(parsed).not.toHaveBeenCalled();

      const secondInitRequest = captureRequestCallbacks(2);
      secondInitRequest.onChunk(() => makeInitChunk(48000));
      secondInitRequest.onAllChunksReceived();
      interruptedRef.setValue(true);
      interruptedRef.setValue(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      secondInitRequest.onComplete();
      expect(wanted.getValue()).toEqual([media, entry]);
      expect(queue.getRequestedMediaSegment()).toBe(media.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(4);
      captureRequestCallbacks(3).onChunk(() => makeMediaChunk());
      expect(parsed).toHaveBeenCalledTimes(1);
    });

    it("cancels the second init request and starts media immediately when init is removed from the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 8 };
      const a = { segment: makeMediaSegment("A"), priority: 3 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      wanted.setValue([entry]);
      completeInit(0);

      wanted.setValue([entry, a]);
      expect(queue.getRequestedMediaSegment()).toBeNull();
      expect(queue.getRequestedInitSegment()).toBe(init);
      wanted.setValue([b]);
      expect(mockCreateRequest.mock.calls[1][3].isCancelled()).toBe(true);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("starts media from fullyLoadedSegment but waits for the second init to end before parsing", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 2 };
      const media = { segment: makeMediaSegment("A"), priority: 1 };
      wanted.setValue([entry]);
      completeInit(0);

      wanted.setValue([entry, media]);
      const parse = vi.fn(() => makeMediaChunk());
      const events: string[] = [];
      queue.addEventListener("parsedSegment", ({ segment }) => {
        events.push(`${segment.id} parsed`);
      });
      queue.addEventListener("fullyLoadedSegment", (segment) => {
        events.push(`${segment.id} loaded`);
        if (segment === init) {
          wanted.setValue([media]);
          const callbacks = captureRequestCallbacks(2);
          callbacks.onChunk(parse);
          callbacks.onAllChunksReceived();
          callbacks.onComplete();
        }
      });
      queue.addEventListener("segmentRequestEnded", (segment) => {
        events.push(`${segment.id} ended`);
      });
      const secondInitRequest = captureRequestCallbacks(1);
      secondInitRequest.onChunk(() => makeInitChunk(90000));
      secondInitRequest.onAllChunksReceived();
      expect(getRequestSignal(1).isCancelled()).toBe(false);
      expect(queue.getRequestedInitSegment()).toBe(init);
      expect(queue.getRequestedMediaSegment()).toBe(media.segment);
      expect(parse).not.toHaveBeenCalled();

      expect(events).toEqual(["init parsed", "init loaded"]);
      secondInitRequest.onComplete();
      expect(events).toEqual([
        "init parsed",
        "init loaded",
        "init ended",
        "A parsed",
        "A loaded",
        "A ended",
      ]);
      expect(parse).toHaveBeenCalledExactlyOnceWith(90000);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("uses the queue set by the second init request's cancellation callback", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 2 };
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      wanted.setValue([entry]);
      completeInit(0);

      wanted.setValue([entry, a]);
      mockCreateRequest.mock.calls[1][3].register(() => wanted.setValue([b]));
      wanted.setValue([a]);

      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("starts media only once when a listener changes the queue as the second init request ends", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const entry = { segment: init, priority: 2 };
      const a = { segment: makeMediaSegment("A"), priority: 1 };
      const b = { segment: makeMediaSegment("B"), priority: 1 };
      wanted.setValue([entry]);
      completeInit(0);
      wanted.setValue([entry, a]);
      queue.addEventListener("segmentRequestEnded", () => wanted.setValue([b]));
      completeInit(1);

      expect(queue.getRequestedMediaSegment()).toBe(b.segment);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it("emits fullyLoadedSegment for init segment after onAllChunksReceived", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const initSeg = makeInitSegment("init-1");
      const downloadQueue = queue.resetForContent(makeContent(), initSeg, undefined);
      const fullyLoadedHandler = vi.fn();
      queue.addEventListener("fullyLoadedSegment", fullyLoadedHandler);
      downloadQueue.setValue([{ segment: initSeg, priority: 0 }]);

      const callbacks = captureRequestCallbacks(0);
      const fakeInitData = makeInitChunk(90000);
      callbacks.onChunk(() => fakeInitData);
      callbacks.onAllChunksReceived();

      expect(fullyLoadedHandler).toHaveBeenCalledWith(initSeg);
    });

    it("lets fully loaded init finish after a queue update", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const initSeg = makeInitSegment("init-1");
      const downloadQueue = queue.resetForContent(makeContent(), initSeg, undefined);
      let requestedOnEnd: unknown;
      const requestEndedHandler = vi.fn(() => {
        requestedOnEnd = queue.getRequestedInitSegment();
      });
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);
      queue.addEventListener("fullyLoadedSegment", () => {
        downloadQueue.setValue([]);
      });

      downloadQueue.setValue([{ segment: initSeg, priority: 0 }]);

      const callbacks = captureRequestCallbacks(0);
      const fakeInitData = makeInitChunk(90000);
      callbacks.onChunk(() => fakeInitData);
      callbacks.onAllChunksReceived();
      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(queue.getRequestedInitSegment()).toBe(initSeg);
      expect(requestEndedHandler).not.toHaveBeenCalled();

      callbacks.onComplete();
      expect(requestEndedHandler).toHaveBeenCalledTimes(1);
      expect(requestEndedHandler).toHaveBeenCalledWith(initSeg);
      expect(requestedOnEnd).toBeNull();
    });
  });

  describe("isMediaSegmentQueueInterrupted", () => {
    it("does not start media requests when interrupted from the start", () => {
      const interrupted = makeInterruptedRef(true);
      const queue = new SegmentQueue(fetcher, interrupted);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it("resumes from the latest head after fully loaded media finishes", () => {
      const requested = vi.fn();
      mockCreateRequest.mockImplementation(({ segment }) => {
        requested(segment);
      });
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      const segB = makeMediaSegment("B");
      const segC = makeMediaSegment("C");
      const requestEndedHandler = vi.fn();
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);
      queue.addEventListener("fullyLoadedSegment", () => {
        downloadQueue.setValue([{ segment: segB, priority: 1 }]);
        interruptedRef.setValue(false);
        downloadQueue.setValue([{ segment: segC, priority: 1 }]);
      });

      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      interruptedRef.setValue(true);
      const callbacks = captureRequestCallbacks(0);
      callbacks.onChunk(() => makeMediaChunk());
      callbacks.onAllChunksReceived();
      callbacks.onComplete();

      expect(requested).toHaveBeenCalledTimes(2);
      expect(requested).toHaveBeenNthCalledWith(1, segA);
      expect(requested).toHaveBeenNthCalledWith(2, segC);
      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(requestEndedHandler).toHaveBeenCalledTimes(1);
      expect(requestEndedHandler).toHaveBeenCalledWith(segA);
      expect(queue.getRequestedMediaSegment()).toBe(segC);
    });

    it("resumes from the latest head after media waiting for init finishes", () => {
      const requested = vi.fn();
      mockCreateRequest.mockImplementation(({ segment }) => {
        requested(segment);
      });
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const initSeg = makeInitSegment("I");
      const downloadQueue = queue.resetForContent(makeContent(), initSeg, undefined);
      const segA = makeMediaSegment("A");
      const segB = makeMediaSegment("B");
      const segC = makeMediaSegment("C");
      const requestEndedHandler = vi.fn();
      queue.addEventListener("segmentRequestEnded", requestEndedHandler);
      queue.addEventListener("fullyLoadedSegment", (segment) => {
        if (segment === segA) {
          downloadQueue.setValue([{ segment: segB, priority: 1 }]);
          interruptedRef.setValue(false);
          downloadQueue.setValue([{ segment: segC, priority: 1 }]);
        }
      });

      downloadQueue.setValue([{ segment: segA, priority: 1 }]);
      interruptedRef.setValue(true);
      const callbacks = captureRequestCallbacks(0);
      callbacks.onChunk(() => makeMediaChunk());
      callbacks.onAllChunksReceived();
      callbacks.onComplete();

      completeInit(1);

      expect(requested).toHaveBeenCalledTimes(3);
      expect(requested).toHaveBeenNthCalledWith(1, segA);
      expect(requested).toHaveBeenNthCalledWith(2, initSeg);
      expect(requested).toHaveBeenNthCalledWith(3, segC);
      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(requestEndedHandler).toHaveBeenCalledTimes(2);
      expect(requestEndedHandler).toHaveBeenCalledWith(segA);
      expect(requestEndedHandler).toHaveBeenCalledWith(initSeg);
      expect(queue.getRequestedMediaSegment()).toBe(segC);
    });

    it("keeps the in-flight media request when interruption ends", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const queueEndedHandler = vi.fn();
      queue.addEventListener("queueEnded", queueEndedHandler);
      const segA = makeMediaSegment("A");
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);

      interruptedRef.setValue(true);
      interruptedRef.setValue(false);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(queue.getRequestedMediaSegment()).toBe(segA);
      expect(queueEndedHandler).not.toHaveBeenCalled();
    });

    it("keeps the in-flight media request when interruption ends twice", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      downloadQueue.setValue([{ segment: segA, priority: 1 }]);

      interruptedRef.setValue(false);
      interruptedRef.setValue(false);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(getRequestSignal(0).isCancelled()).toBe(false);
      expect(queue.getRequestedMediaSegment()).toBe(segA);
    });

    it("starts the next media request only once interruption ends", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
      const segA = makeMediaSegment("A");
      const segB = makeMediaSegment("B");
      downloadQueue.setValue([
        { segment: segA, priority: 1 },
        { segment: segB, priority: 1 },
      ]);

      interruptedRef.setValue(true);
      const callbacks = captureRequestCallbacks(0);
      callbacks.onAllChunksReceived();
      callbacks.onComplete();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(queue.getRequestedMediaSegment()).toBeNull();

      interruptedRef.setValue(false);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      expect(mockCreateRequest).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ segment: segB }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(queue.getRequestedMediaSegment()).toBe(segB);
    });

    it("does not replace media that finished loading during the resume itself", () => {
      const requested = vi.fn();
      mockCreateRequest.mockImplementation(({ segment }) => {
        requested(segment.id);
      });
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(makeContent(), null, undefined);
      const want = (id: string) =>
        wanted.setValue([{ segment: makeMediaSegment(id), priority: 1 }]);
      want("A");
      interruptedRef.setValue(true);
      // Interruption ends while A's request is being cancelled
      getRequestSignal(0).register(() => {
        expect(queue.getRequestedMediaSegment()).toBeNull();
        interruptedRef.setValue(false);
        const b = captureRequestCallbacks(1);
        b.onChunk(() => makeMediaChunk());
        b.onAllChunksReceived();
      });
      queue.addEventListener("fullyLoadedSegment", () => want("C"));
      want("B");

      expect(queue.getRequestedMediaSegment()?.id).toBe("B");
      captureRequestCallbacks(1).onComplete();
      expect(queue.getRequestedMediaSegment()?.id).toBe("C");
      expect(requested).toHaveBeenCalledTimes(3);
      expect(requested).toHaveBeenNthCalledWith(1, "A");
      expect(requested).toHaveBeenNthCalledWith(2, "B");
      expect(requested).toHaveBeenNthCalledWith(3, "C");
    });

    it("keeps the second entry's priority when the first completes during cancellation", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(makeContent(), null, undefined);
      const b = makeMediaSegment("B");
      wanted.setValue([{ segment: makeMediaSegment("A"), priority: 3 }]);
      interruptedRef.setValue(true);
      mockCreateRequest.mock.calls[0][3].register(() => {
        interruptedRef.setValue(false);
        const firstB = captureRequestCallbacks(1);
        firstB.onChunk(() => makeMediaChunk());
        firstB.onAllChunksReceived();
        firstB.onComplete();
      });

      wanted.setValue([
        { segment: b, priority: 1 },
        { segment: b, priority: 8 },
      ]);

      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(mockCreateRequest.mock.calls[1][1]).toBe(1);
      expect(mockCreateRequest.mock.calls[2][0].segment).toBe(b);
      expect(mockCreateRequest.mock.calls[2][1]).toBe(8);
      expect(mockUpdatePriority).not.toHaveBeenCalled();
    });

    it("resumes media requests when interrupted flag goes back to false", () => {
      const interrupted = makeInterruptedRef(true);
      const queue = new SegmentQueue(fetcher, interrupted);
      const downloadQueue = queue.resetForContent(makeContent(), null, undefined);

      downloadQueue.setValue([{ segment: makeMediaSegment("s1"), priority: 1 }]);

      expect(mockCreateRequest).not.toHaveBeenCalled();

      // Lift the interruption
      interrupted.setValue(false);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe("segment event ordering", () => {
    type RequestCallbacks = PrepareArgs[2];
    type RequestEvent = "parsedSegment" | "fullyLoadedSegment" | "segmentRequestEnded";
    const requestEvents: RequestEvent[] = [
      "parsedSegment",
      "fullyLoadedSegment",
      "segmentRequestEnded",
    ];

    function setUp(init: ReturnType<typeof makeInitSegment> | null) {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const trace: string[] = [];
      // Record the start of each emission, before any reentrant listener runs.
      queue.addEventListener("parsedSegment", ({ segment }) => {
        trace.push(`${segment.id} parsed`);
      });
      queue.addEventListener("fullyLoadedSegment", ({ id }) =>
        trace.push(`${id} loaded`),
      );
      queue.addEventListener("segmentRequestEnded", ({ id }) =>
        trace.push(`${id} ended`),
      );
      return { queue, wanted, trace };
    }

    function entry(segment: ReturnType<typeof makeMediaSegment>) {
      return { segment, priority: 1 };
    }

    function request(segment: ReturnType<typeof makeMediaSegment>, occurrence = 0) {
      const call = mockCreateRequest.mock.calls.filter(([context]) => {
        return context.segment === segment;
      })[occurrence];
      expect(
        call,
        `request for ${segment.id} (occurrence ${occurrence + 1})`,
      ).toBeDefined();
      return call[2];
    }

    function finish(callbacks: RequestCallbacks) {
      callbacks.onAllChunksReceived();
      callbacks.onComplete();
    }

    function finishMedia(callbacks: RequestCallbacks) {
      callbacks.onChunk(() => makeMediaChunk());
      finish(callbacks);
    }

    function finishInit(callbacks: RequestCallbacks) {
      callbacks.onChunk(() => makeInitChunk(48000));
      finish(callbacks);
    }

    function segmentEvents(id: string) {
      return [`${id} parsed`, `${id} loaded`, `${id} ended`];
    }

    function onSegmentEvent(
      queue: SegmentQueue<unknown>,
      event: RequestEvent,
      segment: ReturnType<typeof makeMediaSegment>,
      callback: () => void,
    ) {
      if (event === "parsedSegment") {
        queue.addEventListener(event, (parsed) => {
          if (parsed.segment === segment) {
            callback();
          }
        });
      } else {
        queue.addEventListener(event, (emitted) => {
          if (emitted === segment) {
            callback();
          }
        });
      }
    }

    function setUpInitAndTwoMedia() {
      const init = makeInitSegment("I");
      const a = makeMediaSegment("A");
      const b = makeMediaSegment("B");
      return { init, a, b, ...setUp(init) };
    }

    const initAndTwoMediaEvents = [
      ...segmentEvents("I"),
      ...segmentEvents("A"),
      ...segmentEvents("B"),
    ];

    describe.each(["explicit", "implicit"] as const)("with %s init", (initMode) => {
      function setUpDelivery() {
        const { init, a, b, queue, wanted, trace } = setUpInitAndTwoMedia();
        const parseA = vi.fn(() => makeMediaChunk());
        const receiveA = (callbacks: RequestCallbacks) => {
          callbacks.onChunk(parseA);
          callbacks.onChunk(parseA);
          finish(callbacks);
        };
        const enqueue = () => {
          wanted.setValue(
            initMode === "explicit"
              ? [entry(init), entry(a), entry(b)]
              : [entry(a), entry(b)],
          );
        };
        const expectDelivered = () => {
          expect(trace).toEqual([
            ...segmentEvents("I"),
            "A parsed",
            ...segmentEvents("A"),
            ...segmentEvents("B"),
          ]);
          expect(parseA.mock.calls).toEqual([[48000], [48000]]);
          expect(mockCreateRequest).toHaveBeenCalledTimes(3);
        };
        mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
          if (segment === b) {
            finishMedia(callbacks);
          }
        });
        return { init, a, b, queue, trace, parseA, receiveA, enqueue, expectDelivered };
      }

      it("holds completed media until init ends", () => {
        const { init, a, trace, parseA, receiveA, enqueue, expectDelivered } =
          setUpDelivery();
        enqueue();
        receiveA(request(a));
        expect(trace).toEqual([]);
        expect(parseA).not.toHaveBeenCalled();

        const initRequest = request(init);
        initRequest.onChunk(() => makeInitChunk(48000));
        initRequest.onAllChunksReceived();
        expect(trace).toEqual(["I parsed", "I loaded"]);
        expect(parseA).not.toHaveBeenCalled();

        initRequest.onComplete();
        expectDelivered();
      });

      it("orders delivery when init finishes first", () => {
        const { init, a, trace, receiveA, enqueue, expectDelivered } = setUpDelivery();
        enqueue();
        finishInit(request(init));
        expect(trace).toEqual(segmentEvents("I"));

        receiveA(request(a));
        expectDelivered();
      });

      it("holds media when a synchronous retry listener resumes the queue", () => {
        const { init, a, b, queue, trace, parseA, receiveA, enqueue, expectDelivered } =
          setUpDelivery();
        const retry = vi.fn(() => {
          interruptedRef.setValue(true);
          interruptedRef.setValue(false);
        });
        queue.addEventListener("requestRetry", retry);
        mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
          if (segment === a) {
            callbacks.onRetry(new OtherError("PIPELINE_LOAD_ERROR", "test retry"));
            receiveA(callbacks);
          } else if (segment === b) {
            finishMedia(callbacks);
          }
        });

        enqueue();
        expect(retry).toHaveBeenCalledTimes(1);
        expect(trace).toEqual([]);
        expect(parseA).not.toHaveBeenCalled();

        finishInit(request(init));
        expectDelivered();
      });
    });

    function setUpInterruption() {
      const setup = setUpInitAndTwoMedia();
      const { init, a, b, wanted } = setup;
      mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
        if (segment === a || segment === b) {
          finishMedia(callbacks);
        }
      });
      const enqueue = () => wanted.setValue([entry(init), entry(a), entry(b)]);
      return { ...setup, enqueue };
    }

    it("only delivers init while initially interrupted", () => {
      const { init, trace, enqueue } = setUpInterruption();
      interruptedRef.setValue(true);
      enqueue();
      finishInit(request(init));
      expect(trace).toEqual(segmentEvents("I"));
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      interruptedRef.setValue(false);
      expect(trace).toEqual(initAndTwoMediaEvents);
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
    });

    it.each(["init", "first media"] as const)(
      "orders delivery when the %s end listener interrupts the queue",
      (which) => {
        const { init, a, queue, trace, enqueue } = setUpInterruption();
        onSegmentEvent(queue, "segmentRequestEnded", which === "init" ? init : a, () => {
          interruptedRef.setValue(true);
        });
        enqueue();
        finishInit(request(init));
        expect(trace).toEqual([...segmentEvents("I"), ...segmentEvents("A")]);
        expect(mockCreateRequest).toHaveBeenCalledTimes(2);

        interruptedRef.setValue(false);
        expect(trace).toEqual(initAndTwoMediaEvents);
        expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      },
    );

    it.each(requestEvents)(
      "orders events when an init %s listener queues media",
      (event) => {
        const init = makeInitSegment("I");
        const media = makeMediaSegment("A");
        const { queue, wanted, trace } = setUp(init);
        onSegmentEvent(queue, event, init, () => wanted.setValue([entry(media)]));
        mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
          if (segment === media) {
            finishMedia(callbacks);
          }
        });

        wanted.setValue([entry(init)]);
        finishInit(request(init));

        expect(trace).toEqual([...segmentEvents("I"), ...segmentEvents("A")]);
        expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      },
    );

    it.each(requestEvents)(
      "orders events when a media %s listener queues the next segment",
      (event) => {
        const a = makeMediaSegment("A");
        const b = makeMediaSegment("B");
        const { queue, wanted, trace } = setUp(null);
        onSegmentEvent(queue, event, a, () => {
          wanted.setValue(event === "parsedSegment" ? [entry(a), entry(b)] : [entry(b)]);
        });
        mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
          if (segment === b) {
            finishMedia(callbacks);
          }
        });

        wanted.setValue([entry(a)]);
        finishMedia(request(a));

        expect(trace).toEqual([...segmentEvents("A"), ...segmentEvents("B")]);
        expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      },
    );

    function setUpDeferredMedia() {
      const { init, a, b, queue, wanted, trace } = setUpInitAndTwoMedia();
      wanted.setValue([entry(a)]);
      const parseA = vi.fn(() => makeMediaChunk());
      const aRequest = request(a);
      aRequest.onChunk(parseA);
      finish(aRequest);
      const originalInit = request(init);
      originalInit.onChunk(() => makeInitChunk(48000));
      return { b, queue, wanted, trace, parseA, originalInit };
    }

    it("delivers replacement media but not discarded media when init ends", () => {
      const { b, wanted, trace, parseA, originalInit } = setUpDeferredMedia();
      wanted.setValue([entry(b)]);
      finishMedia(request(b));
      finish(originalInit);

      expect(parseA).not.toHaveBeenCalled();
      expect(trace).toEqual([...segmentEvents("I"), ...segmentEvents("B")]);
    });

    it("discards deferred media when the queue is cleared", () => {
      const { wanted, trace, parseA, originalInit } = setUpDeferredMedia();
      wanted.setValue([]);
      finish(originalInit);

      expect(parseA).not.toHaveBeenCalled();
      expect(trace).toEqual(["I parsed"]);
    });

    it("discards deferred media when the queue is stopped", () => {
      const { queue, trace, parseA, originalInit } = setUpDeferredMedia();
      queue.stop("test");
      finish(originalInit);

      expect(parseA).not.toHaveBeenCalled();
      expect(trace).toEqual(["I parsed"]);
    });

    it("does not leak deferred events into new content after a reset", () => {
      const { b, queue, trace, parseA, originalInit } = setUpDeferredMedia();
      queue.resetForContent(makeContent(), null, undefined).setValue([entry(b)]);
      finish(originalInit);
      finishMedia(request(b));

      expect(parseA).not.toHaveBeenCalled();
      expect(trace).toEqual(["I parsed", ...segmentEvents("B")]);
    });

    function setUpInitRequeuedFromMedia(
      event: "fullyLoadedSegment" | "segmentRequestEnded",
      startRequeuedInit?: (callbacks: RequestCallbacks) => void,
    ) {
      const init = makeInitSegment("I");
      const a = makeMediaSegment("A");
      const { queue, wanted, trace } = setUp(init);
      wanted.setValue([entry(a)]);
      finishInit(request(init));
      const originalA = mockCreateRequest.mock.calls.filter(
        ([{ segment }]) => segment === a,
      )[0];
      const requeue = (segment: typeof a) => {
        if (segment === a) {
          queue.removeEventListener(event, requeue);
          wanted.setValue([entry(init), entry(a)]);
        }
      };
      queue.addEventListener(event, requeue);
      mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
        if (segment === init) {
          startRequeuedInit?.(callbacks);
        } else if (segment === a) {
          callbacks.onChunk(() => makeMediaChunk());
        }
      });
      return { init, a, wanted, trace, originalA };
    }

    function expectFlexibleRequeueFinished({
      a,
      init,
      wanted,
      trace,
      originalA,
    }: ReturnType<typeof setUpInitRequeuedFromMedia>) {
      expect(originalA?.[3].isCancelled()).toBe(false);
      expect(trace.filter((event) => event === "A ended")).toHaveLength(1);
      expect(trace.filter((event) => event.slice(0, 2) === "I ")).toEqual([
        ...segmentEvents("I"),
        ...segmentEvents("I"),
      ]);
      expect(
        mockCreateRequest.mock.calls.filter(([{ segment }]) => segment === init),
      ).toHaveLength(2);

      // End A → init → reload A is preferable, but fullyLoadedSegment does not
      // guarantee that ordering or that A will be reloaded at all.
      const mediaRequests = mockCreateRequest.mock.calls.filter(
        ([{ segment }]) => segment === a,
      );
      expect(mediaRequests.length).toBeLessThanOrEqual(2);
      const reload = mediaRequests[1];
      if (reload !== undefined) {
        expect(trace.filter((event) => event === "A parsed")).toHaveLength(2);
        expect(trace.lastIndexOf("A parsed")).toBeGreaterThan(
          trace.lastIndexOf("I ended"),
        );
        finish(reload[2]);
      }
      for (const event of segmentEvents("A")) {
        expect(trace.filter((emitted) => emitted === event)).toHaveLength(
          mediaRequests.length,
        );
      }
      expect(wanted.getValue()).toEqual([]);
    }

    it("lets the original media request finish when a requeued init delivers asynchronously", () => {
      const setup = setUpInitRequeuedFromMedia("fullyLoadedSegment");
      finishMedia(request(setup.a));
      finishInit(request(setup.init, 1));
      expectFlexibleRequeueFinished(setup);
    });

    it("lets the original media request finish when a requeued init delivers a synchronous chunk", () => {
      const setup = setUpInitRequeuedFromMedia("fullyLoadedSegment", (callbacks) => {
        callbacks.onChunk(() => makeInitChunk(90000));
      });
      finishMedia(request(setup.a));
      finish(request(setup.init, 1));
      expectFlexibleRequeueFinished(setup);
    });

    it("lets the original media request finish when a requeued init completes synchronously", () => {
      const setup = setUpInitRequeuedFromMedia("fullyLoadedSegment", finishInit);
      finishMedia(request(setup.a));
      expectFlexibleRequeueFinished(setup);
    });

    it("reloads media queued from segmentRequestEnded after a synchronous init", () => {
      const { a, trace, wanted } = setUpInitRequeuedFromMedia(
        "segmentRequestEnded",
        finishInit,
      );
      finishMedia(request(a));
      finish(request(a, 1));

      expect(trace).toEqual([
        ...segmentEvents("I"),
        ...segmentEvents("A"),
        ...segmentEvents("I"),
        ...segmentEvents("A"),
      ]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(4);
      expect(wanted.getValue()).toEqual([]);
    });
  });

  describe("media segment waiting on init metadata", () => {
    it("releases waiting media when init completes without a chunk", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const media = makeMediaSegment("media");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const parse = vi.fn(() => makeMediaChunk());
      const ended = vi.fn();
      queue.addEventListener("segmentRequestEnded", ended);
      wanted.setValue([{ segment: media, priority: 1 }]);

      const mediaCallbacks = captureRequestCallbacks(0);
      mediaCallbacks.onChunk(parse);
      mediaCallbacks.onAllChunksReceived();
      mediaCallbacks.onComplete();
      expect(parse).not.toHaveBeenCalled();

      const initCallbacks = captureRequestCallbacks(1);
      initCallbacks.onAllChunksReceived();
      initCallbacks.onComplete();
      expect(mockLog.warn).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledWith(undefined);
      expect(ended).toHaveBeenCalledTimes(2);
      expect(ended).toHaveBeenCalledWith(media);
      expect(ended).toHaveBeenCalledWith(init);
    });

    it("delays media parsing until the init request ends", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(
        makeContent(),
        makeInitSegment("init"),
        undefined,
      );

      const parsedTypes: string[] = [];
      queue.addEventListener("parsedSegment", ({ segmentType }) => {
        parsedTypes.push(segmentType);
      });

      const mediaSeg = makeMediaSegment("media-1");

      // Media demand also requests the configured init.
      downloadQueue.setValue([{ segment: mediaSeg, priority: 0 }]);

      // Two createRequest calls: one for init, one for media
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);

      const parse = vi.fn(() => makeMediaChunk("x"));
      captureRequestCallbacks(0).onChunk(parse);
      expect(parse).not.toHaveBeenCalled();

      const initCbs = captureRequestCallbacks(1);
      initCbs.onChunk(() => makeInitChunk());
      initCbs.onChunk(() => makeInitChunk(90000));
      initCbs.onChunk(() => makeInitChunk());
      initCbs.onAllChunksReceived();
      expect(parse).not.toHaveBeenCalled();
      expect(parsedTypes).toEqual(["init", "init", "init"]);

      initCbs.onComplete();
      expect(parse).toHaveBeenCalledExactlyOnceWith(90000);
      expect(parsedTypes).toEqual(["init", "init", "init", "media"]);
    });

    it("uses the new timescale to parse media requested when the second init request ends", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const media = makeMediaSegment("media");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const parse = vi.fn(() => makeMediaChunk());
      mockCreateRequest.mockImplementation(({ segment }, _priority, callbacks) => {
        if (segment === media) {
          callbacks.onChunk(parse); // synchronous chunk delivery
        }
      });

      wanted.setValue([{ segment: init, priority: 1 }]);
      completeInit(0); // 48000

      wanted.setValue([{ segment: init, priority: 1 }]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      queue.addEventListener("segmentRequestEnded", (segment) => {
        if (segment === init) {
          wanted.setValue([{ segment: media, priority: 1 }]);
        }
      });
      const lastListener = vi.fn();
      queue.addEventListener("segmentRequestEnded", lastListener);
      const secondInitRequest = captureRequestCallbacks(1);
      secondInitRequest.onChunk(() => makeInitChunk(90000));
      secondInitRequest.onAllChunksReceived();
      secondInitRequest.onComplete();

      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(lastListener).toHaveBeenCalledBefore(parse);
      expect(parse).toHaveBeenCalledExactlyOnceWith(90000);
    });

    it("requests init again when re-added from a media event following the init's end", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const init = makeInitSegment("init");
      const media = makeMediaSegment("media");
      const wanted = queue.resetForContent(makeContent(), init, undefined);
      const fullyLoaded = vi.fn();
      const ended = vi.fn();
      queue.addEventListener("fullyLoadedSegment", fullyLoaded);
      queue.addEventListener("segmentRequestEnded", ended);
      queue.addEventListener("parsedSegment", ({ segmentType }) => {
        if (segmentType === "media") {
          wanted.setValue([
            { segment: init, priority: 1 },
            { segment: media, priority: 1 },
          ]);
        }
      });

      wanted.setValue([
        { segment: init, priority: 1 },
        { segment: media, priority: 1 },
      ]);
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
      const mediaCallbacks = captureRequestCallbacks(0);
      const mediaSignal = getRequestSignal(0);
      mediaCallbacks.onChunk(() => makeMediaChunk());
      mediaCallbacks.onAllChunksReceived();
      mediaCallbacks.onComplete();

      completeInit(1);

      // The init had already ended when the media chunk was parsed: listing it
      // again asks for it again, and the media now has to wait for it.
      expect(mockCreateRequest).toHaveBeenCalledTimes(3);
      expect(mockCreateRequest).toHaveBeenLastCalledWith(
        expect.objectContaining({ segment: init }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(mediaSignal.isCancelled()).toBe(true);
      expect(fullyLoaded).not.toHaveBeenCalledWith(media);
      expect(ended).toHaveBeenCalledExactlyOnceWith(init);
      expect(queue.getRequestedInitSegment()).toBe(init);
    });
  });

  it("reports a media parse error without waiting for init", async () => {
    mockCreateRequest.mockImplementationOnce(
      (_content, _priority, _callbacks, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.register(reject);
        }),
    );
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
    const onError = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue([{ segment: makeMediaSegment("media"), priority: 1 }]);

    const parseError = new Error("Cannot parse the chunk");
    const mediaCallbacks = captureRequestCallbacks(0);
    mediaCallbacks.onChunk(() => {
      throw parseError;
    });
    mediaCallbacks.onAllChunksReceived();
    mediaCallbacks.onComplete();
    await Promise.resolve();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(parseError);
    expect(onFullyLoaded).not.toHaveBeenCalled();
  });

  it("reports a media parse error when init arrives after the download", async () => {
    const request = createDeferredPromise<void>();
    mockCreateRequest.mockImplementationOnce(
      (_content, _priority, _callbacks, signal) => {
        signal.register(request.reject);
        return request.promise;
      },
    );
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(
      makeContent(),
      makeInitSegment("init"),
      undefined,
    );
    const onError = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue([{ segment: makeMediaSegment("media"), priority: 1 }]);

    const parseError = new Error("Cannot parse the chunk");
    const mediaCallbacks = captureRequestCallbacks(0);
    mediaCallbacks.onChunk(() => {
      throw parseError;
    });
    mediaCallbacks.onAllChunksReceived();
    mediaCallbacks.onComplete();
    request.resolve();
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();
    completeInit(1);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(parseError);
    expect(onFullyLoaded).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ isInit: true }),
    );
  });

  it("reports an init segment parse error", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(
      makeContent(),
      makeInitSegment("init"),
      undefined,
    );
    const onError = vi.fn();
    const onParsedInit = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("parsedSegment", onParsedInit);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue([{ segment: makeInitSegment("init"), priority: 0 }]);

    const parseError = new Error("Cannot parse the init segment");
    const callbacks = captureRequestCallbacks(0);
    callbacks.onChunk(() => {
      throw parseError;
    });
    callbacks.onAllChunksReceived();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(parseError);
    expect(onParsedInit).not.toHaveBeenCalled();
    expect(onFullyLoaded).not.toHaveBeenCalled();
    const signal = getRequestSignal(0);
    expect(signal.isCancelled()).toBe(true);
  });

  it("does not emit an old init chunk when parsing resets the queue", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const initSeg = makeInitSegment("init");
    const downloadQueue = queue.resetForContent(makeContent(), initSeg, undefined);
    downloadQueue.setValue([{ segment: initSeg, priority: 1 }]);

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), null, undefined);
      queue.addEventListener("parsedSegment", onParsed);
      return makeInitChunk(90000);
    });
    captureRequestCallbacks(0).onChunk(parse);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("does not emit an old media chunk when parsing resets the queue", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
    downloadQueue.setValue([{ segment: makeMediaSegment("media"), priority: 1 }]);

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), null, undefined);
      queue.addEventListener("parsedSegment", onParsed);
      return makeMediaChunk();
    });
    captureRequestCallbacks(0).onChunk(parse);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("does not emit an old deferred media chunk when parsing resets the queue", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(
      makeContent(),
      makeInitSegment("init"),
      undefined,
    );
    downloadQueue.setValue([{ segment: makeMediaSegment("media"), priority: 1 }]);

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), null, undefined);
      queue.addEventListener("parsedSegment", onParsed);
      return makeMediaChunk();
    });
    const callbacks = captureRequestCallbacks(0);
    callbacks.onChunk(parse);
    // Parsing waits for the init segment
    expect(parse).not.toHaveBeenCalled();
    callbacks.onAllChunksReceived();
    callbacks.onComplete();
    completeInit(1);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("ignores a deferred parse error of a media segment no longer needed", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(
      makeContent(),
      makeInitSegment("init"),
      undefined,
    );
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    downloadQueue.setValue([{ segment: makeMediaSegment("media-1"), priority: 1 }]);

    // The first media segment is fully loaded but its parsing waits for the
    // init segment.
    const mediaCallbacks = captureRequestCallbacks(0);
    mediaCallbacks.onChunk(() => {
      throw new Error("Cannot parse the chunk");
    });
    mediaCallbacks.onAllChunksReceived();
    mediaCallbacks.onComplete();

    // Another media segment is now the most needed one.
    const nextMedia = makeMediaSegment("media-2");
    downloadQueue.setValue([{ segment: nextMedia, priority: 1 }]);
    expect(queue.getRequestedMediaSegment()).toBe(nextMedia);

    completeInit(1);

    expect(onError).not.toHaveBeenCalled();
    expect(queue.getRequestedMediaSegment()).toBe(nextMedia);
    const nextMediaSignal = getRequestSignal(2);
    expect(nextMediaSignal.isCancelled()).toBe(false);
  });

  it("ignores an init processing failure after cancellation during startup", async () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(
      makeContent(),
      makeInitSegment("init"),
      undefined,
    );
    const onError = vi.fn();
    const replacement = makeMediaSegment("replacement");
    queue.addEventListener("error", onError);
    queue.addEventListener("parsedSegment", () => {
      const nextQueue = queue.resetForContent(makeContent(), null, undefined);
      nextQueue.setValue([{ segment: replacement, priority: 1 }]);
      throw new Error("Processing failed after cancellation");
    });
    // Like the fetcher, return a promise but allow callbacks before returning.
    mockCreateRequest.mockImplementationOnce(async (_content, _priority, callbacks) => {
      callbacks.onChunk(() => makeInitChunk(90000));
    });

    downloadQueue.setValue([{ segment: makeInitSegment("init"), priority: 0 }]);
    await Promise.resolve();

    expect(onError).not.toHaveBeenCalled();
    expect(queue.getRequestedMediaSegment()).toBe(replacement);
  });

  it("can request the same init on new content from its fetcher's cancellation callback", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const init = makeInitSegment("I");
    const wanted = queue.resetForContent(makeContent(), init, undefined);
    mockCreateRequest.mockImplementationOnce((_ctx, _priority, _callbacks, signal) => {
      signal.register(() => {
        const nextQueue = queue.resetForContent(makeContent(), init, undefined);
        nextQueue.setValue([{ segment: init, priority: 0 }]);
      });
      return new Promise(noop);
    });
    wanted.setValue([{ segment: init, priority: 0 }]);
    queue.stop("test");
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    expect(queue.getRequestedInitSegment()).toBe(init);
    expect(getRequestSignal(1).isCancelled()).toBe(false);
  });

  it("ignores init chunks from a synchronous cancellation callback", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const init = makeInitSegment("initial");
    const downloadQueue = queue.resetForContent(makeContent(), init, undefined);
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    const initial = { segment: init, priority: 0 };
    downloadQueue.setValue([initial]);
    const callbacks = captureRequestCallbacks(0);
    const signal = getRequestSignal(0);
    // Listeners run in reverse registration order: the signal is cancelled,
    // but the queue's listener has not updated its completion flag yet.
    signal.register(() => {
      callbacks.onChunk(() => {
        throw new Error("Processing failed during cancellation");
      });
    });

    queue.stop("test");

    expect(signal.isCancelled()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    const nextQueue = queue.resetForContent(makeContent(), init, undefined);
    nextQueue.setValue([initial]);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
  });

  it("ignores a media processing failure before its cancellation listener runs", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), null, undefined);
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    const initial = { segment: makeMediaSegment("initial"), priority: 0 };
    downloadQueue.setValue([initial]);
    const callbacks = captureRequestCallbacks(0);
    const signal = getRequestSignal(0);
    // Listeners run in reverse registration order: the signal is cancelled,
    // but the queue's listener has not updated its completion flag yet.
    signal.register(() => {
      callbacks.onChunk(() => {
        throw new Error("Processing failed during cancellation");
      });
    });

    downloadQueue.setValue([]);

    expect(signal.isCancelled()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    const replacement = { segment: makeMediaSegment("replacement"), priority: 0 };
    downloadQueue.setValue([replacement]);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
  });
});
