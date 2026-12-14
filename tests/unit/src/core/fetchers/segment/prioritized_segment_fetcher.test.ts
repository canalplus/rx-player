import { expect, it, vi } from "vitest";
import applyPrioritizer from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import TaskPrioritizer from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import noop from "../../../../../../src/utils/noop.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";
import {
  createSegment,
  DummyAdaptation,
  DummyManifest,
  DummyPeriod,
  DummyRepresentation,
} from "../../../../mocks/manifest.ts";

function setup() {
  const scheduler = new TaskPrioritizer<void>({ prioritySteps: { high: 1, low: 5 } });
  const create = vi.spyOn(scheduler, "create");
  const updatePriority = vi.spyOn(scheduler, "updatePriority");
  const fetcher = vi.fn(() => Promise.resolve());
  const canceller = new TaskCanceller("test");
  const onError = vi.fn();
  const request = applyPrioritizer(scheduler, fetcher).prepareRequest(
    {
      adaptation: new DummyAdaptation({ type: "video" }),
      representation: new DummyRepresentation({ trackType: "video" }),
      manifest: new DummyManifest(),
      period: new DummyPeriod(),
      segment: createSegment({ id: "A" }),
      nextSegment: undefined,
    },
    3,
    {
      onError,
      onChunk: noop,
      onAllChunksReceived: noop,
      onRetry: noop,
      beforeEnded: noop,
      beforeInterrupted: noop,
    },
    canceller.signal,
  );
  return { request, create, updatePriority, fetcher, canceller, onError };
}

it("does not schedule until start and can reprioritize during synchronous startup", () => {
  const { request, create, updatePriority, fetcher } = setup();
  request.updatePriority(2);
  expect(create).not.toHaveBeenCalled();
  expect(updatePriority).not.toHaveBeenCalled();
  fetcher.mockImplementation(() => {
    request.start(); // Reentrant start is also a no-op.
    request.updatePriority(1);
    return Promise.resolve();
  });
  request.start();
  const [task, initialPriority] = create.mock.calls[0];
  expect(initialPriority).toBe(2);
  expect(updatePriority).toHaveBeenCalledExactlyOnceWith(task, 1);
  request.start();
  expect(create).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
});

it("reports cancellation without fetching if cancelled before start", async () => {
  const { request, fetcher, canceller, onError } = setup();
  canceller.cancel("not wanted");
  request.start();
  await Promise.resolve();
  expect(onError).toHaveBeenCalledExactlyOnceWith(canceller.signal.cancellationError);
  expect(fetcher).not.toHaveBeenCalled();
});
