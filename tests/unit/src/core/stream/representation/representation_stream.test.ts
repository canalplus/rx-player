import { describe, it, expect, vi, afterEach } from "vitest";
import type { IPrioritizedSegmentFetcher } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import RepresentationStream from "../../../../../../src/core/stream/representation/representation_stream.ts";
import type {
  IRepresentationStreamArguments,
  ITerminationOrder,
} from "../../../../../../src/core/stream/representation/types.ts";
import { NetworkError, OtherError } from "../../../../../../src/errors/index.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import { RequestError } from "../../../../../../src/utils/request/index.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";
import { createSegment } from "../../../../mocks/manifest.ts";

const { mockGetBufferStatus } = vi.hoisted(() => {
  return { mockGetBufferStatus: vi.fn() };
});

vi.mock(
  "../../../../../../src/core/stream/representation/utils/get_buffer_status.ts",
  () => ({ default: mockGetBufferStatus }),
);

/** Build the result of `getBufferStatus` with the given needed segments. */
function makeBufferStatus(neededSegments: Array<{ segment: unknown; priority: number }>) {
  return {
    neededSegments,
    hasFinishedLoading: false,
    isBufferFull: false,
    shouldRefreshManifest: false,
    imminentDiscontinuity: null,
  };
}

/**
 * Start a `RepresentationStream` on a video Representation with an
 * initialization segment, and return what the tests need to control it.
 * @param {boolean} indexInitialized - Whether the Representation's index is
 * already initialized.
 * @param {number} periodStart - Start of the Period in seconds.
 */
function startRepresentationStream(indexInitialized: boolean, periodStart = 0) {
  const updatePriority = vi.fn<(priority: number) => void>();
  const prepareRequest = vi.fn<IPrioritizedSegmentFetcher<unknown>["prepareRequest"]>(
    () => ({ start: noop, updatePriority }),
  );
  const segmentQueue = new SegmentQueue({ prepareRequest }, new SharedReference(false));
  const initSegment = createSegment({ id: "init", isInit: true });
  let initialized = indexInitialized;
  const content = {
    adaptation: { type: "video" },
    period: { start: periodStart },
    manifest: { addEventListener: noop },
    representation: {
      getMimeTypeString: () => "video/mp4",
      getAllEncryptionData: () => [],
      index: {
        getInitSegment: () => initSegment,
        isInitialized: () => initialized,
        isSegmentStillAvailable: () => true,
        canBeOutOfSyncError: (error: Error) =>
          error instanceof NetworkError && error.isHttpError(404),
        initialize: () => {
          initialized = true;
        },
      },
    },
  };
  const observation = new SharedReference({ position: { getWanted: (): number => 0 } });
  const signalSegmentComplete = vi.fn().mockResolvedValue(undefined);
  const terminate = new SharedReference<ITerminationOrder | null>(null);
  const bufferGoal = new SharedReference(10);
  const terminating = vi.fn();
  const warning = vi.fn();
  const manifestMightBeOufOfSync = vi.fn<() => void>();
  type Args = IRepresentationStreamArguments<unknown>;
  RepresentationStream(
    {
      content: content as unknown as Args["content"],
      playbackObserver: {
        listen: observation.onUpdate.bind(observation),
        getReference: () => observation,
      } as unknown as Args["playbackObserver"],
      segmentSink: { signalSegmentComplete } as unknown as Args["segmentSink"],
      options: {
        bufferGoal,
        maxBufferSize: new SharedReference(Infinity),
        drmSystemId: undefined,
        fastSwitchThreshold: new SharedReference<number | undefined>(undefined),
      },
      terminate,
      segmentQueue,
    },
    {
      terminating,
      streamStatusUpdate: noop,
      addedSegment: noop,
      encryptionDataEncountered: noop,
      manifestMightBeOufOfSync,
      needsManifestRefresh: noop,
      inbandEvent: noop,
      warning,
      error: vi.fn(),
    },
    new TaskCanceller("test").signal,
  );
  return {
    prepareRequest,
    updatePriority,
    observation,
    segmentQueue,
    initSegment,
    signalSegmentComplete,
    terminate,
    bufferGoal,
    terminating,
    warning,
    manifestMightBeOufOfSync,
  };
}

/** Parsed init chunk, as returned by a transport's segment parser. */
function makeParsedInitChunk() {
  return {
    segmentType: "init" as const,
    initializationData: null,
    initializationDataSize: 0,
    protectionData: [],
    segmentList: [],
  };
}

/** Parsed media chunk without data, as returned by a transport's segment parser. */
function makeParsedMediaChunk() {
  return {
    segmentType: "media" as const,
    chunkData: null,
    chunkInfos: null,
    chunkSize: undefined,
    chunkOffset: 0,
    appendWindow: [undefined, undefined] as [undefined, undefined],
    protectionData: [],
  };
}

describe("RepresentationStream", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("promotes a pending init-only request when playback reaches its Period", () => {
    mockGetBufferStatus.mockReturnValue(makeBufferStatus([]));
    const { prepareRequest, updatePriority, observation } = startRepresentationStream(
      false,
      30,
    );
    expect(prepareRequest.mock.calls[0][1]).toBeGreaterThan(0);

    observation.setValue({ position: { getWanted: () => 30 } });

    expect(updatePriority).toHaveBeenCalledWith(0);
    expect(prepareRequest).toHaveBeenCalledTimes(1);
  });

  it.each(["init", "media"] as const)(
    "terminates when the %s request needs a retry during a non-urgent switch",
    (segmentType) => {
      const needsMedia = segmentType === "media";
      const media = { segment: createSegment({ id: "media" }), priority: 2 };
      mockGetBufferStatus.mockReturnValue(makeBufferStatus(needsMedia ? [media] : []));
      const { prepareRequest, terminate, terminating, warning } =
        startRepresentationStream(needsMedia);
      const [context, , request, signal] = prepareRequest.mock.calls[0];
      expect(context.segment.isInit).toBe(!needsMedia);
      const error = new OtherError("PIPELINE_LOAD_ERROR", "network error");

      request.onRetry(error);
      expect(signal.isCancelled()).toBe(false);
      terminate.setValue({ urgent: false, reason: "switch" });
      expect(terminating).not.toHaveBeenCalled();

      request.onRetry(error);
      expect(warning).toHaveBeenCalledTimes(2);
      expect(signal.isCancelled()).toBe(true);
      expect(terminating).toHaveBeenCalledTimes(1);
    },
  );

  it("reports an out-of-sync Manifest before switching Representation on retry", () => {
    const media = { segment: createSegment({ id: "media" }), priority: 2 };
    mockGetBufferStatus.mockReturnValue(makeBufferStatus([media]));
    const { prepareRequest, terminate, terminating, manifestMightBeOufOfSync } =
      startRepresentationStream(true);
    const [, , request, signal] = prepareRequest.mock.calls[0];
    terminate.setValue({ urgent: false, reason: "switch" });

    request.onRetry(
      new NetworkError(
        "PIPELINE_LOAD_ERROR",
        new RequestError("seg", 404, "ERROR_HTTP_CODE"),
      ),
    );

    expect(manifestMightBeOufOfSync).toHaveBeenCalledExactlyOnceWith();
    expect(manifestMightBeOufOfSync).toHaveBeenCalledBefore(terminating);
    expect(signal.isCancelled()).toBe(true);
    expect(terminating).toHaveBeenCalledTimes(1);
  });

  it("waits for the only pending init request to end before non-urgent termination", () => {
    mockGetBufferStatus.mockReturnValue(makeBufferStatus([]));
    const {
      prepareRequest,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      bufferGoal,
      terminating,
    } = startRepresentationStream(false);

    // The index is not initialized: the init segment is requested on its own
    expect(segmentQueue.getRequestedInitSegment()).toBe(initSegment);
    expect(segmentQueue.getRequestedMediaSegment()).toBeNull();
    terminate.setValue({ urgent: false, reason: "switch" });
    const [, , request, signal] = prepareRequest.mock.calls[0];
    request.onChunk(() => makeParsedInitChunk());
    request.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(1);

    // Even a fresh status check must wait for the request, not just its chunks.
    bufferGoal.setValue(20);
    expect(signal.isCancelled()).toBe(false);
    expect(terminating).not.toHaveBeenCalled();

    request.onComplete();
    expect(terminating).toHaveBeenCalledTimes(1);
    bufferGoal.setValue(30);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(prepareRequest).toHaveBeenCalledTimes(1);
  });

  it("waits for the init request to end before non-urgent termination when media was wanted", () => {
    const mediaSegment = createSegment({ id: "media" });
    mockGetBufferStatus.mockReturnValue(
      makeBufferStatus([{ segment: mediaSegment, priority: 2 }]),
    );
    const {
      prepareRequest,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      bufferGoal,
      terminating,
    } = startRepresentationStream(true);

    // The init segment is requested with the priority of the first media segment
    expect(segmentQueue.getRequestedInitSegment()).toBe(initSegment);
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);
    const [, priority, request, signal] = prepareRequest.mock.calls[1];
    expect(priority).toBe(2);

    // No media is needed anymore, the media request is cancelled but not init's
    mockGetBufferStatus.mockReturnValue(makeBufferStatus([]));
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(segmentQueue.getRequestedMediaSegment()).toBeNull();
    request.onChunk(() => makeParsedInitChunk());
    request.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(1);

    // Even a fresh status check must wait for the request, not just its chunks.
    bufferGoal.setValue(20);
    expect(signal.isCancelled()).toBe(false);
    expect(terminating).not.toHaveBeenCalled();

    request.onComplete();
    expect(terminating).toHaveBeenCalledTimes(1);
    bufferGoal.setValue(30);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(prepareRequest).toHaveBeenCalledTimes(2);
  });

  it("keeps a downloaded media segment waiting for init on non-urgent termination", () => {
    const mediaSegment = createSegment({ id: "media" });
    mockGetBufferStatus.mockReturnValue(
      makeBufferStatus([{ segment: mediaSegment, priority: 2 }]),
    );
    const {
      prepareRequest,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      terminating,
    } = startRepresentationStream(true);

    const [mediaContext, , mediaRequest, mediaSignal] = prepareRequest.mock.calls[0];
    expect(mediaContext.segment).toBe(mediaSegment);
    const [initContext, , initRequest, initSignal] = prepareRequest.mock.calls[1];
    expect(initContext.segment).toBe(initSegment);

    // The media segment is downloaded but waits for the init segment
    mediaRequest.onChunk(() => makeParsedMediaChunk());
    mediaRequest.onAllChunksReceived();
    mediaRequest.onComplete();
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);

    // That media segment is still the most needed one: it is kept
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(mediaSignal.isCancelled()).toBe(false);
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);

    initRequest.onChunk(() => makeParsedInitChunk());
    initRequest.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(2);
    expect(signalSegmentComplete).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ segment: mediaSegment }),
    );
    expect(signalSegmentComplete).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ segment: initSegment }),
    );
    expect(terminating).not.toHaveBeenCalled();

    initRequest.onComplete();
    expect(initSignal.isCancelled()).toBe(false);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(prepareRequest).toHaveBeenCalledTimes(2);
  });
});
