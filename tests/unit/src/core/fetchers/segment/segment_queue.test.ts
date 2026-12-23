import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IPrioritizedSegmentFetcher } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import type { ISegmentQueueContext } from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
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

function makeSegment(id: string, time = 0) {
  return createSegment({ id, time, end: time + 2 });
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
    const wanted = queue.resetForContent(content, true, undefined);
    const segment = makeSegment("I");
    const update = (priority: number) => {
      const item = { segment, priority };
      wanted.setValue({
        initSegment: item,
        segmentQueue: [],
      });
    };
    let duringStart;
    mockCreateRequest.mockImplementationOnce((_ctx, _priority, callbacks) => {
      duringStart = queue.getRequestedInitSegment();
      update(2);
      wanted.setValue({ initSegment: null, segmentQueue: [] });
      update(3);
      callbacks.onComplete(); // The cancelled request must not clear its replacement.
      return Promise.resolve();
    });
    update(1);
    expect(duringStart).toBe(segment);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
    expect(mockUpdatePriority).toHaveBeenCalledWith(
      { ...content, segment, nextSegment: undefined },
      2,
    );
    expect(getRequestSignal(0).isCancelled()).toBe(true);
    expect(getRequestSignal(1).isCancelled()).toBe(false);
    expect(queue.getRequestedInitSegment()).toBe(segment);
  });

  it("owns the media request before synchronous startup callbacks", () => {
    const content = makeContent();
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const wanted = queue.resetForContent(content, false, undefined);
    const segment = makeSegment("M");
    const update = (priority: number) => {
      const item = { segment, priority };
      wanted.setValue({
        initSegment: null,
        segmentQueue: [item],
      });
    };
    let duringStart;
    mockCreateRequest.mockImplementationOnce((_ctx, _priority, callbacks) => {
      duringStart = queue.getRequestedMediaSegment();
      update(2);
      wanted.setValue({ initSegment: null, segmentQueue: [] });
      update(3);
      callbacks.onComplete(); // The cancelled request must not clear its replacement.
      return Promise.resolve();
    });
    update(1);
    expect(duringStart).toBe(segment);
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
    expect(mockUpdatePriority).toHaveBeenCalledWith(
      { ...content, segment, nextSegment: undefined },
      2,
    );
    expect(getRequestSignal(0).isCancelled()).toBe(true);
    expect(getRequestSignal(1).isCancelled()).toBe(false);
    expect(queue.getRequestedMediaSegment()).toBe(segment);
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
      const downloadQueue = queue.resetForContent(content, false, undefined);

      // Finishing the SharedReference signals the canceller propagated.
      // We check by verifying that further updates on the returned ref do
      // NOT trigger new requests after stop().
      queue.stop("reason");

      // NOTE: Doing this in dev build might trigger console.error calls, we
      // mute it in case
      vi.spyOn(console, "error").mockImplementation(noop);

      // Push a media segment – should not start a request.
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      // createRequest should never have been called (no init, queue was stopped).
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });
    it("keeps content installed by a cancellation callback during stop", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);
      const firstSegment = makeSegment("A");
      const nextSegment = makeSegment("B");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: firstSegment, priority: 1 }],
      });
      const firstSignal = getRequestSignal(0);
      firstSignal.register(() => {
        const nextQueue = queue.resetForContent(makeContent(), false, undefined);
        nextQueue.setValue({
          initSegment: null,
          segmentQueue: [{ segment: nextSegment, priority: 1 }],
        });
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
  });

  describe("resetForContent()", () => {
    it("cancels the previous content when called a second time", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content1 = makeContent("video");
      const downloadQueue1 = queue.resetForContent(content1, false, undefined);

      const content2 = makeContent("audio");
      queue.resetForContent(content2, false, undefined);

      // NOTE: Doing this in dev build might trigger console.error calls, we
      // mute it in case
      vi.spyOn(console, "error").mockImplementation(noop);

      // After the second call, the first downloadQueue should be finished;
      // pushing on it has no further effect.
      expect(() =>
        downloadQueue1.setValue({ initSegment: null, segmentQueue: [] }),
      ).not.toThrow();
    });

    it("returns a SharedReference with default empty value", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const ref = queue.resetForContent(makeContent(), false, undefined);
      const val = ref.getValue();
      expect(val.initSegment).toBeNull();
      expect(val.segmentQueue).toEqual([]);
    });
  });

  describe("getRequestedInitSegment / getRequestedMediaSegment", () => {
    it("returns null when no requests are in flight", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      queue.resetForContent(makeContent(), false, undefined);
      expect(queue.getRequestedInitSegment()).toBeNull();
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("returns the init segment once its request starts", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content = makeContent();
      const downloadQueue = queue.resetForContent(content, true, undefined);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 1 },
        segmentQueue: [],
      });

      expect(queue.getRequestedInitSegment()).toEqual(initSeg);
      expect(queue.getRequestedMediaSegment()).toBeNull();
    });

    it("returns the media segment once its request starts", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const content = makeContent();
      // hasInitSegment=false so media can start without waiting for init
      const downloadQueue = queue.resetForContent(content, false, undefined);

      const mediaSeg = makeSegment("media-1");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: mediaSeg, priority: 2 }],
      });

      expect(queue.getRequestedMediaSegment()).toEqual(mediaSeg);
    });
  });

  describe("media segment downloading", () => {
    it("does not start a request when queue is empty", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      queue.resetForContent(makeContent(), false, undefined);
      // Default value already has an empty segmentQueue – no request expected.
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it("starts a request when a segment is added to the queue", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });

    it("updates priority when segment priority changes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const seg = makeSegment("s1");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: seg, priority: 5 }],
      });
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Change priority of the same segment
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: seg, priority: 1 }],
      });

      expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
      expect(mockUpdatePriority).toHaveBeenCalledWith(expect.anything(), 1);
    });

    it("restarts the queue when the next needed segment changes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Swap to a different segment at the head of the queue
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s2"), priority: 1 }],
      });

      // A second createRequest should have been issued for the new segment
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("emits emptyQueue event when segment queue becomes empty mid-flight", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const emptyQueueHandler = vi.fn();
      queue.addEventListener("emptyQueue", emptyQueueHandler);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      // Now empty the queue while request is in-flight
      downloadQueue.setValue({ initSegment: null, segmentQueue: [] });

      expect(emptyQueueHandler).toHaveBeenCalled();
    });

    it("emits requestRetry when onRetry callback is invoked", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const retryHandler = vi.fn();
      queue.addEventListener("requestRetry", retryHandler);

      const seg = makeSegment("s1");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: seg, priority: 1 }],
      });

      const cbs = captureRequestCallbacks(0);
      const fakeError = new OtherError("PIPELINE_LOAD_ERROR", "network error");
      cbs.onRetry(fakeError);

      expect(retryHandler).toHaveBeenCalledWith({ segment: seg, error: fakeError });
    });

    it("emits fullyLoadedSegment after onAllChunksReceived (no init wait)", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const fullyLoadedHandler = vi.fn();
      queue.addEventListener("fullyLoadedSegment", fullyLoadedHandler);

      const seg = makeSegment("s1");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: seg, priority: 1 }],
      });

      const cbs = captureRequestCallbacks(0);
      cbs.onAllChunksReceived();

      expect(fullyLoadedHandler).toHaveBeenCalledWith(seg);
    });

    it("emits parsedMediaSegment when a chunk is received (no init segment)", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const parsedHandler = vi.fn();
      queue.addEventListener("parsedMediaSegment", parsedHandler);

      const seg = makeSegment("s1");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: seg, priority: 1 }],
      });

      const cbs = captureRequestCallbacks(0);
      cbs.onChunk(() => makeMediaChunk());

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
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const seg1 = makeSegment("s1");
      const seg2 = makeSegment("s2");
      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [
          { segment: seg1, priority: 1 },
          { segment: seg2, priority: 1 },
        ],
      });

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      // Simulate end of first request
      const cbs = captureRequestCallbacks(0);
      cbs.onComplete();

      // A second request should have started for s2
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);
    });

    it("emits error and stops when the request promise rejects", async () => {
      const request = createDeferredPromise<void>();
      mockCreateRequest.mockReturnValueOnce(request.promise);

      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      const errorHandler = vi.fn();
      queue.addEventListener("error", errorHandler);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      const fakeErr = new Error("fatal");
      request.reject(fakeErr);
      await expect(request.promise).rejects.toBe(fakeErr);

      expect(errorHandler).toHaveBeenCalledWith(fakeErr);
    });
  });

  describe("init segment downloading", () => {
    it("starts an init segment request when one is provided", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 0 },
        segmentQueue: [],
      });

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      expect(queue.getRequestedInitSegment()).toEqual(initSeg);
    });

    it("emits parsedInitSegment event when init chunk arrives", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const parsedInitHandler = vi.fn();
      queue.addEventListener("parsedInitSegment", parsedInitHandler);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 0 },
        segmentQueue: [],
      });

      const cbs = captureRequestCallbacks(0);
      cbs.onChunk(() => makeInitChunk(90000));

      expect(parsedInitHandler).toHaveBeenCalled();
      expect(parsedInitHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          segmentType: "init",
          segment: initSeg,
        }),
      );
    });

    it("updates init segment priority when it changes", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 5 },
        segmentQueue: [],
      });
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);

      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 1 },
        segmentQueue: [],
      });

      expect(mockUpdatePriority).toHaveBeenCalledTimes(1);
      expect(mockUpdatePriority).toHaveBeenCalledWith(expect.anything(), 1);
    });

    it("cancels init request when initSegment is set to null", () => {
      const queue = new SegmentQueue(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 0 },
        segmentQueue: [],
      });

      // Should not throw when init segment is removed
      expect(() =>
        downloadQueue.setValue({ initSegment: null, segmentQueue: [] }),
      ).not.toThrow();
    });

    it("emits fullyLoadedSegment for init segment after onAllChunksReceived", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const fullyLoadedHandler = vi.fn();
      queue.addEventListener("fullyLoadedSegment", fullyLoadedHandler);

      const initSeg = makeSegment("init-1");
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 0 },
        segmentQueue: [],
      });

      const cbs = captureRequestCallbacks(0);
      cbs.onChunk(() => makeInitChunk(90000));
      cbs.onAllChunksReceived();

      expect(fullyLoadedHandler).toHaveBeenCalledWith(initSeg);
    });
  });

  describe("isMediaSegmentQueueInterrupted", () => {
    it("does not start media requests when interrupted from the start", () => {
      const interrupted = makeInterruptedRef(true);
      const queue = new SegmentQueue(fetcher, interrupted);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it("resumes media requests when interrupted flag goes back to false", () => {
      const interrupted = makeInterruptedRef(true);
      const queue = new SegmentQueue(fetcher, interrupted);
      const downloadQueue = queue.resetForContent(makeContent(), false, undefined);

      downloadQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: makeSegment("s1"), priority: 1 }],
      });

      expect(mockCreateRequest).not.toHaveBeenCalled();

      // Lift the interruption
      interrupted.setValue(false);

      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe("media segment waiting on init metadata", () => {
    it("delays parsedMediaSegment until init timescale is known", () => {
      const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
      const downloadQueue = queue.resetForContent(makeContent(), true, undefined);

      const parsedMediaHandler = vi.fn();
      queue.addEventListener("parsedMediaSegment", parsedMediaHandler);

      const initSeg = makeSegment("init-1");
      const mediaSeg = makeSegment("media-1");

      // Set up both init and media segment in queue
      downloadQueue.setValue({
        initSegment: { segment: initSeg, priority: 0 },
        segmentQueue: [{ segment: mediaSeg, priority: 0 }],
      });

      // Two createRequest calls: one for init, one for media
      expect(mockCreateRequest).toHaveBeenCalledTimes(2);

      // The first call's callbacks represent the media segment
      const mediaCbs = captureRequestCallbacks(0);

      // Media chunk arrives BEFORE init has been parsed → handler not called yet
      mediaCbs.onChunk(() => makeMediaChunk("x"));
      expect(parsedMediaHandler).not.toHaveBeenCalled();

      // Now parse the init segment (resolves the SharedReference)
      const initCbs = captureRequestCallbacks(1);
      initCbs.onChunk(() => makeInitChunk(90000));

      // After init timescale is set, the deferred media parse should fire
      expect(parsedMediaHandler).toHaveBeenCalled();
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
    const downloadQueue = queue.resetForContent(makeContent(), false, undefined);
    const onError = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue({
      initSegment: null,
      segmentQueue: [{ segment: makeSegment("media"), priority: 1 }],
    });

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
    const downloadQueue = queue.resetForContent(makeContent(), true, undefined);
    const onError = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue({
      initSegment: { segment: makeSegment("init"), priority: 0 },
      segmentQueue: [{ segment: makeSegment("media"), priority: 1 }],
    });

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
    captureRequestCallbacks(1).onChunk(() => makeInitChunk(90000));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(parseError);
    expect(onFullyLoaded).not.toHaveBeenCalled();
  });

  it("reports an init segment parse error", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), true, undefined);
    const onError = vi.fn();
    const onParsedInit = vi.fn();
    const onFullyLoaded = vi.fn();
    queue.addEventListener("error", onError);
    queue.addEventListener("parsedInitSegment", onParsedInit);
    queue.addEventListener("fullyLoadedSegment", onFullyLoaded);
    downloadQueue.setValue({
      initSegment: { segment: makeSegment("init"), priority: 0 },
      segmentQueue: [],
    });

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
    const wanted = queue.resetForContent(makeContent(), true, undefined);
    wanted.setValue({
      initSegment: { segment: makeSegment("init"), priority: 0 },
      segmentQueue: [],
    });

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), false, undefined);
      queue.addEventListener("parsedInitSegment", onParsed);
      return makeInitChunk(90000);
    });
    const callbacks = captureRequestCallbacks(0);
    callbacks.onChunk(parse);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("does not emit an old media chunk when parsing resets the queue", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const wanted = queue.resetForContent(makeContent(), false, undefined);
    wanted.setValue({
      initSegment: null,
      segmentQueue: [{ segment: makeSegment("media"), priority: 1 }],
    });

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), false, undefined);
      queue.addEventListener("parsedMediaSegment", onParsed);
      return makeMediaChunk();
    });
    const callbacks = captureRequestCallbacks(0);
    callbacks.onChunk(parse);

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("does not emit an old deferred media chunk when parsing resets the queue", () => {
    const queue = new SegmentQueue(fetcher, interruptedRef);
    const wanted = queue.resetForContent(makeContent(), true, undefined);
    wanted.setValue({
      initSegment: { segment: makeSegment("init"), priority: 0 },
      segmentQueue: [{ segment: makeSegment("media"), priority: 1 }],
    });

    const onParsed = vi.fn();
    const parse = vi.fn(() => {
      queue.resetForContent(makeContent(), false, undefined);
      queue.addEventListener("parsedMediaSegment", onParsed);
      return makeMediaChunk();
    });
    const callbacks = captureRequestCallbacks(0);
    callbacks.onChunk(parse);
    expect(parse).not.toHaveBeenCalled();
    callbacks.onAllChunksReceived();
    callbacks.onComplete();
    captureRequestCallbacks(1).onChunk(() => makeInitChunk(90000));

    expect(parse).toHaveBeenCalledTimes(1);
    expect(onParsed).not.toHaveBeenCalled();
  });

  it("ignores a deferred parse error of a media segment no longer needed", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), true, undefined);
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    const init = { segment: makeSegment("init"), priority: 0 };
    downloadQueue.setValue({
      initSegment: init,
      segmentQueue: [{ segment: makeSegment("media-1"), priority: 1 }],
    });

    // The first media segment is fully loaded but its parsing waits for the
    // init segment.
    const mediaCallbacks = captureRequestCallbacks(0);
    mediaCallbacks.onChunk(() => {
      throw new Error("Cannot parse the chunk");
    });
    mediaCallbacks.onAllChunksReceived();
    mediaCallbacks.onComplete();

    // Another media segment is now the most needed one.
    const nextMedia = makeSegment("media-2");
    downloadQueue.setValue({
      initSegment: init,
      segmentQueue: [{ segment: nextMedia, priority: 1 }],
    });
    expect(queue.getRequestedMediaSegment()).toBe(nextMedia);

    captureRequestCallbacks(1).onChunk(() => makeInitChunk(90000));

    expect(onError).not.toHaveBeenCalled();
    expect(queue.getRequestedMediaSegment()).toBe(nextMedia);
    const nextMediaSignal = getRequestSignal(2);
    expect(nextMediaSignal.isCancelled()).toBe(false);
  });

  it("ignores an init processing failure after cancellation during startup", async () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), true, undefined);
    const onError = vi.fn();
    const replacement = makeSegment("replacement");
    queue.addEventListener("error", onError);
    queue.addEventListener("parsedInitSegment", () => {
      const nextQueue = queue.resetForContent(makeContent(), false, undefined);
      nextQueue.setValue({
        initSegment: null,
        segmentQueue: [{ segment: replacement, priority: 1 }],
      });
      throw new Error("Processing failed after cancellation");
    });
    // Like the fetcher, return a promise but allow callbacks before returning.
    mockCreateRequest.mockImplementationOnce(async (_content, _priority, callbacks) => {
      callbacks.onChunk(() => makeInitChunk(90000));
    });

    downloadQueue.setValue({
      initSegment: { segment: makeSegment("init"), priority: 0 },
      segmentQueue: [],
    });
    await Promise.resolve();

    expect(onError).not.toHaveBeenCalled();
    expect(queue.getRequestedMediaSegment()).toBe(replacement);
  });

  it("ignores an init processing failure before its cancellation listener runs", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), true, undefined);
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    const initial = { segment: makeSegment("initial"), priority: 0 };
    downloadQueue.setValue({
      initSegment: initial,
      segmentQueue: [],
    });
    const callbacks = captureRequestCallbacks(0);
    const signal = getRequestSignal(0);
    // Listeners run in reverse registration order: the signal is cancelled,
    // but the queue's listener has not updated its completion flag yet.
    signal.register(() => {
      callbacks.onChunk(() => {
        throw new Error("Processing failed during cancellation");
      });
    });

    downloadQueue.setValue({ initSegment: null, segmentQueue: [] });

    expect(signal.isCancelled()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    const replacement = { segment: makeSegment("replacement"), priority: 0 };
    downloadQueue.setValue({
      initSegment: replacement,
      segmentQueue: [],
    });
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
  });

  it("ignores a media processing failure before its cancellation listener runs", () => {
    const queue = new SegmentQueue<unknown>(fetcher, interruptedRef);
    const downloadQueue = queue.resetForContent(makeContent(), false, undefined);
    const onError = vi.fn();
    queue.addEventListener("error", onError);
    const initial = { segment: makeSegment("initial"), priority: 0 };
    downloadQueue.setValue({
      initSegment: null,
      segmentQueue: [initial],
    });
    const callbacks = captureRequestCallbacks(0);
    const signal = getRequestSignal(0);
    // Listeners run in reverse registration order: the signal is cancelled,
    // but the queue's listener has not updated its completion flag yet.
    signal.register(() => {
      callbacks.onChunk(() => {
        throw new Error("Processing failed during cancellation");
      });
    });

    downloadQueue.setValue({ initSegment: null, segmentQueue: [] });

    expect(signal.isCancelled()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    const replacement = { segment: makeSegment("replacement"), priority: 0 };
    downloadQueue.setValue({
      initSegment: null,
      segmentQueue: [replacement],
    });
    expect(mockCreateRequest).toHaveBeenCalledTimes(2);
  });
});
