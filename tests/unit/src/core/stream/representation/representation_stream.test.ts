import { expect, it, vi } from "vitest";
import type { IPrioritizedSegmentFetcher } from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import SegmentQueue from "../../../../../../src/core/fetchers/segment/segment_queue.ts";
import RepresentationStream from "../../../../../../src/core/stream/representation/representation_stream.ts";
import type {
  IRepresentationStreamArguments,
  ITerminationOrder,
} from "../../../../../../src/core/stream/representation/types.ts";
import getBufferStatus from "../../../../../../src/core/stream/representation/utils/get_buffer_status.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";

vi.mock(
  "../../../../../../src/core/stream/representation/utils/get_buffer_status.ts",
  () => ({
    default: vi.fn(),
  }),
);

it("waits for the only pending init request to end before non-urgent termination", () => {
  vi.mocked(getBufferStatus).mockReturnValue({
    neededSegments: [],
    hasFinishedLoading: false,
    isBufferFull: false,
    shouldRefreshManifest: false,
    imminentDiscontinuity: null,
  });
  const createRequest = vi.fn<IPrioritizedSegmentFetcher<unknown>["createRequest"]>(
    () => new Promise(noop),
  );
  const segmentQueue = new SegmentQueue(
    { createRequest, updatePriority: vi.fn() },
    new SharedReference(false),
  );
  const init = { id: "init", isInit: true };
  let initialized = false;
  const content = {
    adaptation: { type: "video" },
    period: { start: 0 },
    manifest: { addEventListener: noop },
    representation: {
      getMimeTypeString: () => "video/mp4",
      getAllEncryptionData: () => [],
      index: {
        getInitSegment: () => init,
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

  expect(segmentQueue.getRequestedInitSegment()).toBe(init);
  expect(segmentQueue.getRequestedMediaSegment()).toBeNull();
  terminate.setValue({ urgent: false, reason: "switch" });
  const [, , request, signal] = createRequest.mock.calls[0];
  request.onChunk(() => ({
    segmentType: "init",
    initializationData: null,
    initializationDataSize: 0,
    protectionData: [],
    segmentList: [],
  }));
  request.onAllChunksReceived();
  expect(signalSegmentComplete).toHaveBeenCalledOnce();
  // Even a fresh status check must wait for the request, not just its chunks.
  bufferGoal.setValue(20);
  expect(signal.isCancelled()).toBe(false);
  expect(terminating).not.toHaveBeenCalled();

  request.beforeEnded();
  expect(terminating).toHaveBeenCalledOnce();
  bufferGoal.setValue(30);
  expect(terminating).toHaveBeenCalledOnce();
  expect(createRequest).toHaveBeenCalledOnce();
});
