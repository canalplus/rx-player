import { describe, it, expect, vi } from "vitest";
import type { ITaskFn } from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import TaskPrioritizer from "../../../../../../src/core/fetchers/segment/task_prioritizer.ts";
import SharedReference from "../../../../../../src/utils/reference.ts";
import noop from "../../../../../../src/utils/noop.ts";
import type {
  CancellationError,
  CancellationSignal,
} from "../../../../../../src/utils/task_canceller.ts";
import TaskCanceller from "../../../../../../src/utils/task_canceller.ts";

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

    prioritizer
      .create(
        task1,
        10,
        noInterruptionBlock,
        {
          onInterrupted() {
            was1Interrupted++;
          },
          onComplete() {
            was1Ended = true;
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(0);
            expect(task3).toHaveBeenCalledTimes(0);
          },
        },
        taskCanceller.signal,
      )
      .then((val) => {
        expect(val).toEqual(1);
        expect(was1Interrupted).toEqual(0);
        expect(was1Ended).toEqual(true);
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
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(0);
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
      }, noop);

    const prom = prioritizer
      .create(
        task3,
        20,
        noInterruptionBlock,
        {
          onInterrupted() {
            was3Interrupted++;
          },
          onComplete() {
            was3Ended = true;
            expect(task1).toHaveBeenCalledTimes(1);
            expect(task2).toHaveBeenCalledTimes(1);
            expect(task3).toHaveBeenCalledTimes(1);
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
    return prom;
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

    const prom = prioritizer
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

    prioritizer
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
      }, noop);

    prioritizer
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
      }, noop);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    return prom;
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

    const prom = prioritizer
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

    prioritizer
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
      }, noop);

    prioritizer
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
      }, noop);

    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(0);
    expect(task3).toHaveBeenCalledTimes(1);

    prioritizer.updatePriority(task2, 1);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(1);
    return prom;
  });

  it("should restart interrupted task if given the right priority", () => {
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

    const prom = prioritizer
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

    prioritizer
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
      }, noop);

    prioritizer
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
      }, noop);
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    return prom;
  });

  it("should be able to update the priority of pending tasks", () => {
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

    const prom = prioritizer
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

    prioritizer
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
      }, noop);

    prioritizer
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
      }, noop);
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(0);
    expect(was3Interrupted).toEqual(0);

    prioritizer.updatePriority(task2, 25);
    expect(task1).toHaveBeenCalledTimes(2);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(task3).toHaveBeenCalledTimes(0);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(1);
    expect(was3Interrupted).toEqual(0);
    return prom;
  });

  it("should be able to interrupt a task after a priority update on a pending task", () => {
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

    const prom = prioritizer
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

    prioritizer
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
      }, noop);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(was1Interrupted).toEqual(0);
    expect(was2Interrupted).toEqual(0);

    prioritizer.updatePriority(task2, 5);
    expect(task1).toHaveBeenCalledTimes(1);
    expect(task2).toHaveBeenCalledTimes(1);
    expect(was1Interrupted).toEqual(1);
    expect(was2Interrupted).toEqual(0);
    return prom;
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

    prioritizer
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
      }, noop);

    const prom = prioritizer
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
    return prom;
  });
});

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
