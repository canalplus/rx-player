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
   * When `true`, the `SegmentQueue` avoids starting new media segment
   * requests. Setting it back to `false` lets them be started again.
   * A media segment request already pending may still complete.
   * Note: this does not affect the downloading of init segment as
   * they are always downloaded, regardless of this property value.
   *
   * This option can be used to temporarly reduce the usage of the
   * network.
   */
  private _isMediaSegmentQueueInterrupted: SharedReference<boolean>;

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
    this._isMediaSegmentQueueInterrupted = isMediaSegmentQueueInterrupted;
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
   * This includes a media segment whose download ended but which is still
   * waiting for the initialization segment to be processed.
   * Returns `null` if no media segment request is pending.
   * @returns {Object | null}
   */
  public getRequestedMediaSegment(): ISegment | null {
    const currentMediaRequest =
      this._currentContentInfo?.currentMediaTask?.request ?? null;
    if (currentMediaRequest === null) {
      return null;
    }
    return currentMediaRequest.canceller.isUsed() ? null : currentMediaRequest.segment;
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
   * segment that is linked to the loaded media segments.
   * A `SegmentQueue` ALWAYS loads and wait for the initialization segment to
   * have been parsed at least once before communicating a media
   * segment, unless if set to `null`. That init segment's metadata might be
   * used to be able to parse media segments.
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * reset. Used for debugging matters, especially for debug log
   * inspection.
   * @returns {Object} - Indicate every wanted media segments, in order.
   *
   * Listed init segment entries will be considered invalid and filtered out,
   * the only exception being the configured init segment if it is the first
   * entry. In that case we will load it with that priority.
   *
   * This is optional: if media is already needed but the init segment has never
   * yet been loaded through the given queue, the init will be loaded and
   * communicated first anyway with the same priority as the initial media
   * segment.
   *
   * Always update this array through `setValue`: modifying it in place is not
   * supported.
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
      currentMediaTask: null,
    };
    this._currentContentInfo = currentContentInfo;

    this._isMediaSegmentQueueInterrupted.onUpdate(
      (val) => {
        if (val || currentCanceller.isUsed()) {
          return;
        }
        const { currentMediaTask } = currentContentInfo;
        if (currentMediaTask !== null && !currentMediaTask.request.canceller.isUsed()) {
          return; // Interruptions only prevent new requests: this one never stopped.
        }
        log.debug("SF", "Media segment can be loaded again, restarting queue.", {
          type: content.adaptation.type,
        });
        this._startOrUpdateMediaRequest(currentContentInfo);
      },
      { clearSignal: currentCanceller.signal },
    );

    /**
     * Associate a count to the last downloadQueue iteration.
     * Allows to cheaply detect when it is outdated.
     */
    let downloadQueueCounter = 0;
    downloadQueue.onUpdate(
      (queue) => {
        if (currentCanceller.isUsed()) {
          return;
        }
        const cnt = ++downloadQueueCounter;
        const isObsolete = () =>
          cnt !== downloadQueueCounter || currentCanceller.isUsed();

        // Defensive check, we only want the announced init segment and we want
        // it at the start of the queue
        removeUnneededInitSegments(queue, currentContentInfo.initSegment);

        cancelUnwantedRequests(currentContentInfo, isObsolete);
        if (isObsolete()) {
          return;
        }

        this._startOrUpdateMediaRequest(currentContentInfo);
        if (!isObsolete()) {
          this._startOrUpdateInitRequest(currentContentInfo);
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

  /**
   * Start or reprioritize the first wanted media segment request.
   * @param {Object} currentContentInfo
   */
  private _startOrUpdateMediaRequest(currentContentInfo: ISegmentQueueContentInfo): void {
    const { currentMediaTask } = currentContentInfo;
    const queue = currentContentInfo.downloadQueue.getValue();
    if (queue.length === 0 || currentContentInfo.currentCanceller.isUsed()) {
      return;
    }

    if (currentContentInfo.initSegmentLoaded) {
      if (queue[0].segment.isInit || currentContentInfo.initSegmentRequest !== null) {
        return; // non-paralellized init
      }
    }

    // The media download is already finished.
    if (currentMediaTask !== null) {
      if (
        currentMediaTask.phase === "await-init" ||
        currentMediaTask.request.fullyLoadedSegmentEmitted
      ) {
        return;
      }
    }
    const mediaIndex = queue[0].segment.isInit ? 1 : 0;
    const nextItem: IQueuedSegment | undefined = queue[mediaIndex];
    if (nextItem === undefined) {
      return;
    }
    const currentRequest = currentMediaTask?.request;
    const type = currentContentInfo.content.adaptation.type;
    if (currentRequest === undefined || currentRequest.canceller.isUsed()) {
      if (this._isMediaSegmentQueueInterrupted.getValue()) {
        log.debug("SF", "Segment fetching postponed due to interruption.");
        return;
      }
      log.debug("SF", "Starting media segment queue.", { type });
      this._startMediaSegmentRequest(
        currentContentInfo,
        nextItem,
        queue[mediaIndex + 1]?.segment,
      );
    } else if (
      currentRequest.segment.id === nextItem.segment.id &&
      currentRequest.priority !== nextItem.priority
    ) {
      log.debug("SF", "Priority of next media segment changed, updating", {
        type,
        prevPriority: currentRequest.priority,
        newPriority: nextItem.priority,
      });
      currentRequest.priority = nextItem.priority;
      currentRequest.request.updatePriority(nextItem.priority);
    }
  }

  /**
   * Start or reprioritize the initialization segment request using the priority
   * of the first wanted segment.
   * @param {Object} currentContentInfo
   */
  private _startOrUpdateInitRequest(currentContentInfo: ISegmentQueueContentInfo): void {
    const { initSegment, initSegmentRequest } = currentContentInfo;
    const queue = currentContentInfo.downloadQueue.getValue();
    if (
      queue.length === 0 ||
      currentContentInfo.currentCanceller.isUsed() ||
      initSegment === null ||
      (initSegmentRequest !== null && initSegmentRequest.fullyLoadedSegmentEmitted)
    ) {
      return;
    }
    const { segment, priority } = queue[0];
    if (initSegmentRequest === null) {
      if (!currentContentInfo.initSegmentLoaded || segment.isInit) {
        this._startInitSegmentRequest(currentContentInfo, initSegment, priority);
      }
    } else if (priority !== initSegmentRequest.priority) {
      initSegmentRequest.priority = priority;
      initSegmentRequest.request.updatePriority(priority);
    }
  }

  /**
   * Request a media segment. If initialization is still pending, defer parsing
   * its chunks.
   * @param {Object} contentInfo
   * @param {Object} startingSegment - Segment to request and its priority.
   * @param {Object | undefined} nextSegment - Following media segment, if any,
   * hint to the segment fetcher.
   */
  private _startMediaSegmentRequest(
    contentInfo: ISegmentQueueContentInfo,
    startingSegment: IQueuedSegment,
    nextSegment: ISegment | undefined,
  ): void {
    const { content, initSegmentInfoRef, currentCanceller } = contentInfo;
    if (currentCanceller.isUsed()) {
      return;
    }
    const canceller = new TaskCanceller(
      "SegmentQueue media segments queue " + content.adaptation.type,
    );
    const unlinkCanceller = canceller.linkToSignal(currentCanceller.signal);

    const { segment, priority } = startingSegment;
    const context = objectAssign({ segment, nextSegment }, content);

    /** If `true`, no work remains for this segment, including parsing. */
    let isTaskComplete = false;

    /** Returns `true` if this segment's work is over or should be cancelled. */
    const isObsolete = (): boolean =>
      isTaskComplete || canceller.isUsed() || currentCanceller.isUsed();

    canceller.signal.register(() => {
      if (contentInfo.currentMediaTask?.request.canceller === canceller) {
        contentInfo.currentMediaTask = null;
      }
      isTaskComplete = true;
    });

    /**
     * Stop the queue on a fatal error.
     * @param {*} error - Error to report.
     * @param {string} failureReason - Reason given to cancellation callbacks.
     */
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
     * `true` while emitting an event for this segment. Fetcher callbacks
     * called from its listeners may emit events out of order.
     */
    let isEmitting = false;

    const request = this._segmentFetcher.prepareRequest(
      context,
      priority,
      {
        onError: (error) => {
          unlinkCanceller();
          stopQueueAndEmitError(error, "request err");
        },
        onRetry: (error: IPlayerError): void => {
          if (isObsolete()) {
            return;
          }
          this.trigger("requestRetry", { segment, error });
        },

        onInterrupted() {
          log.info("SF", "segment request interrupted temporarly.", {
            segmentId: segment.id,
            segmentTime: segment.time,
          });
        },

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
                const parsed = parse(initTimescale ?? undefined);
                if (isObsolete()) {
                  return;
                }
                assert(parsed.segmentType === "media");
                isEmitting = true;
                this.trigger("parsedMediaSegment", objectAssign({}, parsed, { segment }));
                isEmitting = false;
              } catch (error) {
                stopQueueAndEmitError(error, "SegmentQueue media processing failure");
              }
            },
            { clearSignal: canceller.signal },
          );
        },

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

        onComplete: (): void => {
          if (isObsolete()) {
            unlinkCanceller();
            return;
          }
          const task = contentInfo.currentMediaTask;
          if (task?.request !== pendingRequest) {
            canceller.cancel("Obsolete media request ended");
            return;
          }
          if (task.phase === "await-init") {
            return;
          }

          if (!pendingRequest.fullyLoadedSegmentEmitted) {
            contentInfo.currentMediaTask = {
              phase: "await-init",
              request: pendingRequest,
            };
          }
          // NOTE: It runs synchronously if init is already known.
          initSegmentInfoRef.waitUntilDefined(
            () => {
              if (isObsolete()) {
                return;
              }
              contentInfo.currentMediaTask = null;
              unlinkCanceller();
              isTaskComplete = true;
              this._onSegmentRequestEnded(contentInfo, segment);
            },
            { clearSignal: canceller.signal },
          );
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
    contentInfo.currentMediaTask = { phase: "request", request: pendingRequest };
    request.start();
  }

  /**
   * Remove the completed segment if still in queue, notify listeners and
   * continue to the next request if needed.
   * @param {Object} contentInfo
   * @param {Object} segment - Init or media segment whose request just ended.
   */
  private _onSegmentRequestEnded(
    contentInfo: ISegmentQueueContentInfo,
    segment: ISegment,
  ): void {
    const { downloadQueue, currentCanceller } = contentInfo;
    if (currentCanceller.isUsed()) {
      return;
    }
    const remaining = downloadQueue.getValue();
    if (remaining.length > 0) {
      if (segment.isInit) {
        if (remaining[0].segment.isInit) {
          remaining.shift();
        }
      } else {
        const firstMediaIndex = remaining[0].segment.isInit ? 1 : 0;
        const firstMedia: IQueuedSegment | undefined = remaining[firstMediaIndex];
        if (firstMedia !== undefined && firstMedia.segment.id === segment.id) {
          remaining.splice(firstMediaIndex, 1);
        }
      }
    }
    this.trigger("segmentRequestEnded", segment);
    // A listener may have stopped this queue or started the next request.
    if (currentCanceller.isUsed() || contentInfo.currentMediaTask !== null) {
      return;
    }
    if (downloadQueue.getValue().length === 0) {
      if (shouldEmitQueueEnded(contentInfo)) {
        this.trigger("queueEnded", null);
      }
      return;
    }
    this._startOrUpdateMediaRequest(contentInfo);
    if (!currentCanceller.isUsed() && contentInfo.initSegmentRequest !== null) {
      this._startOrUpdateInitRequest(contentInfo);
    }
  }

  /**
   * Request the initialization segment and handle its lifecycle and completion.
   * @param {Object} contentInfo
   * @param {Object} initSegment - Init segment metadata
   * @param {number} priority - The priority with which to download it.
   */
  private _startInitSegmentRequest(
    contentInfo: ISegmentQueueContentInfo,
    initSegment: ISegment,
    priority: number,
  ): void {
    const { content, initSegmentInfoRef } = contentInfo;
    if (contentInfo.currentCanceller.isUsed()) {
      return;
    }

    const canceller = new TaskCanceller(
      "SegmentQueue init segment " + content.adaptation.type,
    );
    const unlinkCanceller = canceller.linkToSignal(contentInfo.currentCanceller.signal);
    const context = objectAssign(
      { segment: initSegment, nextSegment: undefined },
      content,
    );

    let initTimescale: number | null | undefined;

    /** If `true` , the current task has either errored or finished. */
    let hasEnded = false;

    /** Returns `true` if this init request ended or should be cancelled. */
    const isObsolete = (): boolean =>
      hasEnded || canceller.isUsed() || contentInfo.currentCanceller.isUsed();

    /**
     * Stop the queue on a fatal error.
     * @param {*} error - Error to report.
     * @param {string} failureReason - Reason given to cancellation callbacks.
     */
    const stopQueueAndEmitError = (error: unknown, failureReason: string): void => {
      if (isObsolete()) {
        return;
      }
      hasEnded = true;
      const currentContentInfo = this._currentContentInfo;
      this._currentContentInfo = null;
      currentContentInfo?.currentCanceller.cancel(failureReason);
      canceller.cancel(failureReason);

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
          hasEnded = true;
          if (contentInfo.initSegmentRequest !== pendingRequest) {
            return;
          }
          if (initTimescale === undefined) {
            log.warn("SF", "Init request completed without a chunk.");
          }

          // Publish the timescale before `segmentRequestEnded`, so media
          // requested from there parse with this init's metadata.
          initSegmentInfoRef.setValue(initTimescale ?? null);
          if (
            contentInfo.currentCanceller.isUsed() ||
            contentInfo.initSegmentRequest !== pendingRequest
          ) {
            return;
          }
          contentInfo.initSegmentRequest = null;
          contentInfo.initSegmentLoaded = true;
          this._onSegmentRequestEnded(contentInfo, initSegment);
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
            initTimescale = parsed.initTimescale ?? initTimescale ?? null;
            this.trigger(
              "parsedInitSegment",
              objectAssign({}, parsed, { segment: initSegment }),
            );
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
 * Cancel unwanted requests, letting those that emitted `fullyLoadedSegment` finish.
 * @param {Object} contentInfo
 * @param {Function} isObsolete - Whether this update has been superseded.
 */
function cancelUnwantedRequests(
  contentInfo: ISegmentQueueContentInfo,
  isObsolete: () => boolean,
): void {
  const queue = contentInfo.downloadQueue.getValue();
  const first: IQueuedSegment | undefined = queue[0];
  let wantedMedia: IQueuedSegment | undefined;
  if (first !== undefined) {
    if (!first.segment.isInit) {
      wantedMedia = first;
    } else if (!contentInfo.initSegmentLoaded) {
      // Media can load in parallel with the first init
      wantedMedia = queue[1];
    }
  }

  const { currentMediaTask, initSegmentRequest, initSegmentLoaded } = contentInfo;

  // Cancel media first: its cancellation may renew demand for the same init.
  if (
    currentMediaTask !== null &&
    !currentMediaTask.request.fullyLoadedSegmentEmitted &&
    (wantedMedia === undefined ||
      wantedMedia.segment.id !== currentMediaTask.request.segment.id)
  ) {
    contentInfo.currentMediaTask = null;
    log.debug("SF", "Cancelling media segment after queue update", {
      type: contentInfo.content.adaptation.type,
      segmentId: currentMediaTask.request.segment.id,
    });
    currentMediaTask.request.canceller.cancel("media segment no longer wanted");
    if (isObsolete() || contentInfo.initSegmentRequest !== initSegmentRequest) {
      return;
    }
  }

  if (initSegmentRequest === null || initSegmentRequest.fullyLoadedSegmentEmitted) {
    return;
  }
  if (first !== undefined && (first.segment.isInit || !initSegmentLoaded)) {
    return;
  }
  contentInfo.initSegmentRequest = null;
  initSegmentRequest.canceller.cancel("init segment no longer wanted");
}

/**
 * Re-check the invariants linked to init segments that the SegmentQueue expect
 * on the queue:
 * - The init segment should be only in first position
 * - The init segment should be only the one configured
 *
 * If any is not respected, clean-up in place the queue and log the invariant
 * violation.
 * @param {Array.<Object>} queue - The whole downloading queue
 * @param {Object} initSegment - The init segment associated with the content
 * we're loading.
 */
function removeUnneededInitSegments(
  queue: IQueuedSegment[],
  initSegment: ISegment | null,
): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    const { segment } = queue[i];
    if (!segment.isInit) {
      continue;
    }
    if (segment.id !== initSegment?.id) {
      queue.splice(i, 1);
      log.error("SF", "Ignoring wrong init segment in SegmentQueue");
    } else if (i !== 0) {
      queue.splice(i, 1);
      log.error("SF", "Ignoring init segment after the first queue entry");
    }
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
    contentInfo.currentMediaTask === null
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
   * If the init request completes without a chunk, this event is skipped.
   */
  parsedInitSegment: IParsedInitSegmentPayload<T>;
  /**
   * Notify that a media chunk (decodable sub-part of a media segment) has been
   * loaded and parsed.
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
   * point. Segments can be requested again in a later update.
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
  /**
   * Whether `fullyLoadedSegment` has been emitted for this request.
   * If `true`, we've "finished" the request and communicated it, there's no
   * gain in interrupting it, it is either cleaning-up or done.
   */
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
   * segments. `null` if there's none needed for the current Representation.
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
  /**
   * Whether an init segment delivered all its data and the request has ended.
   * Note that the init segment may be fetched multiple times, but only the
   * first one is needed to set it to `true`.
   */
  initSegmentLoaded: boolean;
  /** The current media segment-related task. */
  currentMediaTask:
    | { phase: "request"; request: ISegmentRequestObject }
    | { phase: "await-init"; request: ISegmentRequestObject }
    | null;
  /**
   * Emit the timescale announced in the initialization segment once its request ends.
   * Emit `undefined` when this is not yet known.
   * Emit `null` when no initialization segment or timescale exists.
   */
  initSegmentInfoRef: SharedReference<number | undefined | null>;
}
