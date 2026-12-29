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

import SharedReference from "../../../utils/reference.ts";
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
      const allChunksReceived = new SharedReference(false);

      const task: ITaskFn<void> = (signal) => {
        if (signal.cancellationError !== null) {
          return Promise.reject(signal.cancellationError);
        }
        return fetcher(
          content,
          {
            onChunk(parse) {
              if (signal.isCancelled()) {
                return;
              }
              callbacks.onChunk(parse);
            },
            onAllChunksReceived() {
              if (signal.isCancelled()) {
                return;
              }
              // TODO: Should this request still be able to interrupt other requests
              // once all its chunks have been received?
              allChunksReceived.setValue(true);
              callbacks.onAllChunksReceived();
            },
            onRetry(error) {
              if (signal.isCancelled()) {
                return;
              }
              callbacks.onRetry(error);
            },
          },
          signal,
        );
      };
      let priority = initialPriority;
      let started = false;
      return {
        start() {
          if (started) {
            return;
          }
          started = true;
          prioritizer
            .create(task, priority, allChunksReceived, callbacks, cancelSignal)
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
      /**
       * @see ISegmentFetcherCallbacks.onAllChunksReceived
       *
       * Before this callback is called, the task may restart at any point due
       * to priorization-linked interruptions.
       * Once reached, the task is guaranteed to not restart and the next
       * triggered callback will either be `onComplete` (on task success) or
       * `onError` (if either a cancellation or a fatal failure arised).
       *
       * Conversely, `onComplete` is always preceded by this callback.
       */
      onAllChunksReceived: () => void;

      /** Called if the scheduled request rejects, including on cancellation. */
      onError: (error: unknown) => void;
    };
