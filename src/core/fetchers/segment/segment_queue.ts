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
import type {
  IManifest,
  IAdaptation,
  ISegment,
  IPeriod,
  IRepresentation,
} from "../../../manifest/index.ts";
import type { IPlayerError } from "../../../public_types.ts";
import type {
  ISegmentParserParsedInitChunk,
  ISegmentParserParsedMediaChunk,
} from "../../../transports/index.ts";
import assert from "../../../utils/assert.ts";
import EventEmitter from "../../../utils/event_emitter.ts";
import noop from "../../../utils/noop.ts";
import objectAssign from "../../../utils/object_assign.ts";
import SharedReference from "../../../utils/reference.ts";
import TaskCanceller from "../../../utils/task_canceller.ts";
import type {
  IPreparedSegmentRequest,
  IPrioritizedSegmentFetcher,
} from "./prioritized_segment_fetcher.ts";

/** Information about a Segment waiting to be loaded by the SegmentQueue. */
export interface IQueuedSegment {
  /** Priority of the segment request (lower number = higher priority). */
  priority: number;
  /** Segment wanted. */
  segment: ISegment;
}

/** Class scheduling segment downloads. */
export default class SegmentQueue<T> extends EventEmitter<ISegmentQueueEvent<T>> {
  /** Interface used to load segments. */
  private _segmentFetcher: IPrioritizedSegmentFetcher<T>;

  /**
   * Metadata on the content for which segments are currently loaded.
   * `null` if no queue is active.
   */
  private _currentContentInfo: ISegmentQueueContentInfo | null;

  /**
   * When `true`, the `SegmentQueue` avoids starting new queued segment
   * requests. Setting it back to `false` lets them be started again.
   * A segment request already pending may still complete.
   *
   * This option can be used to temporarly reduce the usage of the
   * network.
   */
  private isSegmentQueueInterrupted: SharedReference<boolean>;

  /**
   * Create a new `SegmentQueue`.
   *
   * @param {Object} segmentFetcher - Interface to facilitate the download of
   * segments.
   * @param {Object} isSegmentQueueInterrupted - Reference to a boolean indicating
   * if the segment queue is interrupted.
   */
  constructor(
    segmentFetcher: IPrioritizedSegmentFetcher<T>,
    isSegmentQueueInterrupted: SharedReference<boolean>,
  ) {
    super();
    this._segmentFetcher = segmentFetcher;
    this._currentContentInfo = null;
    this.isSegmentQueueInterrupted = isSegmentQueueInterrupted;
  }

  /**
   * Returns the initialization segment currently being requested.
   * Returns `null` if no initialization segment request is pending.
   * @returns {Object | null}
   */
  public getRequestedInitSegment(): ISegment | null {
    const content = this._currentContentInfo;
    if (content === null) {
      return null;
    }
    if (content.initSegmentRequest !== null) {
      return content.initSegmentRequest.segment;
    }
    const queued = content.queuedSegmentRequest;
    if (queued === null || !queued.segment.isInit || queued.canceller.isUsed()) {
      return null;
    }
    return queued.segment;
  }

  /**
   * Returns the media segment currently being requested.
   * This includes a media segment whose download ended but which is still
   * waiting for the initialization segment to be processed.
   * Returns `null` if no media segment request is pending.
   * @returns {Object | null}
   */
  public getRequestedMediaSegment(): ISegment | null {
    if (this._currentContentInfo === null) {
      return null;
    }
    const { queuedSegmentRequest, mediaAwaitingInit } = this._currentContentInfo;
    if (queuedSegmentRequest !== null && !queuedSegmentRequest.canceller.isUsed()) {
      return queuedSegmentRequest.segment.isInit ? null : queuedSegmentRequest.segment;
    }
    if (mediaAwaitingInit !== null && !mediaAwaitingInit.canceller.isUsed()) {
      return mediaAwaitingInit.segment;
    }
    return null;
  }

  /**
   * Return an object allowing to schedule segment requests linked to the given
   * content.
   * The `SegmentQueue` will emit events as it loads and parses initialization
   * and media segments.
   *
   * Calling this method resets all previous queues that were previously started
   * on the same instance.
   *
   * @param {Object} content - The context of the Representation you want to
   * load segments for.
   * @param {Object|null} initSegment - Declare the optional initialization
   * segment that is needed before communicating any media segment.
   * A `SegmentQueue` ALWAYS wait for the initialization segment to have been
   * loaded and parsed at least once before communicating a media segment,
   * unless if set to `null`.
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * reset. Used for debugging matters, especially for debug log
   * inspection.
   * @returns {Object} - Reference to the wanted segments.
   * Always update it through `setValue` with a new array: modifying the
   * current array in place is not supported.
   */
  public resetForContent(
    content: ISegmentQueueContext,
    initSegment: ISegment | null,
    reason: string | undefined,
  ): SharedReference<IQueuedSegment[]> {
    const previousContentInfo = this._currentContentInfo;
    this._currentContentInfo = null;
    previousContentInfo?.currentCanceller.cancel(reason ?? "SegmentQueue reset");
    if (this._currentContentInfo !== null) {
      // A cancellation callback called `resetForContent` again. That later
      // call wins: this one is superseded right away.
      const supersededQueue = new SharedReference<IQueuedSegment[]>([]);
      supersededQueue.finish();
      return supersededQueue;
    }
    const downloadQueue = new SharedReference<IQueuedSegment[]>([]);
    const currentCanceller = new TaskCanceller("SegmentQueue " + content.adaptation.type);
    currentCanceller.signal.register(() => {
      downloadQueue.finish();
    });
    const currentContentInfo: ISegmentQueueContentInfo = {
      content,
      initSegment,
      downloadQueue,
      initSegmentInfoRef:
        initSegment !== null
          ? new SharedReference<number | undefined | null>(undefined)
          : new SharedReference<number | undefined | null>(null),
      currentCanceller,
      initSegmentRequest: null,
      initSegmentLoaded: false,
      queuedSegmentRequest: null,
      mediaAwaitingInit: null,
    };
    this._currentContentInfo = currentContentInfo;

    /**
     * Associate a count to the last downloadQueue iteration.
     * Allows to cheaply detect when it is outdated.
     */
    let downloadQueueCounter = 0;
    this.isSegmentQueueInterrupted.onUpdate(
      (val) => {
        if (val) {
          return;
        } else {
          const { queuedSegmentRequest } = currentContentInfo;
          if (queuedSegmentRequest !== null && !queuedSegmentRequest.canceller.isUsed()) {
            // Interruptions only prevent new requests: this one never stopped.
            return;
          }
          const cnt = downloadQueueCounter;
          log.debug("SF", "Segment can be loaded again, restarting queue.", {
            type: content.adaptation.type,
          });
          this._restartSegmentDownloadingQueue(
            currentContentInfo,
            "interrupt end",
            () => cnt !== downloadQueueCounter,
          );
        }
      },
      { clearSignal: currentCanceller.signal },
    );

    downloadQueue.onUpdate(
      (queue) => {
        const cnt = ++downloadQueueCounter;
        const hasNewerUpdate = () => cnt !== downloadQueueCounter;
        // The required init is requested separately so init and media can load in parallel.
        const isRequiredInitAtStart =
          queue.length > 0 &&
          !currentContentInfo.initSegmentLoaded &&
          currentContentInfo.initSegment !== null &&
          queue[0].segment.id === currentContentInfo.initSegment.id;
        this._handleQueueUpdate(
          currentContentInfo,
          isRequiredInitAtStart ? queue[1] : queue[0],
          hasNewerUpdate,
        );
        if (!hasNewerUpdate() && !currentCanceller.isUsed()) {
          this._handleInitQueueUpdate(currentContentInfo, queue);
        }
      },
      { emitCurrentValue: true, clearSignal: currentCanceller.signal },
    );
    return downloadQueue;
  }

  /**
   * Stop the currently-active `SegmentQueue`.
   *
   * Do nothing if no queue is active.
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * stop. Used for debugging matters, especially for debug log
   * inspection.
   */
  public stop(reason: string | undefined) {
    // TODO: Called from a cancellation callback of `resetForContent`, this
    // doesn't prevent that `resetForContent` call from then installing its
    // content. Should it?
    const contentInfo = this._currentContentInfo;
    this._currentContentInfo = null;
    contentInfo?.currentCanceller.cancel(reason ?? "SegmentQueue stop");
  }

  private _handleQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    nextItem: IQueuedSegment | undefined,
    hasNewerUpdate: () => boolean,
  ): void {
    const { content, currentCanceller, mediaAwaitingInit } = currentContentInfo;
    if (isSegmentFinishing(currentContentInfo)) {
      return;
    }
    if (mediaAwaitingInit !== null) {
      if (
        nextItem !== undefined &&
        mediaAwaitingInit.segment.id === nextItem.segment.id
      ) {
        // This is an invariant check: if the now most wanted segment is already
        // loaded and waiting, we don't want another request
        if (currentContentInfo.queuedSegmentRequest !== null) {
          currentContentInfo.queuedSegmentRequest.canceller.cancel(
            "Segment request not needed anymore",
          );
        }
        return;
      } else {
        currentContentInfo.mediaAwaitingInit = null;
        mediaAwaitingInit.canceller.cancel("media segment no longer wanted");

        if (hasNewerUpdate() || currentCanceller.isUsed()) {
          return;
        }
        if (nextItem === undefined) {
          return;
        }
      }
    }

    const currentSegmentRequest = currentContentInfo.queuedSegmentRequest;

    if (nextItem === undefined) {
      // 1: Nothing wanted

      if (currentSegmentRequest === null) {
        // There's nothing to load but there's already no request pending.
        return;
      }
      log.debug("SF", "no more segment to request. Cancelling queue.", {
        type: content.adaptation.type,
      });
      this._restartSegmentDownloadingQueue(
        currentContentInfo,
        "segment queue empty",
        hasNewerUpdate,
      );
    } else if (currentSegmentRequest === null) {
      // 2: Something wanted but no current request

      log.debug("SF", "Segments now need to be requested. Starting queue.", {
        type: content.adaptation.type,
      });
      this._restartSegmentDownloadingQueue(
        currentContentInfo,
        "segment queue start",
        hasNewerUpdate,
      );
      return;
    } else if (currentSegmentRequest.segment.id !== nextItem.segment.id) {
      // 3: Something wanted but has different segment request

      log.debug("SF", "Next segment changed, cancelling previous", {
        type: content.adaptation.type,
      });
      this._restartSegmentDownloadingQueue(
        currentContentInfo,
        "next segment changed",
        hasNewerUpdate,
      );
      return;
    } else if (currentSegmentRequest.canceller.isUsed()) {
      // 4: Same segment wanted but request was in the middle of cancelation

      log.debug("SF", "Wanted segment request cancelling, restarting", {
        type: content.adaptation.type,
      });
      this._restartSegmentDownloadingQueue(
        currentContentInfo,
        "segment queue segment re-start",
        hasNewerUpdate,
      );
      return;
    } else if (currentSegmentRequest.priority !== nextItem.priority) {
      // 5: Same segment wanted but different priority

      log.debug("SF", "Priority of next segment changed, updating", {
        type: content.adaptation.type,
        prevPriority: currentSegmentRequest.priority,
        newPriority: nextItem.priority,
      });
      currentSegmentRequest.priority = nextItem.priority;
      currentSegmentRequest.request.updatePriority(nextItem.priority);
    }
  }

  private _handleInitQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    wantedSegments: IQueuedSegment[],
  ): void {
    const { initSegment, initSegmentLoaded, initSegmentRequest } = currentContentInfo;
    if (
      initSegment === null ||
      initSegmentLoaded ||
      (initSegmentRequest !== null && initSegmentRequest.fullyLoadedSegmentEmitted)
    ) {
      return;
    }
    if (wantedSegments.length === 0) {
      // NOTE: Init keeps its last priority. Other requests may still have to
      // wait for it even when this queue is empty.
      return;
    }
    // Either it's an explicit init and so we take its priority, either it's
    // needed by another segment and we take its priority
    const priority = wantedSegments[0].priority;
    if (initSegmentRequest === null) {
      this._startInitSegmentRequest(currentContentInfo, initSegment, priority);
    } else if (priority !== initSegmentRequest.priority) {
      initSegmentRequest.priority = priority;
      initSegmentRequest.request.updatePriority(priority);
    }
  }

  /**
   * Internal logic performing requests for the wanted segments.
   * @param {Object} contentInfo
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * restart. Used for debugging matters, especially for debug log
   * inspection.
   * @param {Function} hasNewerUpdate - Whether this operation was superseded
   * by a newer wanted list.
   */
  private _restartSegmentDownloadingQueue(
    contentInfo: ISegmentQueueContentInfo,
    reason: string | undefined,
    hasNewerUpdate: () => boolean,
  ): void {
    if (isSegmentFinishing(contentInfo)) {
      return;
    }
    const previous = contentInfo.queuedSegmentRequest;
    if (previous !== null) {
      previous.canceller.cancel(reason ?? "SegmentQueue restart");
      if (hasNewerUpdate()) {
        return;
      }
      // A cancellation callback may have already started the next request.
      const current = contentInfo.queuedSegmentRequest;
      if (current !== null && current !== previous) {
        return;
      }
    }

    this._startSegmentDownloadingQueue(contentInfo);
  }

  private _startSegmentDownloadingQueue(contentInfo: ISegmentQueueContentInfo): void {
    const { downloadQueue, content, initSegmentInfoRef, currentCanceller } = contentInfo;

    const recursivelyRequestSegments = (): void => {
      if (currentCanceller.isUsed()) {
        contentInfo.queuedSegmentRequest = null;
        return;
      }
      if (this.isSegmentQueueInterrupted.getValue()) {
        log.debug("SF", "Segment fetching postponed because it cannot stream now.");
        return;
      }
      const [nextSegment, followingSegment] = getNextSegmentsToRequest(
        downloadQueue.getValue(),
        contentInfo.initSegmentLoaded ? null : contentInfo.initSegment,
      );
      if (nextSegment === undefined) {
        contentInfo.queuedSegmentRequest = null;
        return;
      }
      const { segment, priority } = nextSegment;
      const { mediaAwaitingInit } = contentInfo;
      if (mediaAwaitingInit !== null && mediaAwaitingInit.segment.id === segment.id) {
        return;
      }
      const canceller = new TaskCanceller(
        "SegmentQueue segments queue " + content.adaptation.type,
      );
      const unlinkCanceller =
        currentCanceller === null
          ? noop
          : canceller.linkToSignal(currentCanceller.signal);

      const context = objectAssign({ segment, nextSegment: followingSegment }, content);

      /** If `true`, no work remains for this segment, including parsing. */
      let isTaskComplete = false;

      /** Returns `true` if this segment's work is over or should be cancelled. */
      const isObsolete = (): boolean =>
        isTaskComplete || canceller.isUsed() || currentCanceller.isUsed();

      canceller.signal.register(() => {
        const { queuedSegmentRequest, mediaAwaitingInit: awaitingInit } = contentInfo;
        if (
          queuedSegmentRequest !== null &&
          queuedSegmentRequest.canceller === canceller
        ) {
          contentInfo.queuedSegmentRequest = null;
        }
        if (awaitingInit !== null && awaitingInit.canceller === canceller) {
          contentInfo.mediaAwaitingInit = null;
        }
        isTaskComplete = true;
      });

      const stopQueueAndEmitError = (error: unknown, failureReason: string): void => {
        if (isObsolete()) {
          return;
        }
        isTaskComplete = true;
        const currentContentInfo = this._currentContentInfo;
        this._currentContentInfo = null;
        currentContentInfo?.currentCanceller.cancel(failureReason);
        canceller.cancel(failureReason);

        // TODO: How do we know it's the same error?
        if (this._currentContentInfo === null) {
          this.trigger("error", error);
        }
      };

      /**
       * `true` while emitting an event for this segment.
       * Allows to detect reentrancy.
       */
      let isEmitting = false;

      const continueToNextSegment = (): void => {
        const remaining = downloadQueue.getValue();
        if (remaining.length > 0 && remaining[0].segment.id === segment.id) {
          remaining.shift();
        } else if (
          // Case of a parallel media and explicit init segment request
          remaining.length > 1 &&
          !contentInfo.initSegmentLoaded &&
          contentInfo.initSegment !== null &&
          remaining[0].segment.id === contentInfo.initSegment.id &&
          remaining[1].segment.id === segment.id
        ) {
          remaining.splice(1, 1);
        }
        isTaskComplete = true;
        this.trigger("segmentRequestEnded", segment);
        // A listener may have stopped this queue or started the next request.
        if (currentCanceller.isUsed() || contentInfo.queuedSegmentRequest !== null) {
          return;
        }
        const currentQueue = downloadQueue.getValue();
        if (currentQueue.length === 0) {
          if (shouldEmitQueueEnded(contentInfo)) {
            this.trigger("queueEnded", null);
          }
          return;
        }
        const onlyRequiredInitRemains =
          currentQueue.length === 1 &&
          !contentInfo.initSegmentLoaded &&
          contentInfo.initSegment !== null &&
          currentQueue[0].segment.id === contentInfo.initSegment.id;
        if (!onlyRequiredInitRemains) {
          recursivelyRequestSegments();
        }
        if (!currentCanceller.isUsed() && contentInfo.initSegmentRequest !== null) {
          this._handleInitQueueUpdate(contentInfo, downloadQueue.getValue());
        }
      };

      const request = this._segmentFetcher.prepareRequest(
        context,
        priority,
        {
          onError: (error) => {
            unlinkCanceller();
            stopQueueAndEmitError(error, "request err");
          },
          /**
           * Callback called when the request has to be retried.
           * @param {Error} error
           */
          onRetry: (error: IPlayerError): void => {
            if (isObsolete()) {
              return;
            }
            this.trigger("requestRetry", { segment, error });
          },

          /**
           * Callback called when the request has to be interrupted and
           * restarted later.
           */
          onInterrupted() {
            log.info("SF", "segment request interrupted temporarly.", {
              segmentId: segment.id,
              segmentTime: segment.time,
            });
          },

          /**
           * Callback called when a decodable chunk of the segment is available.
           * @param {Function} parse - Function allowing to parse the segment.
           */
          onChunk: (
            parse: (
              initTimescale: number | undefined,
            ) => ISegmentParserParsedInitChunk<T> | ISegmentParserParsedMediaChunk<T>,
          ): void => {
            if (isObsolete()) {
              return;
            }
            if (isEmitting) {
              log.warn("SF", "Reentrant onChunk, events may be out of order");
            }
            // Runs synchronously if init metadata is already known.
            initSegmentInfoRef.waitUntilDefined(
              (initTimescale) => {
                // When deferred, init can arrive from a cancellation callback,
                // before the signal has finished removing these listeners.
                if (isObsolete()) {
                  return;
                }
                try {
                  const parsed = parse(
                    segment.isInit ? undefined : (initTimescale ?? undefined),
                  );
                  if (isObsolete()) {
                    return;
                  }
                  assert(segment.isInit === (parsed.segmentType === "init"));
                  isEmitting = true;
                  if (parsed.segmentType === "init") {
                    // A parsedInitSegment listener may request media right away.
                    initSegmentInfoRef.setValue(parsed.initTimescale ?? null);
                    this.trigger(
                      "parsedInitSegment",
                      objectAssign({}, parsed, { segment }),
                    );
                  } else {
                    this.trigger(
                      "parsedMediaSegment",
                      objectAssign({}, parsed, { segment }),
                    );
                  }
                  isEmitting = false;
                } catch (error) {
                  stopQueueAndEmitError(error, "SegmentQueue segment processing failure");
                }
              },
              { clearSignal: canceller.signal },
            );
          },

          /** Callback called after all chunks have been sent. */
          onAllChunksReceived: (): void => {
            if (isObsolete()) {
              return;
            }
            if (isEmitting) {
              log.warn("SF", "Reentrant onAllChunksReceived, events may be out of order");
            }
            // Runs synchronously if init metadata is already known.
            initSegmentInfoRef.waitUntilDefined(
              () => {
                if (isObsolete()) {
                  return;
                }
                pendingRequest.fullyLoadedSegmentEmitted = true;
                isEmitting = true;
                this.trigger("fullyLoadedSegment", segment);
                isEmitting = false;
              },
              { clearSignal: canceller.signal },
            );
          },

          /**
           * Callback called right after the request ended but before the next
           * requests are scheduled. It is used to schedule the next segment.
           */
          onComplete: (): void => {
            if (isObsolete()) {
              unlinkCanceller();
              return;
            }
            if (contentInfo.queuedSegmentRequest !== pendingRequest) {
              // This request is no longer current. If the queue is still waiting for init
              // to parse its chunks, preserve those callbacks. Otherwise, cancel them.
              if (
                contentInfo.mediaAwaitingInit === null ||
                contentInfo.mediaAwaitingInit.canceller !== canceller
              ) {
                canceller.cancel("Obsolete segment request ended");
              }
              return;
            }
            contentInfo.queuedSegmentRequest = null;

            if (!pendingRequest.fullyLoadedSegmentEmitted) {
              contentInfo.mediaAwaitingInit = pendingRequest;
              // The download is over, but stop/reset must still cancel deferred
              // parsing. Keep the link only until that work finishes.
              initSegmentInfoRef.waitUntilDefined(
                () => {
                  if (isObsolete()) {
                    return;
                  }
                  contentInfo.mediaAwaitingInit = null;
                  unlinkCanceller();
                  continueToNextSegment();
                },
                { clearSignal: canceller.signal },
              );
            } else {
              unlinkCanceller();
              continueToNextSegment();
            }
          },
        },
        canceller.signal,
      );

      const pendingRequest = {
        segment,
        priority,
        request,
        canceller,
        fullyLoadedSegmentEmitted: false,
      };
      contentInfo.queuedSegmentRequest = pendingRequest;
      request.start();
    };
    recursivelyRequestSegments();
  }

  /**
   * Internal logic performing initialization segment requests.
   * @param {Object} contentInfo
   * @param {Object} initSegment
   * @param {number} priority
   */
  private _startInitSegmentRequest(
    contentInfo: ISegmentQueueContentInfo,
    initSegment: ISegment,
    priority: number,
  ): void {
    const { content, initSegmentInfoRef } = contentInfo;

    const canceller = new TaskCanceller(
      "SegmentQueue init segment " + content.adaptation.type,
    );
    const unlinkCanceller =
      contentInfo.currentCanceller === null
        ? noop
        : canceller.linkToSignal(contentInfo.currentCanceller.signal);
    const context = objectAssign(
      { segment: initSegment, nextSegment: undefined },
      content,
    );

    /** If `true` , the current task has either errored or finished. */
    let hasEnded = false;

    /** Returns `true` if this init request ended or should be cancelled. */
    const isObsolete = (): boolean =>
      hasEnded || canceller.isUsed() || contentInfo.currentCanceller.isUsed();

    const stopQueueAndEmitError = (error: unknown, failureReason: string): void => {
      if (isObsolete()) {
        return;
      }
      hasEnded = true;
      const currentContentInfo = this._currentContentInfo;
      this._currentContentInfo = null;
      currentContentInfo?.currentCanceller.cancel(failureReason);

      // TODO: How do we know it's the same error?
      if (this._currentContentInfo === null) {
        this.trigger("error", error);
      }
    };

    const request = this._segmentFetcher.prepareRequest(
      context,
      priority,
      {
        onError: (error) => {
          unlinkCanceller();
          stopQueueAndEmitError(error, "request err");
        },
        onRetry: (err: IPlayerError): void => {
          if (isObsolete()) {
            return;
          }
          this.trigger("requestRetry", { segment: initSegment, error: err });
        },
        onInterrupted: () => {
          log.info("SF", "init segment request interrupted temporarly.", {
            segmentId: initSegment.id,
          });
        },
        onComplete: () => {
          unlinkCanceller();
          if (isObsolete()) {
            return;
          }
          if (contentInfo.initSegmentRequest !== pendingRequest) {
            hasEnded = true;
            return;
          }
          if (initSegmentInfoRef.getValue() === undefined) {
            log.warn("SF", "Init request completed without a chunk.");
            initSegmentInfoRef.setValue(null);
            if (isObsolete()) {
              return;
            }
          }
          contentInfo.initSegmentRequest = null;
          contentInfo.initSegmentLoaded = pendingRequest.fullyLoadedSegmentEmitted;
          hasEnded = true;
          if (contentInfo.initSegmentLoaded) {
            const wanted = contentInfo.downloadQueue.getValue();
            // NOTE: With [media, init], if media finishes first, init is now
            // first in the list. Removing it here means it won't be loaded again.
            // That's a very improbable edge case so that's OK
            if (wanted.length > 0 && wanted[0].segment.id === initSegment.id) {
              wanted.shift();
            }
          }
          this.trigger("segmentRequestEnded", initSegment);
          if (shouldEmitQueueEnded(contentInfo)) {
            this.trigger("queueEnded", null);
          } else if (
            contentInfo.initSegmentLoaded &&
            contentInfo.queuedSegmentRequest === null &&
            contentInfo.downloadQueue.getValue().length > 0
          ) {
            this._startSegmentDownloadingQueue(contentInfo);
          }
        },
        onChunk: (parse): void => {
          if (isObsolete()) {
            return;
          }
          try {
            const parsed = parse(undefined);
            if (isObsolete()) {
              return;
            }
            assert(parsed.segmentType === "init", "Should have loaded an init segment.");
            this.trigger(
              "parsedInitSegment",
              objectAssign({}, parsed, { segment: initSegment }),
            );
            if (isObsolete()) {
              return;
            }
            if (parsed.segmentType === "init") {
              initSegmentInfoRef.setValue(parsed.initTimescale ?? null);
            }
          } catch (error) {
            stopQueueAndEmitError(error, "SegmentQueue init processing failure");
          }
        },
        onAllChunksReceived: (): void => {
          if (!isObsolete()) {
            pendingRequest.fullyLoadedSegmentEmitted = true;
            this.trigger("fullyLoadedSegment", initSegment);
          }
        },
      },
      canceller.signal,
    );

    const pendingRequest = {
      segment: initSegment,
      priority,
      request,
      canceller,
      fullyLoadedSegmentEmitted: false,
    };
    contentInfo.initSegmentRequest = pendingRequest;
    request.start();
  }
}

/**
 * Returns `true` if the queue is empty, no request (init or media) is still in
 * flight and the content isn't stopped: `queueEnded` can then be emitted.
 * @param {Object} contentInfo
 * @returns {boolean}
 */
function shouldEmitQueueEnded(contentInfo: ISegmentQueueContentInfo): boolean {
  return (
    !contentInfo.currentCanceller.isUsed() &&
    contentInfo.downloadQueue.getValue().length === 0 &&
    contentInfo.initSegmentRequest === null &&
    contentInfo.queuedSegmentRequest === null &&
    contentInfo.mediaAwaitingInit === null
  );
}

/**
 * Returns the next wanted entry to request and the segment that follows it, if
 * any.
 * If the first entry is the required init, skip it because it is requested
 * separately.
 * For example, with [init, media, init], return the media entry and the second
 * init.
 *
 * Returns [undefined, undefined] if no entry remains or if the next entry is
 * an init segment that has to wait for the required init request to finish.
 * @param {Array.<Object>} wantedSegments
 * @param {Object|null} requiredInit
 * @returns {[Object|undefined, Object|undefined]}
 */
function getNextSegmentsToRequest(
  wantedSegments: IQueuedSegment[],
  requiredInit: ISegment | null,
): [nextSegment: IQueuedSegment | undefined, followingSegment: ISegment | undefined] {
  const isRequiredInitAtStart =
    wantedSegments.length > 0 &&
    requiredInit !== null &&
    wantedSegments[0].segment.id === requiredInit.id;
  const nextIndex = isRequiredInitAtStart ? 1 : 0;
  const nextSegment = wantedSegments[nextIndex];
  // Media can load while waiting for the required init metadata. Another init
  // segment must wait until the request given to resetForContent has ended.
  if (
    nextSegment === undefined ||
    (nextSegment.segment.isInit && requiredInit !== null)
  ) {
    return [undefined, undefined];
  }
  const following = wantedSegments[nextIndex + 1];
  return [nextSegment, following === undefined ? undefined : following.segment];
}

function isSegmentFinishing(contentInfo: ISegmentQueueContentInfo): boolean {
  const { queuedSegmentRequest, mediaAwaitingInit } = contentInfo;
  return (
    (queuedSegmentRequest !== null && queuedSegmentRequest.fullyLoadedSegmentEmitted) ||
    (mediaAwaitingInit !== null && mediaAwaitingInit.fullyLoadedSegmentEmitted)
  );
}

/**
 * Events sent by the `SegmentQueue`.
 *
 * The key is the event's name and the value the format of the corresponding
 * event's payload.
 */
export interface ISegmentQueueEvent<T> {
  /**
   * Notify that the initialization segment has been fully loaded and parsed.
   *
   * You can now push that segment to its corresponding buffer and use its parsed
   * metadata.
   *
   * Sent for the init segment given to resetForContent or an explicitly queued init.
   * If the init request completes without a chunk, this event is skipped.
   */
  parsedInitSegment: IParsedInitSegmentPayload<T>;
  /**
   * Notify that a media chunk (decodable sub-part of a media segment) has been
   * loaded and parsed.
   *
   * With a configured init segment, media is emitted after the first
   * `parsedInitSegment` event or after init completes without a chunk.
   *
   * It can now be pushed to its corresponding buffer. Note that there might be
   * multiple `IParsedSegmentEvent` for a single segment, if that segment is
   * divided into multiple decodable chunks.
   * A priority restart may repeat earlier chunks before `fullyLoadedSegment`.
   */
  parsedMediaSegment: IParsedSegmentPayload<T>;
  /**
   * Notify that a media or initialization segment's data has been
   * fully-communicated through the corresponding `parsedMediaSegment` or
   * `parsedInitSegment` event(s). This event is sent at most once per request,
   * after the last parsed chunk for that request.
   *
   * Note that this event only indicates that you should now have received all
   * data from that segment. Left processing linked to its request might still
   * be pending and the next request is not yet started. Thus calling e.g.
   * the `stop` or `resetForContent` API at this step might interrupt valuable
   * work.
   *
   * The event indicating that the segment is now fully-processed is
   * `segmentRequestEnded` which should be triggered just after this one.
   *
   * Dispatching a new queue on this event has (voluntarily) tolerant semantics;
   * having that same segment at the top won't load it again, and not having it
   * won't interrupt the request's termination.
   */
  fullyLoadedSegment: ISegment;
  /**
   * Notify that the request for a segment ended with success and that the next
   * request will now start.
   *
   * Unlike `fullyLoadedSegment`, the request is completely done at that
   * point. The segment can be requested again in a later update.
   *
   * Always sent after the `fullyLoadedSegment` event for the same segment.
   */
  segmentRequestEnded: ISegment;
  /**
   * Notify that a media or initialization segment request is retried.
   * This happened most likely because of an HTTP error.
   */
  requestRetry: IRequestRetryPayload;
  /**
   * Sent once the queue is empty and no segment request is pending anymore.
   *
   * Always sent after the `segmentRequestEnded` event for the last loaded
   * segment.
   */
  queueEnded: null;
  /**
   * Notify that a fatal error happened (such as request failures), which has
   * completely stopped the downloading queue.
   *
   * You may still restart the queue after receiving this event.
   */
  error: unknown;
}

/** Payload for a `parsedInitSegment` event. */
export type IParsedInitSegmentPayload<T> = ISegmentParserParsedInitChunk<T> & {
  segment: ISegment;
};
/** Payload for a `parsedMediaSegment` event. */
export type IParsedSegmentPayload<T> = ISegmentParserParsedMediaChunk<T> & {
  segment: ISegment;
};
/** Payload for a `requestRetry` event. */
export interface IRequestRetryPayload {
  segment: ISegment;
  error: IPlayerError;
}

/** Object describing a pending Segment request. */
interface ISegmentRequestObject {
  /** The segment the request is for. */
  segment: ISegment;
  /** The request itself. Can be used to update its priority. */
  request: IPreparedSegmentRequest;
  /** Last set priority of the segment request (lower number = higher priority). */
  priority: number;
  /** Allows to cancel that segment from being requested. */
  canceller: TaskCanceller;
  /** Whether `fullyLoadedSegment` has been emitted for this request. */
  fullyLoadedSegmentEmitted: boolean;
}

/** Context for segments downloaded through the SegmentQueue. */
export interface ISegmentQueueContext {
  /** Adaptation linked to the segments you want to load. */
  adaptation: IAdaptation;
  /** Manifest linked to the segments you want to load. */
  manifest: IManifest;
  /** Period linked to the segments you want to load. */
  period: IPeriod;
  /** Representation linked to the segments you want to load. */
  representation: IRepresentation;
}

interface ISegmentQueueContentInfo {
  /** Context of the Representation that will be loaded through this SegmentQueue. */
  content: ISegmentQueueContext;
  /**
   * Initialization segment that needs to be loaded before communicating media
   * segments.
   */
  initSegment: ISegment | null;
  /**
   * Current queue of segments scheduled for download.
   *
   * Segments whose request are still pending are still in that queue. Segments
   * are only removed from it once their request has succeeded.
   */
  downloadQueue: SharedReference<IQueuedSegment[]>;
  /** Allows to stop listening to queue updates and stop performing requests. */
  currentCanceller: TaskCanceller;
  /**
   * Pending request for the initialization segment.
   * `null` if no request is pending for it.
   */
  initSegmentRequest: ISegmentRequestObject | null;
  /** Whether init delivered all its data and the request has ended. */
  initSegmentLoaded: boolean;
  /**
   * Pending request for the next queued segment.
   * `null` if no request is pending for it.
   */
  queuedSegmentRequest: ISegmentRequestObject | null;
  /**
   * Emit the timescale anounced in the initialization segment once parsed.
   * Emit `undefined` when this is not yet known.
   * Emit `null` when no initialization segment or timescale exists.
   */
  initSegmentInfoRef: SharedReference<number | undefined | null>;

  /**
   * Downloaded media kept until the init metadata needed to parse it arrives.
   * Stays set through deferred parsing to avoid requesting the same segment again.
   */
  mediaAwaitingInit: ISegmentRequestObject | null;
}
