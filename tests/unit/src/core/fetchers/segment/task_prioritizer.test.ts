import { describe, it, expect, vi } from "vitest";
import type {
  ITaskFn,
  ITaskPrioritizerCallbacks,
} from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import TaskPrioritizer from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import noop from "../../../../../../src/utils/noop.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import type { CancellationSignal } from "../../../../../../src/utils/task_canceller.ts";
import TaskCanceller, {
  CancellationError,
} from "../../../../../../src/utils/task_canceller.ts";

const noInterruptionBlock = new SharedReference(false);

function generateTaskFunction<T>(res: T): ITaskFn<T> {
  return (cancelSignal: CancellationSignal) => {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => resolve(res), 10);
      cancelSignal.register((err: CancellationError) => {
        clearTimeout(timeoutId);
        reject(err);
      });
    });
  };
}

describe("SegmentFetchers TaskPrioritizer", () => {
  it("should not throw if updating the priority of a non-existent task", () => {
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    expect(() => {
      prioritizer.updatePriority(() => Promise.resolve(), 1);
    }).not.toThrow();
  });

  it("should run task right away", () => {
    const task = vi.fn(generateTaskFunction(0));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let wasInterrupted = 0;
    let wasEnded = false;
    const taskCanceller = new TaskCanceller(undefined);
    const prom = prioritizer
      .create(
        task,
        99,
        noInterruptionBlock,
        {
          onInterrupted() {
            wasInterrupted++;
          },
          onComplete() {
            wasEnded = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(0);
        expect(wasInterrupted).toEqual(0);
        expect(wasEnded).toEqual(true);
        expect(task).toHaveBeenCalledTimes(1);
      });
    expect(task).toHaveBeenCalledTimes(1);
    return prom;
  });

  it("should throw if the given high priority is a higher (or equal) number than the given low priority", () => {
    expect(() => new TaskPrioritizer({ prioritySteps: { high: 7, low: 6 } })).toThrow();
    expect(() => new TaskPrioritizer({ prioritySteps: { high: 7, low: 7 } })).toThrow();
    expect(
      () => new TaskPrioritizer({ prioritySteps: { high: 7, low: 8 } }),
    ).not.toThrow();
  });

  it("should run multiple tasks of same priority right away", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    prioritizer
      .create(
        task1,
        99,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      }, noop);

    prioritizer
      .create(
        task2,
        99,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      }, noop);

    const prom = prioritizer
      .create(
        task3,
        99,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(1);
    return prom;
  });

  it("should not wait when tasks are run from lowest priority to highest", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    prioritizer
      .create(
        task1,
        20,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      }, noop);

    prioritizer
      .create(
        task2,
        15,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      }, noop);

    const prom = prioritizer
      .create(
        task3,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
        expect(task1).toHaveBeenCalledTimes(1);
        expect(task2).toHaveBeenCalledTimes(1);
        expect(task3).toHaveBeenCalledTimes(1);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(1);
    return prom;
  });

  it("should wait for higher-priority tasks", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(0);
            expect(task3).toHaveBeenCalledTimes(0);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        15,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });

    const prom3 = prioritizer
      .create(
        task3,
        20,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(0);
    expect(task3).toHaveBeenCalledTimes(0);
    return Promise.all([prom1, prom2, prom3]);
  });

  it("should interrupt low-priority tasks when high-priority ones are created", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            expect(was3Interrupted).toEqual(0);
            expect(was3Ended).toEqual(true);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(1);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        1,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(false);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });

    const prom3 = prioritizer
      .create(
        task3,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(false);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    return Promise.all([prom1, prom2, prom3]);
  });

  it("should be able to update a priority", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            expect(was3Interrupted).toEqual(0);
            expect(was3Ended).toEqual(true);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(1);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        26,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(false);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });

    const prom3 = prioritizer
      .create(
        task3,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(false);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
      });

    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(0);
    expect(task3).toHaveBeenCalledTimes(1);

    prioritizer.updatePriority(task2, 1);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(1);
    return Promise.all([prom1, prom2, prom3]);
  });

  it("should restart interrupted task if given the right priority", async () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            prioritizer.updatePriority(task1, 1);
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            expect(was3Interrupted).toEqual(0);
            expect(was3Ended).toEqual(false);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(1);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        2,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(false);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });

    const prom3 = prioritizer
      .create(
        task3,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(true);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
      });
    await Promise.resolve();
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    return Promise.all([prom1, prom2, prom3]);
  });

  it("should be able to update the priority of pending tasks", async () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const task3 = vi.fn(generateTaskFunction(3));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    let was3Interrupted = 0;
    let was3Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            prioritizer.updatePriority(task1, 1);
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
            expect(was1Interrupted).toEqual(1);
            expect(was2Interrupted).toEqual(1);
            expect(was3Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            expect(was3Ended).toEqual(false);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(1);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        2,
        noInterruptionBlock,
        {
          onInterrupted() {
            expect(was1Interrupted).toEqual(1);
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(2);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was2Interrupted).toEqual(1);
            expect(was1Ended).toEqual(true);
            expect(was3Ended).toEqual(true);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(1);
        expect(was2Ended).toEqual(true);
      });

    const prom3 = prioritizer
      .create(
        task3,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was1Ended).toEqual(true);
            expect(was2Interrupted).toEqual(1);
            expect(was2Ended).toEqual(false);
            was3Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(3);
        expect(was3Interrupted).toEqual(0);
        expect(was3Ended).toEqual(true);
      });
    await Promise.resolve();
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(0);
    expect(was3Interrupted).toEqual(0);

    prioritizer.updatePriority(task2, 25);
    await Promise.resolve();
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(1);
    expect(was3Interrupted).toEqual(0);
    return Promise.all([prom1, prom2, prom3]);
  });

  it("should be able to interrupt a task after a priority update on a pending task", async () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(2);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(true);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(1);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        25,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(1);
            expect(was2Interrupted).toEqual(0);
            expect(was1Ended).toEqual(false);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(was1Interrupted).toEqual(0);
    expect(was2Interrupted).toEqual(0);

    prioritizer.updatePriority(task2, 5);
    await Promise.resolve();
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(0);
    return Promise.all([prom1, prom2]);
  });

  it("should not start right away an updated task which has still not the priority", () => {
    const task1 = vi.fn(generateTaskFunction(1));
    const task2 = vi.fn(generateTaskFunction(2));
    const prioritizer = new TaskPrioritizer({
      prioritySteps: { high: 5, low: 20 },
    });
    let was1Interrupted = 0;
    let was1Ended = false;
    let was2Interrupted = 0;
    let was2Ended = false;
    const taskCanceller = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        task1,
        15,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(0);
            expect(was1Interrupted).toEqual(0);
            expect(was2Interrupted).toEqual(0);
            expect(was2Ended).toEqual(false);
            was1Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
      });

    const prom2 = prioritizer
      .create(
        task2,
        19,
        noInterruptionBlock,
        {
          onInterrupted() {
            was2Interrupted++;
          },
          onComplete() {
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(was1Interrupted).toEqual(0);
            expect(was2Interrupted).toEqual(0);
            expect(was1Ended).toEqual(true);
            was2Ended = true;
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(2);
        expect(was2Interrupted).toEqual(0);
        expect(was2Ended).toEqual(true);
      });
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(0);
    expect(was2Interrupted).toEqual(0);

    prioritizer.updatePriority(task2, 16);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(0);
    expect(was2Interrupted).toEqual(0);
    return Promise.all([prom1, prom2]);
  });
});

/**
 * Create a task which resolves with `id` after 10ms.
 *
 * It adds to `events`:
 *   - "<id> started" each time it is started,
 *   - "<id> aborted" each time one of its runs is aborted.
 *
 * `hooks.onStart` and `hooks.onAbort` are called synchronously with the number
 * of the corresponding run (starting at `1`), respectively when a run starts
 * (before registering to its `CancellationSignal`) and when it is aborted.
 * @param {number} id
 * @param {Array.<string>} events
 * @param {Object} [hooks]
 * @returns {Function}
 */
function createEventTask(
  id: number,
  events: string[],
  hooks: {
    onStart?: (run: number) => void;
    onAbort?: (run: number) => void;
  } = {},
): ITaskFn<number> {
  let runs = 0;
  return (cancelSignal: CancellationSignal) => {
    const run = ++runs;
    events.push(`${id} started`);
    hooks.onStart?.(run);
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => resolve(id), 10);
      cancelSignal.register((err: CancellationError) => {
        clearTimeout(timeoutId);
        events.push(`${id} aborted`);
        hooks.onAbort?.(run);
        reject(err);
      });
    });
  };
}

/**
 * Create callbacks adding "<id> onInterrupted" and "<id> onComplete" to
 * `events` when they are called, then calling the corresponding hook if set.
 * @param {number} id
 * @param {Array.<string>} events
 * @param {Object} [hooks]
 * @returns {Object}
 */
function createEventCallbacks(
  id: number,
  events: string[],
  hooks: Partial<ITaskPrioritizerCallbacks> = {},
): ITaskPrioritizerCallbacks {
  return {
    onInterrupted() {
      events.push(`${id} onInterrupted`);
      hooks.onInterrupted?.();
    },
    onComplete() {
      events.push(`${id} onComplete`);
      hooks.onComplete?.();
    },
  };
}

function createDeferredRun() {
  let resolve!: (value: number) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SegmentFetchers TaskPrioritizer - re-entrancy", () => {
  it("keeps a running task when both priorities are raised in the same stack", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const events: string[] = [];
    const running = createEventTask(1, events);
    const waiting = createEventTask(2, events);
    const first = prioritizer.create(
      running,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      signal,
    );
    const second = prioritizer.create(
      waiting,
      30,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      signal,
    );
    expect(events).toEqual(["1 started"]);

    prioritizer.updatePriority(waiting, 1);
    expect(events).toEqual(["1 started", "2 started"]);
    prioritizer.updatePriority(running, 1);
    await Promise.all([first, second]);
    expect(events).toEqual(["1 started", "2 started", "1 onComplete", "2 onComplete"]);
  });

  it("keeps a running task when the urgent task is cancelled before the check", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const events: string[] = [];
    const low = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      new TaskCanceller(undefined).signal,
    );
    const canceller = new TaskCanceller(undefined);
    const high = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    canceller.cancel(undefined);
    await expect(high).rejects.toBeInstanceOf(CancellationError);
    expect(await low).toBe(1);
    expect(events).toEqual(["1 started", "2 started", "2 aborted", "1 onComplete"]);
  });

  it("ignores an old success whose handler runs after the replacement starts", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const oldRun = createDeferredRun();
    const highRun = createDeferredRun();
    const low = vi
      .fn<ITaskFn<number>>()
      .mockReturnValueOnce(oldRun.promise)
      .mockResolvedValueOnce(2);
    const onComplete = vi.fn();
    const onInterrupted = vi.fn();
    const result = prioritizer.create(
      low,
      25,
      noInterruptionBlock,
      { onComplete, onInterrupted },
      signal,
    );
    const high = prioritizer.create(
      () => highRun.promise,
      2,
      noInterruptionBlock,
      { onComplete: noop, onInterrupted: noop },
      signal,
    );
    await Promise.resolve();
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    // Releasing high starts the replacement before the old success handler runs.
    highRun.resolve(0);
    oldRun.resolve(1);
    expect(await high).toBe(0);
    expect(await result).toBe(2);
    expect(low).toHaveBeenCalledTimes(2);
    expect(low.mock.calls[1][0].isCancelled()).toBe(false);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("ignores an interrupted run's success while it is still waiting to restart", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const oldRun = createDeferredRun();
    const highRun = createDeferredRun();
    const low = vi
      .fn<ITaskFn<number>>()
      .mockReturnValueOnce(oldRun.promise)
      .mockResolvedValueOnce(2);
    const onComplete = vi.fn();
    const result = prioritizer.create(
      low,
      25,
      noInterruptionBlock,
      {
        onComplete,
        onInterrupted: () => oldRun.resolve(1),
      },
      signal,
    );
    const high = prioritizer.create(
      () => highRun.promise,
      2,
      noInterruptionBlock,
      { onComplete: noop, onInterrupted: noop },
      signal,
    );

    await oldRun.promise;
    expect(onComplete).not.toHaveBeenCalled();
    highRun.resolve(0);
    await high;
    expect(await result).toBe(2);
    expect(low).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("lets the replacement finish when the old run fails", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const oldRun = createDeferredRun();
    const low = vi
      .fn<ITaskFn<number>>()
      .mockReturnValueOnce(oldRun.promise)
      .mockResolvedValueOnce(2);
    const onComplete = vi.fn();
    const onInterrupted = () => {
      prioritizer.updatePriority(low, 1);
      oldRun.reject(new Error("old run failed"));
    };

    const result = prioritizer.create(
      low,
      25,
      noInterruptionBlock,
      { onComplete, onInterrupted },
      signal,
    );
    await prioritizer.create(
      generateTaskFunction(0),
      2,
      noInterruptionBlock,
      { onComplete: noop, onInterrupted: noop },
      signal,
    );

    expect(await result).toBe(2);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("restarts an interrupted task whose run fails after the interruption", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const oldRun = createDeferredRun();
    const low = vi
      .fn<ITaskFn<number>>()
      .mockReturnValueOnce(oldRun.promise)
      .mockResolvedValueOnce(2);
    const onInterrupted = vi.fn();

    const result = prioritizer.create(
      low,
      25,
      noInterruptionBlock,
      { onComplete: noop, onInterrupted },
      signal,
    );
    const high = prioritizer.create(
      () => new Promise<number>((res) => setTimeout(() => res(0), 0)),
      2,
      noInterruptionBlock,
      { onComplete: noop, onInterrupted: noop },
      signal,
    );
    await Promise.resolve();
    oldRun.reject(new Error("network"));
    expect(onInterrupted).toHaveBeenCalledTimes(1);

    expect(await high).toBe(0);
    expect(await result).toBe(2);
    expect(low).toHaveBeenCalledTimes(2);
  });

  it("should handle a high-priority task created from `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom4: Promise<number> | undefined;
    let hasCreated = false;

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          if (!hasCreated) {
            hasCreated = true;
            prom4 = prioritizer.create(
              createEventTask(4, events),
              1,
              noInterruptionBlock,
              createEventCallbacks(4, events),
              canceller.signal,
            );
          }
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    const prom3 = prioritizer.create(
      createEventTask(3, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(3, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "3 started",
      "1 aborted",
      "1 onInterrupted",
      "4 started",
      "2 aborted",
      "2 onInterrupted",
    ]);

    expect(await Promise.all([prom1, prom2, prom3, prom4])).toEqual([1, 2, 3, 4]);
    expect(events.slice(8)).toEqual([
      "3 onComplete",
      "4 onComplete",
      "1 started",
      "2 started",
      "1 onComplete",
      "2 onComplete",
    ]);
  });

  it("should handle a high-priority task created from an abort listener", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom4: Promise<number> | undefined;

    const prom1 = prioritizer.create(
      createEventTask(1, events, {
        onAbort(run) {
          if (run === 1) {
            prom4 = prioritizer.create(
              createEventTask(4, events),
              1,
              noInterruptionBlock,
              createEventCallbacks(4, events),
              canceller.signal,
            );
          }
        },
      }),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    const prom3 = prioritizer.create(
      createEventTask(3, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(3, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "3 started",
      "1 aborted",
      "4 started",
      "1 onInterrupted",
      "2 aborted",
      "2 onInterrupted",
    ]);

    expect(await Promise.all([prom1, prom2, prom3, prom4])).toEqual([1, 2, 3, 4]);
    expect(events.slice(8)).toEqual([
      "3 onComplete",
      "4 onComplete",
      "1 started",
      "2 started",
      "1 onComplete",
      "2 onComplete",
    ]);
  });

  it("ignores a priority change to the completing task while it submits its successor", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const events: string[] = [];
    const first = () => Promise.resolve(1);
    const callbacks = { onComplete: noop, onInterrupted: noop };
    const result = prioritizer.create(
      first,
      1,
      noInterruptionBlock,
      {
        onInterrupted: noop,
        onComplete() {
          prioritizer.updatePriority(first, 4);
          // eslint-disable-next-line no-void -- Keep this task running while the test checks scheduling.
          void prioritizer.create(
            createEventTask(2, events),
            2,
            noInterruptionBlock,
            callbacks,
            signal,
          );
          events.push("leaving onComplete");
        },
      },
      signal,
    );
    const waiting = prioritizer.create(
      createEventTask(3, events),
      3,
      noInterruptionBlock,
      callbacks,
      signal,
    );

    await Promise.all([result, waiting]);
    expect(events).toEqual(["leaving onComplete", "2 started", "3 started"]);
  });

  it("should not interrupt a task which ended when a high-priority task is created from its `onComplete`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom3: Promise<number> | undefined;

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onComplete() {
          prom3 = prioritizer.create(
            createEventTask(3, events),
            1,
            noInterruptionBlock,
            createEventCallbacks(3, events),
            canceller.signal,
          );
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );

    expect(await prom1).toEqual(1);
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 onComplete",
      "3 started",
      "2 aborted",
      "2 onInterrupted",
    ]);

    expect(await Promise.all([prom2, prom3])).toEqual([2, 3]);
    expect(events.slice(6)).toEqual(["3 onComplete", "2 started", "2 onComplete"]);
  });

  it("should interrupt a task creating a high-priority task from its synchronous start", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom2: Promise<number> | undefined;

    const prom1 = prioritizer.create(
      createEventTask(1, events, {
        onStart(run) {
          if (run === 1) {
            prom2 = prioritizer.create(
              createEventTask(2, events),
              1,
              noInterruptionBlock,
              createEventCallbacks(2, events),
              canceller.signal,
            );
          }
        },
      }),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted", "1 onInterrupted"]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(4)).toEqual(["2 onComplete", "1 started", "1 onComplete"]);
  });

  it("should keep waiting a low-priority task created from `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom3: Promise<number> | undefined;
    let hasCreated = false;

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          if (!hasCreated) {
            hasCreated = true;
            prom3 = prioritizer.create(
              createEventTask(3, events),
              30,
              noInterruptionBlock,
              createEventCallbacks(3, events),
              canceller.signal,
            );
          }
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted", "1 onInterrupted"]);

    expect(await Promise.all([prom1, prom2, prom3])).toEqual([1, 2, 3]);
    expect(events.slice(4)).toEqual([
      "2 onComplete",
      "1 started",
      "1 onComplete",
      "3 started",
      "3 onComplete",
    ]);
  });

  it("should restart right away a task raising its own priority from `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let hasUpdated = false;
    const task1 = createEventTask(1, events);

    const prom1 = prioritizer.create(
      task1,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          if (!hasUpdated) {
            hasUpdated = true;
            prioritizer.updatePriority(task1, 1);
          }
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      2,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 aborted",
      "1 onInterrupted",
      "1 started",
    ]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(5)).toEqual(["2 onComplete", "1 onComplete"]);
  });

  it("should keep waiting a task updating its own priority to another low priority from `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const task1 = createEventTask(1, events);

    const prom1 = prioritizer.create(
      task1,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          prioritizer.updatePriority(task1, 30);
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted", "1 onInterrupted"]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(4)).toEqual(["2 onComplete", "1 started", "1 onComplete"]);
  });

  it("should not interrupt a task whose priority is raised from another task's `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const task2 = createEventTask(2, events);

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          prioritizer.updatePriority(task2, 1);
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      task2,
      25,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    const prom3 = prioritizer.create(
      createEventTask(3, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(3, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "3 started",
      "1 aborted",
      "1 onInterrupted",
    ]);

    expect(await Promise.all([prom1, prom2, prom3])).toEqual([1, 2, 3]);
    expect(events.slice(5)).toEqual([
      "2 onComplete",
      "3 onComplete",
      "1 started",
      "1 onComplete",
    ]);
  });

  it("should interrupt again a task restarted from its abort listener", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const task1: ITaskFn<number> = createEventTask(1, events, {
      onAbort(run) {
        if (run === 1) {
          prioritizer.updatePriority(task1, 1);
        }
      },
    });

    const prom1 = prioritizer.create(
      task1,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      2,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 aborted",
      "1 started",
      "1 onInterrupted",
    ]);

    // The second run must be interrupted too
    prioritizer.updatePriority(task1, 25);
    await Promise.resolve();
    expect(events.slice(5)).toEqual(["1 aborted", "1 onInterrupted"]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(7)).toEqual(["2 onComplete", "1 started", "1 onComplete"]);
  });

  it("keeps the original run when its priority is raised during synchronous start", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let prom2: Promise<number> | undefined;
    const task1: ITaskFn<number> = createEventTask(1, events, {
      onStart(run) {
        if (run === 1) {
          prom2 = prioritizer.create(
            createEventTask(2, events),
            1,
            noInterruptionBlock,
            createEventCallbacks(2, events),
            canceller.signal,
          );
          prioritizer.updatePriority(task1, 1);
        }
      },
    });

    const prom1 = prioritizer.create(
      task1,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events),
      canceller.signal,
    );
    expect(events).toEqual(["1 started", "2 started"]);
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started"]);
    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(2)).toEqual(["2 onComplete", "1 onComplete"]);
  });

  it("should call `onInterrupted` once per interruption when interrupted again from it", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    let hasUpdated = false;
    const task1 = createEventTask(1, events);

    const prom1 = prioritizer.create(
      task1,
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          if (!hasUpdated) {
            hasUpdated = true;
            prioritizer.updatePriority(task1, 1); // restarts it
            prioritizer.updatePriority(task1, 25); // interrupts it again
          }
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      2,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 aborted",
      "1 onInterrupted",
      "1 started",
      "1 aborted",
      "1 onInterrupted",
    ]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(7)).toEqual(["2 onComplete", "1 started", "1 onComplete"]);
  });

  it("should not restart a task cancelled from its `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const canceller1 = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        createEventTask(1, events),
        25,
        noInterruptionBlock,
        createEventCallbacks(1, events, {
          onInterrupted() {
            canceller1.cancel(undefined);
          },
        }),
        canceller1.signal,
      )
      .catch((err: unknown) => err);
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted", "1 onInterrupted"]);

    expect(await prom1).toBeInstanceOf(CancellationError);
    expect(await prom2).toEqual(2);
    expect(events.slice(4)).toEqual(["2 onComplete"]);
  });

  it("should neither call `onInterrupted` nor restart a task cancelled from its abort listener", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const canceller1 = new TaskCanceller(undefined);

    const prom1 = prioritizer
      .create(
        createEventTask(1, events, {
          onAbort() {
            canceller1.cancel(undefined);
          },
        }),
        25,
        noInterruptionBlock,
        createEventCallbacks(1, events),
        canceller1.signal,
      )
      .catch((err: unknown) => err);
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted"]);

    expect(await prom1).toBeInstanceOf(CancellationError);
    expect(await prom2).toEqual(2);
    expect(events.slice(3)).toEqual(["2 onComplete"]);
  });

  it("should restart an interrupted task when the high-priority task is cancelled from its `onInterrupted`", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);
    const canceller2 = new TaskCanceller(undefined);

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          canceller2.cancel(undefined);
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer
      .create(
        createEventTask(2, events),
        1,
        noInterruptionBlock,
        createEventCallbacks(2, events),
        canceller2.signal,
      )
      .catch((err: unknown) => err);
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 aborted",
      "1 onInterrupted",
      "1 started",
      "2 aborted",
    ]);

    expect(await prom2).toBeInstanceOf(CancellationError);
    expect(await prom1).toEqual(1);
    expect(events.slice(6)).toEqual(["1 onComplete"]);
  });

  it("should leave a restarted task running when `onInterrupted` cancels the promoted task", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const lowCanceller = new TaskCanceller(undefined);
    const promotedCanceller = new TaskCanceller(undefined);
    const promotedTask = createEventTask(2, events);

    const low = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          promotedCanceller.cancel(undefined);
        },
      }),
      lowCanceller.signal,
    );
    const promoted = prioritizer
      .create(
        promotedTask,
        30,
        noInterruptionBlock,
        createEventCallbacks(2, events),
        promotedCanceller.signal,
      )
      .catch((err: unknown) => err);
    expect(events).toEqual(["1 started"]);

    prioritizer.updatePriority(promotedTask, 1);
    await Promise.resolve();
    expect(events).toEqual([
      "1 started",
      "2 started",
      "1 aborted",
      "1 onInterrupted",
      "2 aborted",
      "1 started",
    ]);

    expect(await promoted).toBeInstanceOf(CancellationError);
    expect(await low).toEqual(1);
    expect(events.slice(6)).toEqual(["1 onComplete"]);
  });

  it("should still restart an interrupted task whose `onInterrupted` throws", async () => {
    const events: string[] = [];
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const canceller = new TaskCanceller(undefined);

    const prom1 = prioritizer.create(
      createEventTask(1, events),
      25,
      noInterruptionBlock,
      createEventCallbacks(1, events, {
        onInterrupted() {
          throw new Error("onInterrupted error");
        },
      }),
      canceller.signal,
    );
    const prom2 = prioritizer.create(
      createEventTask(2, events),
      1,
      noInterruptionBlock,
      createEventCallbacks(2, events),
      canceller.signal,
    );
    await Promise.resolve();
    expect(events).toEqual(["1 started", "2 started", "1 aborted", "1 onInterrupted"]);

    expect(await Promise.all([prom1, prom2])).toEqual([1, 2]);
    expect(events.slice(4)).toEqual(["2 onComplete", "1 started", "1 onComplete"]);
  });

  it("should reject a task throwing synchronously when started right away, without blocking others", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const callbacks = { onComplete: noop, onInterrupted: noop };
    const crashing = () => {
      throw new Error("sync crash");
    };

    await expect(
      prioritizer.create(crashing, 1, noInterruptionBlock, callbacks, signal),
    ).rejects.toThrow("sync crash");

    const next = vi.fn(() => Promise.resolve(2));
    const nextProm = prioritizer.create(next, 10, noInterruptionBlock, callbacks, signal);
    expect(next).toHaveBeenCalledTimes(1);
    expect(await nextProm).toBe(2);
  });

  it("should only reject the task throwing synchronously when started after another task ended", async () => {
    const prioritizer = new TaskPrioritizer<number>({
      prioritySteps: { high: 5, low: 20 },
    });
    const { signal } = new TaskCanceller(undefined);
    const callbacks = { onComplete: noop, onInterrupted: noop };
    const crashing = vi.fn(() => {
      throw new Error("sync crash");
    });
    const last = vi.fn(() => Promise.resolve(3));

    const firstProm = prioritizer.create(
      () => Promise.resolve(1),
      1,
      noInterruptionBlock,
      callbacks,
      signal,
    );
    const crashingProm = prioritizer.create(
      crashing,
      10,
      noInterruptionBlock,
      callbacks,
      signal,
    );
    const lastProm = prioritizer.create(last, 10, noInterruptionBlock, callbacks, signal);
    expect(crashing).not.toHaveBeenCalled();
    expect(last).not.toHaveBeenCalled();

    expect(await Promise.allSettled([firstProm, crashingProm, lastProm])).toEqual([
      { status: "fulfilled", value: 1 },
      { status: "rejected", reason: new Error("sync crash") },
      { status: "fulfilled", value: 3 },
    ]);
    expect(crashing).toHaveBeenCalledTimes(1);
    expect(last).toHaveBeenCalledTimes(1);
  });
});
