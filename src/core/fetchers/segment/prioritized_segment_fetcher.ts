/**
 * Copyright 2015 CANAL+ Group
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { CancellationSignal } from "../../../utils/task_canceller.ts";
import type {
  ISegmentFetcher,
  ISegmentFetcherCallbacks,
  ISegmentLoaderContent,
} from "./segment_fetcher.ts";
import type { ITaskFn, ITaskPrioritizerCallbacks } from "./task_prioritizer.ts";
import type TaskPrioritizer from "./task_prioritizer.ts";

/**
 * This function basically put in relation:
 *   - an `ISegmentFetcher`, which will be used to perform the segment requests
 *   - a `TaskPrioritizer`, which will handle the priority of a segment request
 *
 * and returns functions to fetch segments with a given priority.
 * @param {Object} prioritizer
 * @param {Object} fetcher
 * @returns {Object}
 */
export default function applyPrioritizerToSegmentFetcher<TSegmentDataType>(
  prioritizer: TaskPrioritizer<void>,
  fetcher: ISegmentFetcher<TSegmentDataType>,
): IPrioritizedSegmentFetcher<TSegmentDataType> {
  return {
    prepareRequest(content, initialPriority, callbacks, cancelSignal) {
      // TODO: If priority changes interrupt and restart this task after
      // onAllChunksReceived but before the scheduler sees the result,
      // the same segment can be downloaded again.
      // We could avoid the second download in that particular case as we've
      // only probably cheap synchronous things to do.
      // This is an harder-to-maintain optimization though.
      const task: ITaskFn<void> = (signal) => fetcher(content, callbacks, signal);
      let priority = initialPriority;
      let started = false;
      return {
        start() {
          if (started) {
            return;
          }
          started = true;
          prioritizer
            .create(task, priority, callbacks, cancelSignal)
            .catch(callbacks.onError);
        },
        updatePriority(newPriority) {
          priority = newPriority;
          if (started && !cancelSignal.isCancelled()) {
            prioritizer.updatePriority(task, newPriority);
          }
        },
      };
    },
  };
}

/** Oject returned by `applyPrioritizerToSegmentFetcher`. */
export interface IPrioritizedSegmentFetcher<TSegmentDataType> {
  /** Prepare a request without starting it yet. */
  prepareRequest: (
    content: ISegmentLoaderContent,
    priority: number,
    callbacks: IPrioritizedSegmentFetcherCallbacks<TSegmentDataType>,
    cancellationSignal: CancellationSignal,
  ) => IPreparedSegmentRequest;
}

export interface IPreparedSegmentRequest {
  /** Start request if not already started. May invoke event callbacks synchronously. */
  start(): void;
  /** Change the request priority. */
  updatePriority(priority: number): void;
}

/** Callbacks awaited by `applyPrioritizerToSegmentFetcher`. */
export type IPrioritizedSegmentFetcherCallbacks<TSegmentDataType> =
  ISegmentFetcherCallbacks<TSegmentDataType> &
    ITaskPrioritizerCallbacks & {
      /** Called if the scheduled request rejects, including on cancellation. */
      onError: (error: unknown) => void;
    };
