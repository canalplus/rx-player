import log from "../../../log.ts";
import arrayFindIndex from "../../../utils/array_find_index.ts";
import createCancellablePromise from "../../../utils/create_cancellable_promise.ts";
import type { CancellationSignal } from "../../../utils/task_canceller.ts";
import TaskCanceller from "../../../utils/task_canceller.ts";

/**
 * Utilitary class which allows to perform multiple tasks at once each with an
 * associated priority.
 *
 * This class will then schedule the given tasks in the right order based on the
 * priorities.
 *
 * @class TaskPrioritizer
 */
export default class TaskPrioritizer<T> {
  /**
   * Priority of the most prioritary task currently running.
   * `null` if no task is currently running.
   */
  private _minPendingPriority: number | null;
  /** Queue of tasks currently waiting for more prioritary ones to finish. */
  private _waitingQueue: Array<IPrioritizerTask<T>>;
  /** Tasks currently pending.  */
  private _pendingTasks: Array<IPrioritizerTask<T>>;
  /** @see IPrioritizerPrioritySteps */
  private _prioritySteps: IPrioritizerPrioritySteps;

  /**
   * @param {Options} prioritizerOptions
   */
  constructor({ prioritySteps }: IPrioritizerOptions) {
    this._minPendingPriority = null;
    this._waitingQueue = [];
    this._pendingTasks = [];
    this._prioritySteps = prioritySteps;

    if (this._prioritySteps.high >= this._prioritySteps.low) {
      throw new Error(
        "The max high level priority should be given a lower" +
          "priority number than the min low priority.",
      );
    }
  }

  /**
   * Create a priorized Promise from a base task.
   *
   * This task will immediately have its priority compared to all the
   * already-running ones created from this class.
   *
   * Only if this number is inferior or equal to the priority of the
   * minimum priority number of all currently-running tasks  will it be
   * immediately started.
   * In the opposite case, we will wait for higher-priority tasks to
   * finish before starting it.
   *
   * Note that while this task is waiting for its turn, it is possible
   * to update its property through the updatePriority method, by providing
   * the task again and its new priority number.
   *
   * @param {Function} taskFn
   * @param {number} priority
   * @param {Object} callbacks
   * @param {Object} cancelSignal
   * @returns {Promise}
   */
  public create(
    taskFn: ITaskFn<T>,
    priority: number,
    callbacks: ITaskPrioritizerCallbacks,
    cancelSignal: CancellationSignal,
  ): Promise<T> {
    let newTask: IPrioritizerTask<T>;
    return createCancellablePromise<T>(cancelSignal, (resolve, reject) => {
      /** Function allowing to start the underlying Promise. */
      const trigger = () => {
        if (newTask.hasEnded) {
          return;
        }
        const finishTask = () => {
          unlinkInterrupter();
          this._endTask(newTask);
        };

        const onRunSuccess = (value: T) => {
          if (newTask.hasEnded) {
            return;
          }
          newTask.hasEnded = true;
          // NOTE: Keep the first successful result. For a segment download, this
          // can mean downloading some bytes twice. If the first download told us
          // it was done before passing the data to the player, we could skip the
          // second download in that case.
          if (newTask.interrupter !== interrupter) {
            newTask.interrupter?.cancel("An earlier run completed");
          }
          try {
            callbacks.beforeEnded();
          } catch (err) {
            log.warn(
              "SF",
              "beforeEnded callback failed",
              err instanceof Error ? err : "Unknown Error",
            );
          }
          finishTask();
          resolve(value);
        };

        const onRunFailure = (err: unknown) => {
          if (newTask.hasEnded || cancelSignal.isCancelled()) {
            return;
          }
          if (newTask.interrupter !== interrupter || interrupter.isUsed()) {
            return;
          }
          finishTask();
          reject(err);
        };

        const interrupter = new TaskCanceller(undefined);
        const unlinkInterrupter = interrupter.linkToSignal(cancelSignal);
        newTask.interrupter = interrupter;
        interrupter.signal.register(() => {
          if (!newTask.hasEnded && !cancelSignal.isCancelled()) {
            callbacks.onInterrupted();
          }
        });

        this._minPendingPriority =
          this._minPendingPriority === null
            ? newTask.priority
            : Math.min(this._minPendingPriority, newTask.priority);
        this._pendingTasks.push(newTask);

        try {
          newTask.taskFn(interrupter.signal).then(onRunSuccess, onRunFailure);
        } catch (err) {
          onRunFailure(err);
        }
      };

      newTask = {
        hasEnded: false,
        priority,
        trigger,
        taskFn,
        interrupter: null,
      };

      if (!this._canBeStartedNow(newTask)) {
        this._waitingQueue.push(newTask);
      } else {
        // We can start the task right away
        newTask.trigger();
        // Interrupt only after starting the new task: interruption callbacks
        // can re-enter the prioritizer and must see the updated queues.
        this._interruptLowPriorityTasksIfNeeded();
      }

      return () => this._endTask(newTask);
    });
  }

  private _endTask(task: IPrioritizerTask<T>): void {
    task.hasEnded = true;
    const waitingQueueIndex = _findTaskIndex(task.taskFn, this._waitingQueue);
    if (waitingQueueIndex >= 0) {
      // If it was still waiting for its turn
      this._waitingQueue.splice(waitingQueueIndex, 1);
    } else {
      // remove it from pending queue if in it
      const pendingTasksIndex = _findTaskIndex(task.taskFn, this._pendingTasks);
      if (pendingTasksIndex < 0) {
        return;
      }
      this._pendingTasks.splice(pendingTasksIndex, 1);

      if (this._pendingTasks.length > 0) {
        if (this._minPendingPriority === task.priority) {
          this._minPendingPriority = Math.min(
            ...this._pendingTasks.map((t) => t.priority),
          );
        }
      } else {
        this._minPendingPriority = null;
      }
      this._loopThroughWaitingQueue();
    }
  }

  /**
   * Update the priority of a promise given to the TaskPrioritizer.
   * @param {Object} promise
   * @param {number} priority
   */
  public updatePriority(promise: ITaskFn<T>, priority: number): void {
    const waitingQueueIndex = _findTaskIndex(promise, this._waitingQueue);

    if (waitingQueueIndex >= 0) {
      // If it was still waiting for its turn
      const waitingQueueElt = this._waitingQueue[waitingQueueIndex];
      if (waitingQueueElt.priority === priority) {
        return;
      }

      waitingQueueElt.priority = priority;

      if (!this._canBeStartedNow(waitingQueueElt)) {
        return;
      }

      // Start the promoted task before interrupting others so interruption
      // callbacks see the updated queues and priorities.
      this._findAndRunWaitingQueueTask(waitingQueueIndex);
      this._interruptLowPriorityTasksIfNeeded();
      return;
    }
    const pendingTasksIndex = _findTaskIndex(promise, this._pendingTasks);
    if (pendingTasksIndex < 0) {
      log.warn("SF", "request to update the priority of a non-existent task");
      return;
    }

    const task = this._pendingTasks[pendingTasksIndex];
    if (task.priority === priority) {
      return;
    }

    const prevPriority = task.priority;
    task.priority = priority;

    if (this._minPendingPriority === null || priority < this._minPendingPriority) {
      this._minPendingPriority = priority;
    } else if (this._minPendingPriority === prevPriority) {
      // was highest priority
      if (this._pendingTasks.length === 1) {
        this._minPendingPriority = priority;
      } else {
        this._minPendingPriority = Math.min(...this._pendingTasks.map((t) => t.priority));
      }
      this._loopThroughWaitingQueue();
    }

    // Always interrupt cancellable tasks after all other side-effects, to
    // avoid re-entrancy issues.
    this._interruptLowPriorityTasksIfNeeded();
  }

  /**
   * Browse the current waiting queue and start all task in it that needs to be
   * started: start the ones with the lowest priority value below
   * `_minPendingPriority`.
   *
   * Private properties, such as `_minPendingPriority` are updated accordingly
   * while this method is called.
   */
  private _loopThroughWaitingQueue(): void {
    while (true) {
      const minWaitingPriority = this._waitingQueue.reduce((acc: number | null, elt) => {
        return acc === null || acc > elt.priority ? elt.priority : acc;
      }, null);
      if (
        minWaitingPriority === null ||
        (this._minPendingPriority !== null &&
          this._minPendingPriority < minWaitingPriority)
      ) {
        return;
      }
      // Starting a task calls external code, which may update both queues (e.g.
      // by ending or adding tasks). Re-compute everything from the current state
      // after each started task.
      const index = arrayFindIndex(
        this._waitingQueue,
        (elt) => elt.priority === minWaitingPriority,
      );
      if (!this._findAndRunWaitingQueueTask(index)) {
        return;
      }
    }
  }

  /**
   * Interrupt and move back to the waiting queue all pending tasks that are
   * low priority while a high-priority task is running.
   */
  private _interruptLowPriorityTasksIfNeeded(): void {
    if (!this._isRunningHighPriorityTasks()) {
      return;
    }
    for (const pendingObj of this._pendingTasks) {
      if (!pendingObj.hasEnded && pendingObj.priority >= this._prioritySteps.low) {
        this._interruptPendingTask(pendingObj);

        // Interruption callbacks may change the queues or cancel the last
        // high-priority task. Check the current state again before continuing.
        return this._interruptLowPriorityTasksIfNeeded();
      }
    }
  }

  /**
   * Start task which is at the given index in the waiting queue.
   * The task will be removed from the waiting queue in the process.
   * @param {number} index
   */
  private _findAndRunWaitingQueueTask(index: number): boolean {
    if (index >= this._waitingQueue.length || index < 0) {
      log.warn("SF", "Tried to start a non existing task");
      return false;
    }
    const task = this._waitingQueue.splice(index, 1)[0];
    task.trigger();
    return true;
  }

  /**
   * Move back pending task to the waiting queue and interrupt it.
   * @param {object} task
   */
  private _interruptPendingTask(task: IPrioritizerTask<T>): void {
    const pendingTasksIndex = _findTaskIndex(task.taskFn, this._pendingTasks);
    if (pendingTasksIndex < 0) {
      log.warn("SF", "Interrupting a non-existent pending task. Aborting...");
      return;
    }

    // Stop task and put it back in the waiting queue
    this._pendingTasks.splice(pendingTasksIndex, 1);
    this._waitingQueue.push(task);
    if (this._pendingTasks.length === 0) {
      this._minPendingPriority = null;
    } else if (this._minPendingPriority === task.priority) {
      this._minPendingPriority = Math.min(...this._pendingTasks.map((t) => t.priority));
    }
    task.interrupter?.cancel("TaskPrioritizer interrupt"); // Interrupt at last step because it calls external code
  }

  /**
   * Return `true` if the given task can be started immediately based on its
   * priority.
   * @param {Object} task
   * @returns {boolean}
   */
  private _canBeStartedNow(task: IPrioritizerTask<T>): boolean {
    return this._minPendingPriority === null || task.priority <= this._minPendingPriority;
  }

  /**
   * Returns `true` if any running task is considered "high priority".
   * returns `false` otherwise.
   * @returns {boolean}
   */
  private _isRunningHighPriorityTasks(): boolean {
    return (
      this._minPendingPriority !== null &&
      this._minPendingPriority <= this._prioritySteps.high
    );
  }
}

/**
 * Simple utils function allowing to find a given task function in the given
 * `queue`.
 *
 * Returns `-1` if `taskFn` is not found.
 * @param {Function} taskFn
 * @param {Array.<Object>} queue
 * @returns {number}
 */
function _findTaskIndex<T>(
  taskFn: ITaskFn<T>,
  queue: Array<IPrioritizerTask<T>>,
): number {
  return arrayFindIndex(queue, (elt) => elt.taskFn === taskFn);
}

/**
 * Task function as given to the TaskPrioritizer.
 * The `CancellationSignal` given as argument should be used to directly
 * interrupt the task.
 *
 * A same task might be re-run multiple times.
 */
export type ITaskFn<T> = (cancellationSignal: CancellationSignal) => Promise<T>;

/** Stored object representing a single task. */
interface IPrioritizerTask<T> {
  /**
   * Actual task called by the TaskPrioritizer, as well as the object used as an
   * identifier to update its priority.
   * This is the same task than the one the TaskPrioritizer is asked to run.
   */
  taskFn: ITaskFn<T>;
  /** Function allowing to start the task. */
  trigger: () => void;
  /** Priority of the task. Lower that number is, higher is the priority. */
  priority: number;
  /**
   * `true` if the underlying wrapped promise is either errored or completed.
   *
   * Set as soon as the task succeeds, before `beforeEnded` is called.
   */
  hasEnded: boolean;
  /**
   * Allows to temporarily cancel the task, for example due to changing
   * priorities.
   * It will then be possible to restart the task by calling `trigger` again.
   *
   * This is the `TaskCanceller` of the last started run of the task, which may
   * already be cancelled. `null` if the task was never started.
   */
  interrupter: TaskCanceller | null;
}

/** Options to give to the `TaskPrioritizer`. */
export interface IPrioritizerOptions {
  /** @see IPrioritizerPrioritySteps */
  prioritySteps: IPrioritizerPrioritySteps;
}

/**
 * Define both the `low` and `high` priority steps:
 *
 *   - Any task with a priority number that is lower or equal to the
 *     `high` value will be a task with high priority.
 *
 *     When tasks with high priorities are scheduled, they immediately
 *     abort pending tasks with low priorities (which will have then to
 *     wait until all higher-priority task have ended before re-starting).
 *
 *   - Any task with a priority number that is higher or equal to the
 *     `low` value will be a task with low priority.
 *
 *     Pending tasks with low priorities have the added particularity*
 *     of being aborted as soon as a high priority task is scheduled.
 *
 *     * Other pending tasks are not aborted when a higher-priority
 *     task is scheduled, as their priorities only affect them before
 *     they are started (to know when to start them).
 */
export interface IPrioritizerPrioritySteps {
  low: number;
  high: number;
}

/**
 * Callbacks called by the `TaskPrioritizer` on various events associated to a
 * single task.
 */
export interface ITaskPrioritizerCallbacks {
  /**
   * Callback called once the `TaskPrioritizer` temporarily cancelled a task,
   * to prioritize higher-priority tasks.
   *
   * The `CancellationSignal` given to the task has been triggered before this
   * function is called.
   *
   * This task will *usually* run again from scratch later, once
   * higher-priority tasks finish.
   * If the corresponding run still succeeds anyway, its result is used and the
   * task does not run again.
   */
  onInterrupted(): void;
  /**
   * Callback called when the task ended just before the `TaskPrioritizer`
   * chooses the next task(s) to run.
   *
   * You can use this callback to add yet other tasks just in time before the
   * `TaskPrioritizer` chooses the next one.
   */
  beforeEnded(): void;
}
