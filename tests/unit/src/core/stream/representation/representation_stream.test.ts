import { describe, it, expect, vi, afterEach } from "vitest";
import type { IPrioritizedSegmentFetcher } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import RepresentationStream from "../../../../../../src/core/stream/representation/representation_stream.ts";
import type {
  IRepresentationStreamArguments,
  ITerminationOrder,
} from "../../../../../../src/core/stream/representation/types.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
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
 */
function startRepresentationStream(indexInitialized: boolean) {
  const prepareRequest = vi.fn<IPrioritizedSegmentFetcher<unknown>["prepareRequest"]>(
    () => ({ start: noop, updatePriority: noop }),
  );
  const segmentQueue = new SegmentQueue({ prepareRequest }, new SharedReference(false));
  const initSegment = createSegment({ id: "init", isInit: true });
  let initialized = indexInitialized;
  const content = {
    adaptation: { type: "video" },
    period: { start: 0 },
    manifest: { addEventListener: noop },
    representation: {
      getMimeTypeString: () => "video/mp4",
      getAllEncryptionData: () => [],
      index: {
        getInitSegment: () => initSegment,
        isInitialized: () => initialized,
        initialize: () => {
          initialized = true;
        },
      },
    },
  };
  const observation = new SharedReference({ position: { getWanted: () => 0 } });
  const signalSegmentComplete = vi.fn().mockResolvedValue(undefined);
  const terminate = new SharedReference<ITerminationOrder | null>(null);
  const bufferGoal = new SharedReference(10);
  const terminating = vi.fn();
  type Args = IRepresentationStreamArguments<unknown>;
  RepresentationStream(
    {
      content: content as unknown as Args["content"],
      playbackObserver: {
        listen: noop,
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
      manifestMightBeOufOfSync: noop,
      needsManifestRefresh: noop,
      inbandEvent: noop,
      warning: noop,
      error: vi.fn(),
    },
    new TaskCanceller("test").signal,
  );
  return {
    prepareRequest,
    segmentQueue,
    initSegment,
    signalSegmentComplete,
    terminate,
    bufferGoal,
    terminating,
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

describe("RepresentationStream", () => {
  afterEach(() => {
    vi.resetAllMocks();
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

    request.beforeEnded();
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

    request.beforeEnded();
    expect(terminating).toHaveBeenCalledTimes(1);
    bufferGoal.setValue(30);
    expect(terminating).toHaveBeenCalledTimes(1);
    expect(prepareRequest).toHaveBeenCalledTimes(2);
  });
});
