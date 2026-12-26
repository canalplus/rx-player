import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPrioritizedSegmentFetcherCallbacks } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import RepresentationStream from "../../../../../../src/core/stream/representation/representation_stream.ts";
import type {
  IQueuedSegment,
  IRepresentationStreamPlaybackObservation,
  ITerminationOrder,
} from "../../../../../../src/core/stream/representation/types.ts";
import type { IBufferStatus } from "../../../../../../src/core/stream/representation/utils/get_buffer_status.ts";
import { NetworkError, OtherError } from "../../../../../../src/errors/index.ts";
import type { ISegment } from "../../../../../../src/manifest/index.ts";
import type { IReadOnlyPlaybackObserver } from "../../../../../../src/playback_observer/types.ts";
import type {
  ISegmentParserParsedInitChunk,
  ISegmentParserParsedMediaChunk,
} from "../../../../../../src/transports/types.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import { RequestError } from "../../../../../../src/utils/request/index.ts";
import type { CancellationSignal } from "../../../../../../src/utils/task_canceller.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";
import {
  createSegment,
  DummyAdaptation,
  DummyManifest,
  DummyPeriod,
  DummyRepresentation,
  DummyRepresentationIndex,
} from "../../../../mocks/manifest.ts";
import {
  DummyObservationPosition,
  makeReadyOnlyPlaybackObserver,
} from "../../../../mocks/playback_observer.ts";
import { DummySegmentSink } from "../../../../mocks/segment_sinks.ts";

const mockGetBufferStatus = vi.hoisted(() => vi.fn<() => IBufferStatus>());

vi.mock(
  "../../../../../../src/core/stream/representation/utils/get_buffer_status.ts",
  () => ({ default: mockGetBufferStatus }),
);

/** Build the result of `getBufferStatus` with the given needed segments. */
function makeBufferStatus(neededSegments: IQueuedSegment[]): IBufferStatus {
  return {
    neededSegments,
    hasFinishedLoading: false,
    isBufferFull: false,
    shouldRefreshManifest: false,
    imminentDiscontinuity: null,
  };
}

function makeObservation(position: number): IRepresentationStreamPlaybackObservation {
  return {
    position: new DummyObservationPosition({ getWanted: () => position }),
    paused: { last: false, pending: undefined },
    speed: 1,
    canStream: true,
  };
}

/** Start a stream with an init segment and a caller-controlled request lifecycle. */
function startRepresentationStream(
  playbackObserver: IReadOnlyPlaybackObserver<IRepresentationStreamPlaybackObservation>,
  canceller: TaskCanceller,
  indexInitialized: boolean,
  periodStart = 0,
) {
  const updatePriority = vi.fn<(priority: number) => void>();
  const requests: Array<{
    segment: ISegment;
    priority: number;
    callbacks: IPrioritizedSegmentFetcherCallbacks<unknown>;
    signal: CancellationSignal;
  }> = [];
  const segmentQueue = new SegmentQueue<unknown>(
    {
      prepareRequest({ segment }, priority, callbacks, signal) {
        requests.push({ segment, priority, callbacks, signal });
        return { start: noop, updatePriority };
      },
    },
    new SharedReference(false),
  );
  const initSegment = createSegment({ id: "init", isInit: true });
  let initialized = indexInitialized;
  const content = {
    adaptation: new DummyAdaptation(),
    period: new DummyPeriod({ start: periodStart }),
    manifest: new DummyManifest({ addEventListener: noop }),
    representation: new DummyRepresentation({
      getMimeTypeString: () => "video/mp4",
      getAllEncryptionData: () => [],
      index: new DummyRepresentationIndex({
        getInitSegment: () => initSegment,
        isInitialized: () => initialized,
        isSegmentStillAvailable: () => true,
        canBeOutOfSyncError: (error) =>
          error instanceof NetworkError && error.isHttpError(404),
        initialize: () => {
          initialized = true;
        },
      }),
    }),
  };
  const signalSegmentComplete = vi.fn(() => Promise.resolve());
  const terminate = new SharedReference<ITerminationOrder | null>(null);
  const bufferGoal = new SharedReference(10);
  const terminating = vi.fn();
  const warning = vi.fn();
  const manifestMightBeOufOfSync = vi.fn<() => void>();
  RepresentationStream(
    {
      content,
      playbackObserver,
      segmentSink: new DummySegmentSink({ signalSegmentComplete }),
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
    canceller.signal,
  );
  return {
    requests,
    updatePriority,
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
function makeParsedInitChunk(): ISegmentParserParsedInitChunk<unknown> {
  return {
    segmentType: "init",
    initializationData: null,
    initializationDataSize: 0,
    protectionData: [],
    segmentList: [],
  };
}

/** Parsed media chunk without data, as returned by a transport's segment parser. */
function makeParsedMediaChunk(): ISegmentParserParsedMediaChunk<unknown> {
  return {
    segmentType: "media",
    chunkData: null,
    chunkInfos: null,
    chunkSize: undefined,
    chunkOffset: 0,
    appendWindow: [undefined, undefined],
    protectionData: [],
  };
}

describe("RepresentationStream", () => {
  const playbackObserver = makeReadyOnlyPlaybackObserver(makeObservation(0));
  let canceller: TaskCanceller;

  beforeEach(() => {
    canceller = new TaskCanceller("RepresentationStream tests");
  });

  afterEach(() => {
    canceller.cancel("test end");
    playbackObserver.reset();
    vi.resetAllMocks();
  });

  function startStream(indexInitialized: boolean, periodStart = 0) {
    return startRepresentationStream(
      playbackObserver.observer,
      canceller,
      indexInitialized,
      periodStart,
    );
  }

  it("promotes a pending init-only request when playback reaches its Period", () => {
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([]));
    const { requests, updatePriority } = startStream(false, 30);
    expect(requests[0].priority).toBeGreaterThan(0);

    playbackObserver.emit(makeObservation(30));

    expect(updatePriority).toHaveBeenCalledWith(0);
    expect(requests).toHaveLength(1);
  });

  it("cancels both requests when the media segment is no longer needed", () => {
    const mediaSegment = createSegment({ id: "media" });
    mockGetBufferStatus.mockImplementation(() =>
      makeBufferStatus([{ segment: mediaSegment, priority: 2 }]),
    );
    const { requests, initSegment, bufferGoal } = startStream(true);
    const [initRequest, mediaRequest] = requests;
    expect(initRequest.segment).toBe(initSegment);
    expect(mediaRequest.segment).toBe(mediaSegment);

    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([]));
    bufferGoal.setValue(5);

    expect(initRequest.signal.isCancelled()).toBe(true);
    expect(mediaRequest.signal.isCancelled()).toBe(true);
  });

  it("terminates when the init segment request needs a retry during a non-urgent switch", () => {
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([]));
    const { requests, terminate, terminating, warning } = startStream(false);
    const request = requests[0];
    expect(request.segment.isInit).toBe(true);
    const error = new OtherError("PIPELINE_LOAD_ERROR", "network error");

    request.callbacks.onRetry(error);
    expect(request.signal.isCancelled()).toBe(false);
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(terminating).not.toHaveBeenCalled();

    request.callbacks.onRetry(error);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(request.signal.isCancelled()).toBe(true);
    expect(terminating).toHaveBeenCalledTimes(1);
  });

  it("terminates when the media request needs a retry during a non-urgent switch", () => {
    const media = { segment: createSegment({ id: "media" }), priority: 2 };
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([media]));
    const { requests, terminate, terminating, warning } = startStream(true);
    const request = requests[1];
    expect(request.segment).toBe(media.segment);
    const error = new OtherError("PIPELINE_LOAD_ERROR", "network error");

    request.callbacks.onRetry(error);
    expect(request.signal.isCancelled()).toBe(false);
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(terminating).not.toHaveBeenCalled();

    request.callbacks.onRetry(error);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(request.signal.isCancelled()).toBe(true);
    expect(terminating).toHaveBeenCalledTimes(1);
  });

  it("reports an out-of-sync Manifest before switching Representation on retry", () => {
    const media = { segment: createSegment({ id: "media" }), priority: 2 };
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([media]));
    const { requests, terminate, terminating, manifestMightBeOufOfSync } =
      startStream(true);
    const request = requests[1];
    expect(request.segment).toBe(media.segment);
    const events: string[] = [];
    manifestMightBeOufOfSync.mockImplementation(() => {
      events.push("manifest out of sync");
    });
    terminating.mockImplementation(() => {
      events.push("terminating");
    });
    terminate.setValue({ urgent: false, reason: "switch" });

    request.callbacks.onRetry(
      new NetworkError(
        "PIPELINE_LOAD_ERROR",
        new RequestError("seg", 404, "ERROR_HTTP_CODE"),
      ),
    );

    expect(events).toEqual(["manifest out of sync", "terminating"]);
    expect(request.signal.isCancelled()).toBe(true);
  });

  it("waits for the only pending init request to end before non-urgent termination", () => {
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([]));
    const {
      requests,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      bufferGoal,
      terminating,
    } = startStream(false);

    // The index is not initialized: the init segment is requested on its own
    expect(segmentQueue.getRequestedInitSegment()).toBe(initSegment);
    expect(segmentQueue.getRequestedMediaSegment()).toBeNull();
    terminate.setValue({ urgent: false, reason: "switch" });
    const request = requests[0];
    request.callbacks.onChunk(() => makeParsedInitChunk());
    request.callbacks.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(1);

    // Even a fresh status check must wait for the request, not just its chunks.
    bufferGoal.setValue(20);
    expect(request.signal.isCancelled()).toBe(false);
    expect(terminating).not.toHaveBeenCalled();

    request.callbacks.onComplete();
    expect(terminating).toHaveBeenCalledTimes(1);
    bufferGoal.setValue(30);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
  });

  it("waits for the init request to end before non-urgent termination when media was wanted", () => {
    const mediaSegment = createSegment({ id: "media" });
    mockGetBufferStatus.mockImplementation(() =>
      makeBufferStatus([{ segment: mediaSegment, priority: 2 }]),
    );
    const {
      requests,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      bufferGoal,
      terminating,
      updatePriority,
    } = startStream(true);

    // The init segment is requested with the priority of the first media segment
    expect(segmentQueue.getRequestedInitSegment()).toBe(initSegment);
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);
    const request = requests[0];
    expect(request.segment).toBe(initSegment);
    expect(request.priority).toBe(2);

    // Only the init segment request should continue during the switch.
    mockGetBufferStatus.mockImplementation(() => makeBufferStatus([]));
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(segmentQueue.getRequestedMediaSegment()).toBeNull();
    expect(updatePriority).toHaveBeenCalledExactlyOnceWith(0);
    request.callbacks.onChunk(() => makeParsedInitChunk());
    request.callbacks.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(1);

    // Even a fresh status check must wait for the request, not just its chunks.
    bufferGoal.setValue(20);
    expect(request.signal.isCancelled()).toBe(false);
    expect(terminating).not.toHaveBeenCalled();

    request.callbacks.onComplete();
    expect(terminating).toHaveBeenCalledTimes(1);
    bufferGoal.setValue(30);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
  });

  it("keeps a downloaded media segment waiting for init on non-urgent termination", () => {
    const mediaSegment = createSegment({ id: "media" });
    mockGetBufferStatus.mockImplementation(() =>
      makeBufferStatus([{ segment: mediaSegment, priority: 2 }]),
    );
    const {
      requests,
      segmentQueue,
      initSegment,
      signalSegmentComplete,
      terminate,
      terminating,
    } = startStream(true);

    const [initRequest, mediaRequest] = requests;
    expect(mediaRequest.segment).toBe(mediaSegment);
    expect(initRequest.segment).toBe(initSegment);

    // The media segment is downloaded but waits for the init segment
    mediaRequest.callbacks.onChunk(() => makeParsedMediaChunk());
    mediaRequest.callbacks.onAllChunksReceived();
    mediaRequest.callbacks.onComplete();
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);

    // That media segment is still the most needed one: it is kept
    terminate.setValue({ urgent: false, reason: "switch" });
    expect(mediaRequest.signal.isCancelled()).toBe(false);
    expect(segmentQueue.getRequestedMediaSegment()).toBe(mediaSegment);

    initRequest.callbacks.onChunk(() => makeParsedInitChunk());
    initRequest.callbacks.onAllChunksReceived();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(1);
    expect(signalSegmentComplete).toHaveBeenCalledWith(
      expect.objectContaining({ segment: initSegment }),
    );
    expect(terminating).not.toHaveBeenCalled();

    initRequest.callbacks.onComplete();
    expect(signalSegmentComplete).toHaveBeenCalledTimes(2);
    expect(signalSegmentComplete).toHaveBeenLastCalledWith(
      expect.objectContaining({ segment: mediaSegment }),
    );
    expect(initRequest.signal.isCancelled()).toBe(false);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
  });
});
