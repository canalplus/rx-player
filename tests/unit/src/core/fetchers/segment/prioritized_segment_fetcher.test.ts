import { describe, expect, it, vi } from "vitest";
import applyPrioritizer from "../../../../../../src/core/fetchers/segment/prioritized_segment_fetcher.ts";
import type { ISegmentFetcher } from "../../../../../../src/core/fetchers/segment/segment_fetcher.ts";
import TaskPrioritizer from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import { OtherError } from "../../../../../../src/errors/index.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";
import {
  createSegment,
  DummyAdaptation,
  DummyManifest,
  DummyPeriod,
  DummyRepresentation,
} from "../../../../mocks/manifest.ts";
import { createDeferredPromise } from "../../../../mocks/utils.ts";

function setup(priority = 3) {
  const scheduler = new TaskPrioritizer<void>({ prioritySteps: { high: 1, low: 5 } });
  const create = vi.spyOn(scheduler, "create");
  const updatePriority = vi.spyOn(scheduler, "updatePriority");
  const fetcher = vi.fn<ISegmentFetcher<unknown>>(() => Promise.resolve());
  const canceller = new TaskCanceller("test");
  const callbacks = {
    onError: vi.fn(),
    onChunk: vi.fn(),
    onAllChunksReceived: vi.fn(),
    onRetry: vi.fn(),
    onComplete: vi.fn(),
    onInterrupted: vi.fn(),
  };
  const request = applyPrioritizer(scheduler, fetcher).prepareRequest(
    {
      adaptation: new DummyAdaptation({ type: "video" }),
      representation: new DummyRepresentation({ trackType: "video" }),
      manifest: new DummyManifest(),
      period: new DummyPeriod(),
      segment: createSegment({ id: "A" }),
      nextSegment: undefined,
    },
    priority,
    callbacks,
    canceller.signal,
  );
  return { scheduler, request, create, updatePriority, fetcher, canceller, callbacks };
}

describe("applyPrioritizer", () => {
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
    expect(updatePriority).toHaveBeenCalledTimes(1);
    expect(updatePriority).toHaveBeenCalledWith(task, 1);
    request.start();
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports cancellation without fetching if cancelled before start", async () => {
    const { request, fetcher, canceller, callbacks } = setup();
    canceller.cancel("not wanted");
    request.start();
    await Promise.resolve();
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledWith(canceller.signal.cancellationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  function startUrgentTask(scheduler: TaskPrioritizer<void>) {
    const urgent = createDeferredPromise<void>();
    const done = scheduler.create(
      () => urgent.promise,
      1,
      new SharedReference(false),
      { onInterrupted: noop, onComplete: noop },
      new TaskCanceller("urgent").signal,
    );
    return () => {
      urgent.resolve();
      return done;
    };
  }

  it("ignores chunks and success from an interrupted fetch while waiting to restart", async () => {
    const { scheduler, request, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise);
    request.start();
    const finishUrgentTask = startUrgentTask(scheduler);
    await Promise.resolve();
    expect(callbacks.onInterrupted).toHaveBeenCalledTimes(1);

    const [, firstCallbacks] = fetcher.mock.calls[0];
    const parse = vi.fn();
    firstCallbacks.onChunk(parse);
    firstCallbacks.onAllChunksReceived();
    first.resolve();
    await first.promise;
    expect(callbacks.onChunk).not.toHaveBeenCalled();
    expect(callbacks.onAllChunksReceived).not.toHaveBeenCalled();
    expect(callbacks.onComplete).not.toHaveBeenCalled();

    await finishUrgentTask();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("forwards only the replacement fetch's callbacks once it starts", async () => {
    const { scheduler, request, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    const second = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    request.start();
    const finishUrgentTask = startUrgentTask(scheduler);
    await Promise.resolve();
    await finishUrgentTask();
    expect(fetcher).toHaveBeenCalledTimes(2);

    const [, firstCallbacks] = fetcher.mock.calls[0];
    const [, secondCallbacks] = fetcher.mock.calls[1];
    const error = new OtherError("NONE", "retry");
    const parse = vi.fn();
    firstCallbacks.onRetry(error);
    firstCallbacks.onChunk(parse);
    firstCallbacks.onAllChunksReceived();
    first.resolve();
    await first.promise;
    expect(callbacks.onRetry).not.toHaveBeenCalled();
    expect(callbacks.onChunk).not.toHaveBeenCalled();
    expect(callbacks.onAllChunksReceived).not.toHaveBeenCalled();
    expect(callbacks.onComplete).not.toHaveBeenCalled();

    secondCallbacks.onRetry(error);
    secondCallbacks.onChunk(parse);
    secondCallbacks.onAllChunksReceived();
    second.resolve();
    await second.promise;
    expect(callbacks.onRetry).toHaveBeenCalledTimes(1);
    expect(callbacks.onRetry).toHaveBeenCalledWith(error);
    expect(callbacks.onChunk).toHaveBeenCalledTimes(1);
    expect(callbacks.onChunk).toHaveBeenCalledWith(parse);
    expect(callbacks.onAllChunksReceived).toHaveBeenCalledTimes(1);
    expect(callbacks.onComplete).toHaveBeenCalledTimes(1);
  });

  it("keeps the original fetch running after all chunks were received", async () => {
    const { scheduler, request, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise);
    request.start();
    const [, firstCallbacks] = fetcher.mock.calls[0];
    firstCallbacks.onAllChunksReceived();
    const finishUrgentTask = startUrgentTask(scheduler);
    await Promise.resolve();
    expect(callbacks.onInterrupted).not.toHaveBeenCalled();
    await finishUrgentTask();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(callbacks.onComplete).not.toHaveBeenCalled();

    first.resolve();
    await first.promise;
    expect(callbacks.onAllChunksReceived).toHaveBeenCalledTimes(1);
    expect(callbacks.onComplete).toHaveBeenCalledTimes(1);
  });
});
