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
  const start = () =>
    applyPrioritizer(scheduler, fetcher).createRequest(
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
  return { scheduler, start, fetcher, callbacks };
}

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

describe("applyPrioritizer", () => {
  it("ignores chunks and success from an interrupted fetch while waiting to restart", async () => {
    const { scheduler, start, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise);
    // eslint-disable-next-line no-void -- The request stays pending during the interruption checks.
    void start();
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
    const { scheduler, start, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    const second = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    // eslint-disable-next-line no-void -- The test resolves the replacement run separately.
    void start();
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
    const { scheduler, start, fetcher, callbacks } = setup(5);
    const first = createDeferredPromise<void>();
    fetcher.mockReturnValueOnce(first.promise);
    // eslint-disable-next-line no-void -- The test resolves the original run separately.
    void start();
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
