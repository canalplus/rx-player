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

import log from "../../../log.ts";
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
      /**
       * `true` once the `onAllChunksReceived` callback is called.
       * Allows to trace when the request is basically done and there's thus no
       * point in restarting a run.
       */
      let allChunksReceived = false;

      /**
       * Identifier for the last actual SegmentFetcher `run`.
       * Here to ensure that even in extremely edge case-y circumstances (such
       * as interrupting a request due to priority changes then quickly
       * restarting it again due to another priority changes), we're only
       * communicating about the last request, not two of it simultaneously.
       */
      let currentFetchCounter = 0;

      /** `SegmentFetcher` of the run we're currently considering. */
      let currentFetch: Promise<void>;

      const task: ITaskFn<void> = (signal) => {
        if (signal.cancellationError !== null) {
          return Promise.reject(signal.cancellationError);
        }
        if (allChunksReceived) {
          // We already forwarded onAllChunksReceived for this request. Reuse
          // that fetch's promise so this run gets its success or failure
          // without fetching or delivering any data again.
          //
          // This is here both for optimization and API simplification: a
          // request that triggered `onAllChunksReceived` just has no point in
          // being restarted as it was already essentially done (it can still be
          // cancelled).
          return currentFetch;
        }

        const fetchCounter = ++currentFetchCounter;
        const segmentId = content.segment.id;
        currentFetch = fetcher(
          content,
          {
            onChunk(parse) {
              if (fetchCounter !== currentFetchCounter) {
                log.debug("SF", "Ignoring onChunk: fetch replaced", { segmentId });
                return;
              }
              callbacks.onChunk(parse);
            },
            onAllChunksReceived() {
              if (fetchCounter !== currentFetchCounter) {
                log.debug("SF", "Ignoring onAllChunksReceived: fetch replaced", {
                  segmentId,
                });
                return;
              }
              allChunksReceived = true;
              callbacks.onAllChunksReceived();
            },
            onRetry(error) {
              if (fetchCounter !== currentFetchCounter) {
                log.debug("SF", "Ignoring onRetry: fetch replaced", { segmentId });
                return;
              }
              callbacks.onRetry(error);
            },
          },
          signal,
        );
        return currentFetch;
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
