import { describe, expect, it, vi } from "vitest";
import createCancellablePromise from "../../../../src/utils/create_cancellable_promise.ts";
import TaskCanceller from "../../../../src/utils/task_canceller.ts";

describe("createCancellablePromise", () => {
  it("does not run the executor when already cancelled", async () => {
    const canceller = new TaskCanceller(undefined);
    canceller.cancel("stop");
    const executor = vi.fn();

    const promise = createCancellablePromise(canceller.signal, executor);

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
    expect(executor).not.toHaveBeenCalled();
  });

  it("does not run cleanup if the executor already resolved", async () => {
    const canceller = new TaskCanceller(undefined);
    const cleanup = vi.fn();
    const promise = createCancellablePromise<string>(canceller.signal, (resolve) => {
      resolve("done");
      return cleanup;
    });

    canceller.cancel("too late");

    await expect(promise).resolves.toBe("done");
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("does not run cleanup if the task rejected after setup", async () => {
    const canceller = new TaskCanceller(undefined);
    const taskError = new Error("task failed");
    const cleanup = vi.fn();
    const promise = createCancellablePromise(canceller.signal, (_resolve, reject) => {
      queueMicrotask(() => reject(taskError));
      return cleanup;
    });

    await expect(promise).rejects.toBe(taskError);
    canceller.cancel("too late");
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("rejects with an executor exception if there was no cancellation", async () => {
    const canceller = new TaskCanceller(undefined);
    const taskError = new Error("executor failed");
    const promise = createCancellablePromise(canceller.signal, () => {
      throw taskError;
    });

    await expect(promise).rejects.toBe(taskError);
  });

  it("runs cleanup if the executor cancels and then resolves", async () => {
    const canceller = new TaskCanceller(undefined);
    const cleanup = vi.fn();
    const promise = createCancellablePromise<string>(canceller.signal, (resolve) => {
      canceller.cancel("stop");
      resolve("done");
      return cleanup;
    });

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("ignores a rejection after the executor cancels", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, (_resolve, reject) => {
      canceller.cancel("stop");
      reject(new Error("task failed"));
    });

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("ignores an exception after the executor cancels", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, () => {
      canceller.cancel("stop");
      throw new Error("executor failed");
    });

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("rejects on cancellation without a cleanup function", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, () => undefined);

    canceller.cancel("stop");

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("ignores a resolve call from cleanup", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise<string>(canceller.signal, (resolve) => {
      return () => resolve("done");
    });

    canceller.cancel("stop");

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("ignores a reject call from cleanup", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, (_resolve, reject) => {
      return () => reject(new Error("request aborted"));
    });

    canceller.cancel("stop");

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("rejects with the cancellation error even if cleanup throws", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, () => {
      return () => {
        throw new Error("cleanup failed");
      };
    });

    canceller.cancel("stop");

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("rejects with the cancellation error if cancellation during setup leads to throwing cleanup", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise(canceller.signal, () => {
      canceller.cancel("stop");
      return () => {
        throw new Error("cleanup failed");
      };
    });

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
  });

  it("runs newer cancellation listeners before cleanup and older ones after", async () => {
    const canceller = new TaskCanceller(undefined);
    const calls: string[] = [];
    const promise = createCancellablePromise(canceller.signal, () => {
      canceller.signal.register(() => calls.push("older listener"));
      return () => {
        calls.push("cleanup");
      };
    });
    canceller.signal.register(() => calls.push("newer listener"));

    canceller.cancel("stop");

    await expect(promise).rejects.toBe(canceller.signal.cancellationError);
    expect(calls).toEqual(["newer listener", "cleanup", "older listener"]);
  });

  it("ignores resolution from a newer cancellation listener", async () => {
    const canceller = new TaskCanceller(undefined);
    const promise = createCancellablePromise<string>(canceller.signal, (resolve) => {
      queueMicrotask(() => {
        canceller.signal.register(() => resolve("done"));
        canceller.cancel("stop");
      });
    });

    const error = await promise.catch((err: unknown) => err);
    expect(error).toBe(canceller.signal.cancellationError);
  });
});
