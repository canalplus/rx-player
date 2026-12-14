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

/**
 * Class scheduling segment downloads as a FIFO queue.
 */
export default class SegmentQueue<T> extends EventEmitter<ISegmentQueueEvent<T>> {
  /** Interface used to load segments. */
  private _segmentFetcher: IPrioritizedSegmentFetcher<T>;

  /**
   * Metadata on the content for which segments are currently loaded.
   * `null` if no queue is active.
   */
  private _currentContentInfo: ISegmentQueueContentInfo | null;

  /**
   * Indicates whether the segment queue is inturrupted or if
   * it is authorized to download segment data.
   * Updating this value to `true` should stop the
   * loading of new media data. Updating this value to `false` should
   * restart the downloading queue.
   * Note: this does not affect the downloading of init segment as
   * they are always downloaded, regardless of this property value.
   *
   * This option can be used to temporarly reduce the usage of the
   * network.
   */
  private isMediaSegmentQueueInterrupted: SharedReference<boolean>;

  /**
   * Create a new `SegmentQueue`.
   *
   * @param {Object} segmentFetcher - Interface to facilitate the download of
   * segments.
   * @param {Object} isMediaSegmentQueueInterrupted - Reference to a boolean indicating
   * if the media segment queue is interrupted.
   */
  constructor(
    segmentFetcher: IPrioritizedSegmentFetcher<T>,
    isMediaSegmentQueueInterrupted: SharedReference<boolean>,
  ) {
    super();
    this._segmentFetcher = segmentFetcher;
    this._currentContentInfo = null;
    this.isMediaSegmentQueueInterrupted = isMediaSegmentQueueInterrupted;
  }

  /**
   * Returns the initialization segment currently being requested.
   * Returns `null` if no initialization segment request is pending.
   * @returns {Object | null}
   */
  public getRequestedInitSegment(): ISegment | null {
    return this._currentContentInfo?.initSegmentRequest?.segment ?? null;
  }

  /**
   * Returns the media segment currently being requested.
   * Returns `null` if no media segment request is pending.
   * @returns {Object | null}
   */
  public getRequestedMediaSegment(): ISegment | null {
    return this._currentContentInfo?.mediaSegmentRequest?.segment ?? null;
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
   * @returns {Object} - `SharedReference` on which the queue of segment for
   * that content can be communicated and updated. See type for more
   * information.
   */
  public resetForContent(
    content: ISegmentQueueContext,
    initSegment: ISegment | null,
    reason: string | undefined,
  ): SharedReference<ISegmentQueueItem> {
    this._currentContentInfo?.currentCanceller.cancel(reason ?? "SegmentQueue reset");
    const downloadQueue = new SharedReference<ISegmentQueueItem>({
      initSegmentPriority: null,
      segmentQueue: [],
    });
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
      mediaSegmentRequest: null,
      mediaAwaitingInit: null,
    };
    this._currentContentInfo = currentContentInfo;

    this.isMediaSegmentQueueInterrupted.onUpdate(
      (val) => {
        if (!val) {
          log.debug("SF", "Media segment can be loaded again, restarting queue.", {
            type: content.adaptation.type,
          });
          this._restartMediaSegmentDownloadingQueue(currentContentInfo, "interrupt end");
        }
      },
      { clearSignal: currentCanceller.signal },
    );

    let queueVersion = 0;
    downloadQueue.onUpdate(
      (queue) => {
        const version = ++queueVersion;
        const hasNewerUpdate = () => version !== queueVersion;
        this._handleMediaQueueUpdate(currentContentInfo, queue, hasNewerUpdate);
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
    const contentInfo = this._currentContentInfo;
    this._currentContentInfo = null;
    contentInfo?.currentCanceller.cancel(reason ?? "SegmentQueue stop");
  }

  private _handleMediaQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    queue: ISegmentQueueItem,
    hasNewerUpdate: () => boolean,
  ): void {
    const { content, currentCanceller, mediaAwaitingInit } = currentContentInfo;
    if (isMediaSegmentFinishing(currentContentInfo)) {
      return;
    }
    const { segmentQueue } = queue;

    if (mediaAwaitingInit !== null) {
      if (mediaAwaitingInit.segment.id === segmentQueue[0]?.segment.id) {
        // This is an invariant check: if the now most wanted segment is already
        // loaded and waiting, we don't want any media request
        if (currentContentInfo.mediaSegmentRequest !== null) {
          currentContentInfo.mediaSegmentRequest.canceller.cancel(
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
        if (segmentQueue.length === 0) {
          this.trigger("emptyQueue", null);
          return;
        }
      }
    }

    const currentSegmentRequest = currentContentInfo.mediaSegmentRequest;
    if (segmentQueue.length === 0) {
      if (currentSegmentRequest === null) {
        // There's nothing to load but there's already no request pending.
        return;
      }
      log.debug("SF", "no more media segment to request. Cancelling queue.", {
        type: content.adaptation.type,
      });
      this._restartMediaSegmentDownloadingQueue(
        currentContentInfo,
        "media segment queue empty",
      );
      return;
    } else if (currentSegmentRequest === null) {
      // There's no request although there are needed segments: start requests
      log.debug("SF", "Media segments now need to be requested. Starting queue.", {
        type: content.adaptation.type,
        queueLength: segmentQueue.length,
      });
      this._restartMediaSegmentDownloadingQueue(
        currentContentInfo,
        "media segment queue start",
      );
      return;
    } else {
      const nextItem = segmentQueue[0];
      if (currentSegmentRequest.segment.id !== nextItem.segment.id) {
        // The most important request if for another segment, request it
        log.debug("SF", "Next media segment changed, cancelling previous", {
          type: content.adaptation.type,
        });
        this._restartMediaSegmentDownloadingQueue(
          currentContentInfo,
          "next media segment changed",
        );
        return;
      }
      if (currentSegmentRequest.priority !== nextItem.priority) {
        // The priority of the most important request has changed, update it
        log.debug("SF", "Priority of next media segment changed, updating", {
          type: content.adaptation.type,
          prevPriority: currentSegmentRequest.priority,
          newPriority: nextItem.priority,
        });
        currentSegmentRequest.priority = nextItem.priority;
        currentSegmentRequest.request.updatePriority(nextItem.priority);
      }
      return;
    }
  }

  private _handleInitQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    next: ISegmentQueueItem,
  ): void {
    const { content, initSegmentRequest } = currentContentInfo;
    if (initSegmentRequest?.finishedLoadingData === true) {
      return;
    }
    if (next.initSegmentPriority !== null && initSegmentRequest !== null) {
      if (next.initSegmentPriority !== initSegmentRequest.priority) {
        initSegmentRequest.priority = next.initSegmentPriority;
        initSegmentRequest.request.updatePriority(next.initSegmentPriority);
      }
      return;
    } else if (initSegmentRequest === null && next.initSegmentPriority === null) {
      return;
    }
    if (next.initSegmentPriority === null) {
      log.debug("SF", "no more init segment to request. Cancelling queue.", {
        type: content.adaptation.type,
      });
    }
    this._restartInitSegmentDownloadingQueue(
      currentContentInfo,
      next.initSegmentPriority,
      "init segment queue empty",
    );
  }

  /**
   * Internal logic performing media segment requests.
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * restart. Used for debugging matters, especially for debug log
   * inspection.
   */
  private _restartMediaSegmentDownloadingQueue(
    contentInfo: ISegmentQueueContentInfo,
    reason: string | undefined,
  ): void {
    if (isMediaSegmentFinishing(contentInfo)) {
      return;
    }
    const previous = contentInfo.mediaSegmentRequest;
    if (previous !== null) {
      previous.canceller.cancel(reason ?? "SegmentQueue media restart");
      // A cancellation callback may have already started the next request.
      const current = contentInfo.mediaSegmentRequest;
      if (current !== null && current !== previous) {
        return;
      }
    }

    const { downloadQueue, content, initSegmentInfoRef, currentCanceller } = contentInfo;

    const recursivelyRequestSegments = (): void => {
      if (this.isMediaSegmentQueueInterrupted.getValue()) {
        log.debug("SF", "Segment fetching postponed because it cannot stream now.");
        return;
      }
      const { segmentQueue } = downloadQueue.getValue();
      const startingSegment = segmentQueue[0];
      if (currentCanceller !== null && currentCanceller.isUsed()) {
        contentInfo.mediaSegmentRequest = null;
        return;
      }
      if (startingSegment === undefined) {
        contentInfo.mediaSegmentRequest = null;
        this.trigger("emptyQueue", null);
        return;
      }
      if (contentInfo.mediaAwaitingInit?.segment.id === startingSegment.segment.id) {
        return;
      }
      const canceller = new TaskCanceller(
        "SegmentQueue media segments queue " + content.adaptation.type,
      );
      const unlinkCanceller =
        currentCanceller === null
          ? noop
          : canceller.linkToSignal(currentCanceller.signal);

      const { segment, priority } = startingSegment;
      const context = objectAssign(
        { segment, nextSegment: segmentQueue[1]?.segment },
        content,
      );

      /** If `true`, no work remains for this segment, including parsing. */
      let isTaskComplete = false;

      /**
       * If true, we're currently waiting for the initialization segment to be
       * parsed before parsing a received chunk.
       */
      let isWaitingOnInitSegment = false;

      canceller.signal.register(() => {
        if (contentInfo.mediaSegmentRequest?.canceller === canceller) {
          contentInfo.mediaSegmentRequest = null;
        }
        if (contentInfo.mediaAwaitingInit?.canceller === canceller) {
          contentInfo.mediaAwaitingInit = null;
        }
        isTaskComplete = true;
        isWaitingOnInitSegment = false;
      });

      const stopQueueAndEmitError = (error: unknown, failureReason: string): void => {
        if (isTaskComplete || canceller.isUsed()) {
          return;
        }
        isTaskComplete = true;
        this.stop(failureReason);
        // A completed load may still have callbacks waiting for init metadata.
        canceller.cancel(failureReason);
        this.trigger("error", error);
      };

      const emitChunk = (
        parsed: ISegmentParserParsedInitChunk<T> | ISegmentParserParsedMediaChunk<T>,
      ): void => {
        assert(parsed.segmentType === "media", "Should have loaded a media segment.");
        this.trigger("parsedMediaSegment", objectAssign({}, parsed, { segment }));
      };

      const continueToNextSegment = (): void => {
        const wantedSegments = downloadQueue.getValue().segmentQueue;
        if (wantedSegments.length > 0 && wantedSegments[0].segment.id === segment.id) {
          wantedSegments.shift();
        }
        isTaskComplete = true;
        this.trigger("segmentRequestEnded", segment);
        // A listener may have stopped this queue or started the next request.
        if (currentCanceller.isUsed() || contentInfo.mediaSegmentRequest !== null) {
          return;
        }
        if (downloadQueue.getValue().segmentQueue.length === 0) {
          this.trigger("emptyQueue", null);
          return;
        }
        recursivelyRequestSegments();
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
            if (isTaskComplete || canceller.isUsed()) {
              return;
            }
            const initTimescale = initSegmentInfoRef.getValue();
            if (initTimescale !== undefined) {
              try {
                const parsed = parse(initTimescale ?? undefined);
                if (isTaskComplete || canceller.isUsed()) {
                  return;
                }
                emitChunk(parsed);
              } catch (error) {
                // XXX TODO: This condition is complex... Is it needed here?
                if (
                  this._currentContentInfo !== contentInfo ||
                  (isWaitingOnInitSegment &&
                    downloadQueue.getValue().segmentQueue[0]?.segment.id !== segment.id)
                ) {
                  canceller.cancel("SegmentQueue obsolete media segment");
                } else {
                  stopQueueAndEmitError(error, "SegmentQueue media processing failure");
                }
              }
            } else {
              isWaitingOnInitSegment = true;

              // We could also technically call `waitUntilDefined` in both cases,
              // but I found it globally clearer to segregate the two cases,
              // especially to always have a meaningful `isWaitingOnInitSegment`
              // boolean which is a very important variable.
              // XXX TODO: Still makes sense to "segregate"?
              initSegmentInfoRef.waitUntilDefined(
                (actualTimescale) => {
                  // Init can arrive from a cancellation callback, before the
                  // signal has finished removing these deferred listeners.
                  if (isTaskComplete || canceller.isUsed()) {
                    return;
                  }
                  try {
                    const parsed = parse(actualTimescale ?? undefined);
                    if (isTaskComplete || canceller.isUsed()) {
                      return;
                    }
                    emitChunk(parsed);
                  } catch (error) {
                    // XXX TODO: This condition is complex... Is it needed here?
                    if (
                      this._currentContentInfo !== contentInfo ||
                      (isWaitingOnInitSegment &&
                        downloadQueue.getValue().segmentQueue[0]?.segment.id !==
                          segment.id)
                    ) {
                      canceller.cancel("SegmentQueue obsolete media segment");
                    } else {
                      stopQueueAndEmitError(
                        error,
                        "SegmentQueue media processing failure",
                      );
                    }
                  }
                },
                { clearSignal: canceller.signal },
              );
            }
          },

          /** Callback called after all chunks have been sent. */
          onAllChunksReceived: (): void => {
            if (isTaskComplete) {
              return;
            }
            if (!isWaitingOnInitSegment) {
              pendingRequest.finishedLoadingData = true;
              this.trigger("fullyLoadedSegment", segment);
            } else {
              initSegmentInfoRef.waitUntilDefined(
                () => {
                  if (canceller.isUsed()) {
                    return;
                  }
                  isWaitingOnInitSegment = false;
                  pendingRequest.finishedLoadingData = true;
                  this.trigger("fullyLoadedSegment", segment);
                },
                { clearSignal: canceller.signal },
              );
            }
          },

          /**
           * Callback called right after the request ended but before the next
           * requests are scheduled. It is used to schedule the next segment.
           */
          beforeEnded: (): void => {
            if (isTaskComplete || canceller.isUsed()) {
              unlinkCanceller();
              return;
            }
            if (contentInfo.mediaSegmentRequest !== pendingRequest) {
              // XXX TODO: why is this second check needed? Security?
              if (contentInfo.mediaAwaitingInit?.canceller !== canceller) {
                // XXX TODO: The message is false? The cancelled one is obsolete, not the ended?
                canceller.cancel("Obsolete media request ended");
              }
              return;
            }
            contentInfo.mediaSegmentRequest = null;

            if (isWaitingOnInitSegment) {
              contentInfo.mediaAwaitingInit = pendingRequest;
              // The download is over, but stop/reset must still cancel deferred
              // parsing. Keep the link only until that work finishes.
              initSegmentInfoRef.waitUntilDefined(
                () => {
                  if (canceller.isUsed()) {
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
        finishedLoadingData: false,
      };
      contentInfo.mediaSegmentRequest = pendingRequest;
      request.start();
    };
    recursivelyRequestSegments();
  }

  /**
   * Internal logic performing initialization segment requests.
   * @param {Object} contentInfo
   * @param {number|null} initSegmentPriority
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * dispose. Used for debugging matters, especially for debug log
   * inspection.
   */
  private _restartInitSegmentDownloadingQueue(
    contentInfo: ISegmentQueueContentInfo,
    initSegmentPriority: number | null,
    reason: string | undefined,
  ): void {
    const { content, initSegmentInfoRef, initSegment } = contentInfo;

    if (contentInfo.initSegmentRequest !== null) {
      const previous = contentInfo.initSegmentRequest;
      contentInfo.initSegmentRequest = null;
      previous.canceller.cancel(reason ?? "SegmentQueue init restart");
    }
    if (initSegment === null || initSegmentPriority === null) {
      return;
    }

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

    const stopQueueAndEmitError = (error: unknown, failureReason: string): void => {
      if (hasEnded || canceller.isUsed()) {
        return;
      }
      hasEnded = true;
      this.stop(failureReason);
      this.trigger("error", error);
    };

    const request = this._segmentFetcher.prepareRequest(
      context,
      initSegmentPriority,
      {
        onError: (error) => {
          unlinkCanceller();
          stopQueueAndEmitError(error, "request err");
        },
        onRetry: (err: IPlayerError): void => {
          this.trigger("requestRetry", { segment: initSegment, error: err });
        },
        onInterrupted: () => {
          log.info("SF", "init segment request interrupted temporarly.", {
            segmentId: initSegment.id,
          });
        },
        beforeEnded: () => {
          unlinkCanceller();
          if (hasEnded || canceller.isUsed()) {
            return;
          }
          if (contentInfo.initSegmentRequest !== pendingRequest) {
            hasEnded = true;
            return;
          }
          contentInfo.initSegmentRequest = null;
          hasEnded = true;
          this.trigger("segmentRequestEnded", initSegment);
        },
        onChunk: (parse): void => {
          if (hasEnded || canceller.isUsed()) {
            return;
          }
          try {
            const parsed = parse(undefined);
            if (hasEnded || canceller.isUsed()) {
              return;
            }
            assert(parsed.segmentType === "init", "Should have loaded an init segment.");
            this.trigger(
              "parsedInitSegment",
              objectAssign({}, parsed, { segment: initSegment }),
            );
            if (parsed.segmentType === "init") {
              initSegmentInfoRef.setValue(parsed.initTimescale ?? null);
            }
          } catch (error) {
            stopQueueAndEmitError(error, "SegmentQueue init processing failure");
          }
        },
        onAllChunksReceived: (): void => {
          if (!hasEnded && !canceller.isUsed()) {
            pendingRequest.finishedLoadingData = true;
            this.trigger("fullyLoadedSegment", initSegment);
          }
        },
      },
      canceller.signal,
    );

    const pendingRequest = {
      segment: initSegment,
      priority: initSegmentPriority,
      request,
      canceller,
      finishedLoadingData: false,
    };
    contentInfo.initSegmentRequest = pendingRequest;
    request.start();
  }
}

function isMediaSegmentFinishing(contentInfo: ISegmentQueueContentInfo): boolean {
  return (
    contentInfo.mediaSegmentRequest?.finishedLoadingData === true ||
    contentInfo.mediaAwaitingInit?.finishedLoadingData === true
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
   * Only sent if an initialization segment exists (when the `initSegment` option
   * has been set).
   * In that case, an `IParsedInitSegmentEvent` will always be sent before any
   * `IParsedSegmentEvent` event is sent.
   */
  parsedInitSegment: IParsedInitSegmentPayload<T>;
  /**
   * Notify that a media chunk (decodable sub-part of a media segment) has been
   * loaded and parsed.
   *
   * If an initialization segment exists (when the `initSegment` option has
   * been set), an `IParsedSegmentEvent` will always be sent AFTER the
   * `IParsedInitSegmentEvent` event.
   *
   * It can now be pushed to its corresponding buffer. Note that there might be
   * multiple `IParsedSegmentEvent` for a single segment, if that segment is
   * divided into multiple decodable chunks.
   * You will know that all `IParsedSegmentEvent` have been loaded for a given
   * segment once you received the corresponding event.
   */
  parsedMediaSegment: IParsedSegmentPayload<T>;
  /**
   * Notify that a media or initialization segment's data has been
   * fully-communicated through the corresponding `parsedMediaSegment` or
   * parsedInitSegment` event(s).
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
   *
   * Also note that under some rare priority-reordering situation, the same
   * segment might be reloaded again from scratch by the `SegmentQueue` even if
   * it already sent that event, in which case, the usual events (including this
   * one) will also be sent again.
   */
  fullyLoadedSegment: ISegment;
  /**
   * Notify that the request for a segment ended with success and that the next
   * request will now start.
   *
   * Unlike `fullyLoadedSegment`, the request is completely done at that
   * point: if the next communicated queue continue to provide it, we'll
   * consider that it needs to be loaded again.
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
   * Notify that the media segment queue is now empty.
   * This can be used to re-check if any segment are now needed.
   */
  emptyQueue: null;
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

/**
 * Structure of the object that has to be emitted through the `SegmentQueue`
 * shared reference, to signal which segments are currently needed.
 */
export interface ISegmentQueueItem {
  /**
   * Only has an effect if `initSegment` was set on `resetForContent`.
   *
   * Indicates the priority with which to load that segment currently,
   * or `null` if you don't want to load it right now.
   *
   * If re-communicated after the `segmentRequestEnded` event has already been
   * triggered for the initialization segment, it will be loaded again.
   *
   * TODO: Maybe this could be even further simplified? E.g. imply it's only
   * load-able once through a smart API / a smart name  making the priority
   * about the content instead?
   */
  initSegmentPriority: number | null;

  /**
   * Queue of media segments you need to load.
   *
   * Dispatching a new queue can cancel a request in progress if the head of
   * the new queue points to another segment or if the queue is now empty.
   *
   * While a queue is active, each segment will be loaded in order until its
   * corresponding `segmentRequestEnded` event. Look at event documentation
   * to know how to process requested segments.
   */
  segmentQueue: IQueuedSegment[];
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
  finishedLoadingData: boolean;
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
  downloadQueue: SharedReference<ISegmentQueueItem>;
  /** Allows to stop listening to queue updates and stop performing requests. */
  currentCanceller: TaskCanceller;
  /**
   * Pending request for the initialization segment.
   * `null` if no request is pending for it.
   */
  initSegmentRequest: ISegmentRequestObject | null;
  /**
   * Pending request for a media (i.e. non-initialization) segment.
   * `null` if no request is pending for it.
   */
  mediaSegmentRequest: ISegmentRequestObject | null;
  /**
   * Emit the timescale anounced in the initialization segment once parsed.
   * Emit `undefined` when this is not yet known.
   * Emit `null` when no initialization segment or timescale exists.
   */
  initSegmentInfoRef: SharedReference<number | undefined | null>;

  /**
   * Downloaded media retained for the current head until init metadata arrives.
   * Stays set through deferred parsing to avoid requesting the same head again.
   */
  mediaAwaitingInit: ISegmentRequestObject | null;
}
