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
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * reset. Used for debugging matters, especially for debug log
   * inspection.
   * @returns {Object} - Indicate all wanted segments, in order.
   *
   * If an initialization segment is needed, list it first. Initialization
   * segments at any other position are ignored.
   *
   * Always update this array through `setValue`: modifying it in place is not
   * supported.
   */
  public resetForContent(
    content: ISegmentQueueContext,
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
      downloadQueue,
      downloadQueueCounter: 0,
      currentCanceller,
      initSegmentRequest: null,
      hasFirstInitRequestEnded: false,
      initTimescale: undefined,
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
        this._requestNextSegments(currentContentInfo);
      },
      { clearSignal: currentCanceller.signal },
    );

    downloadQueue.onUpdate(
      (queue) => {
        if (currentCanceller.isUsed()) {
          return;
        }
        const downloadQueueCounter = ++currentContentInfo.downloadQueueCounter;

        // Defensive check, we only want init segment at the start of the queue
        removeUnneededInitSegments(queue);

        cancelUnwantedRequests(currentContentInfo, queue);
        if (
          currentCanceller.isUsed() ||
          currentContentInfo.downloadQueueCounter !== downloadQueueCounter
        ) {
          return;
        }

        this._requestNextSegments(currentContentInfo);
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
   * Start or reprioritize the next requests.
   * @param {Object} contentInfo
   */
  private _requestNextSegments(contentInfo: ISegmentQueueContentInfo): void {
    const { downloadQueueCounter, currentCanceller } = contentInfo;
    const queue = contentInfo.downloadQueue.getValue();
    const first: IQueuedSegment | undefined = queue[0];
    if (currentCanceller.isUsed() || first === undefined) {
      return;
    }

    if (
      contentInfo.initSegmentRequest !== null &&
      !contentInfo.initSegmentRequest.canceller.isUsed()
    ) {
      const canReuseInitRequest =
        !contentInfo.initSegmentRequest.removedFromQueue &&
        first.segment.isInit &&
        first.segment.id === contentInfo.initSegmentRequest.segment.id;
      if (!canReuseInitRequest) {
        return; // Wait for the pending init request to end.
      }
    }

    let initSegmentInfoRef: SharedReference<number | null | undefined>;
    if (!first.segment.isInit) {
      initSegmentInfoRef = new SharedReference<number | null | undefined>(
        contentInfo.initTimescale ?? null,
      );
    } else {
      const initSegmentRequest =
        contentInfo.initSegmentRequest !== null &&
        !contentInfo.initSegmentRequest.canceller.isUsed()
          ? contentInfo.initSegmentRequest
          : null;
      initSegmentInfoRef =
        initSegmentRequest?.initSegmentInfoRef ??
        new SharedReference<number | null | undefined>(undefined);

      this._startOrUpdateInitRequest(contentInfo, first, initSegmentInfoRef);
      if (
        contentInfo.currentCanceller.isUsed() ||
        contentInfo.downloadQueueCounter !== downloadQueueCounter
      ) {
        return;
      }
      if (queue.length === 0 || queue[0].segment.id !== first.segment.id) {
        return; // init might have already ended / cancelled synchronously.
      }
      if (contentInfo.hasFirstInitRequestEnded) {
        return; // Only the first init can be downloaded in parallel with media.
      }
    }

    const mediaIndex = first.segment.isInit ? 1 : 0;
    const mediaSegment: IQueuedSegment | undefined = queue[mediaIndex];

    if (
      contentInfo.currentMediaTask !== null &&
      !contentInfo.currentMediaTask.request.canceller.isUsed()
    ) {
      const mediaRequest = contentInfo.currentMediaTask.request;
      if (mediaRequest.fullyLoadedSegmentEmitted) {
        return; // The media request is finishing. The queue will continue on completion.
      }
      const canReuseMediaRequest =
        !mediaRequest.removedFromQueue &&
        mediaSegment !== undefined &&
        !mediaSegment.segment.isInit &&
        mediaSegment.segment.id === mediaRequest.segment.id;
      if (!canReuseMediaRequest) {
        return; // Wait for the pending media request to end.
      }
    }
    if (mediaSegment === undefined || mediaSegment.segment.isInit) {
      return;
    }
    const mediaTask = contentInfo.currentMediaTask;
    if (mediaTask?.phase === "await-init" && !mediaTask.request.canceller.isUsed()) {
      return; // The media download has already ended.
    }
    this._startOrUpdateMediaRequest(
      contentInfo,
      mediaSegment,
      queue[mediaIndex + 1]?.segment,
      initSegmentInfoRef,
    );
  }

  /**
   * Start or reprioritize the first wanted media segment request.
   * @param {Object} currentContentInfo
   * @param {Object} nextItem - Media segment to request and its priority.
   * @param {Object | undefined} followingSegment - Following media segment, if any.
   * @param {Object} initSegmentInfoRef - Timescale to use when parsing media.
   */
  private _startOrUpdateMediaRequest(
    currentContentInfo: ISegmentQueueContentInfo,
    nextItem: IQueuedSegment,
    followingSegment: ISegment | undefined,
    initSegmentInfoRef: SharedReference<number | null | undefined>,
  ): void {
    if (currentContentInfo.currentCanceller.isUsed()) {
      return;
    }
    const { currentMediaTask } = currentContentInfo;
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
        followingSegment,
        initSegmentInfoRef,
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
   * Start or reprioritize the initialization segment request.
   * @param {Object} currentContentInfo
   * @param {Object} next - Initialization segment to request and its priority.
   * @param {Object} initSegmentInfoRef - Set when the init request ends or is cancelled.
   */
  private _startOrUpdateInitRequest(
    currentContentInfo: ISegmentQueueContentInfo,
    { segment, priority }: IQueuedSegment,
    initSegmentInfoRef: SharedReference<number | null | undefined>,
  ): void {
    if (currentContentInfo.currentCanceller.isUsed()) {
      return;
    }
    const { initSegmentRequest } = currentContentInfo;
    if (initSegmentRequest === null || initSegmentRequest.canceller.isUsed()) {
      this._startInitSegmentRequest(
        currentContentInfo,
        segment,
        priority,
        initSegmentInfoRef,
      );
    } else if (
      initSegmentRequest.segment.id === segment.id &&
      priority !== initSegmentRequest.priority
    ) {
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
   * @param {Object} initSegmentInfoRef - Timescale to use when parsing media.
   */
  private _startMediaSegmentRequest(
    contentInfo: ISegmentQueueContentInfo,
    startingSegment: IQueuedSegment,
    nextSegment: ISegment | undefined,
    initSegmentInfoRef: SharedReference<number | null | undefined>,
  ): void {
    const { content, currentCanceller } = contentInfo;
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
              this._onSegmentRequestEnded(contentInfo, pendingRequest);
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
      removedFromQueue: false,
    };
    contentInfo.currentMediaTask = { phase: "request", request: pendingRequest };
    request.start();
  }

  /**
   * Remove the completed segment if still in queue, notify listeners and
   * continue to the next request if needed.
   * @param {Object} contentInfo
   * @param {Object} request - Init or media segment request which just ended.
   */
  private _onSegmentRequestEnded(
    contentInfo: ISegmentQueueContentInfo,
    request: ISegmentRequestObject,
  ): void {
    const { segment } = request;
    const { downloadQueue, currentCanceller } = contentInfo;
    if (currentCanceller.isUsed()) {
      return;
    }
    const remaining = downloadQueue.getValue();

    // NOTE: This only works because the first request to "end" is technically
    // here always meant to be the first in the queue as-per our API contract.
    const first: ISegment | undefined = remaining[0]?.segment;
    if (
      !request.removedFromQueue &&
      first !== undefined &&
      first.isInit === segment.isInit &&
      first.id === segment.id
    ) {
      remaining.shift();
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
    this._requestNextSegments(contentInfo);
  }

  /**
   * Request the initialization segment and handle its lifecycle and completion.
   * @param {Object} contentInfo
   * @param {Object} initSegment - Init segment metadata
   * @param {number} priority - The priority with which to download it.
   * @param {Object} initSegmentInfoRef - Reference through which init metadata
   * should be communicated.
   */
  private _startInitSegmentRequest(
    contentInfo: ISegmentQueueContentInfo,
    initSegment: ISegment,
    priority: number,
    initSegmentInfoRef: SharedReference<number | null | undefined>,
  ): void {
    const { content } = contentInfo;
    let initTimescale: number | null | undefined;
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
          contentInfo.initSegmentRequest = null;
          contentInfo.hasFirstInitRequestEnded = true;
          contentInfo.initTimescale = initTimescale ?? undefined;
          this._onSegmentRequestEnded(contentInfo, pendingRequest);
          initSegmentInfoRef.setValue(initTimescale ?? null);
          initSegmentInfoRef.finish();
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
      removedFromQueue: false,
      initSegmentInfoRef,
    };
    contentInfo.initSegmentRequest = pendingRequest;
    request.start();
  }
}

/**
 * Cancel unwanted init and media requests, including deferred media parsing.
 * Let requests that already emitted `fullyLoadedSegment` finish.
 * @param {Object} contentInfo - Content whose requests are being updated.
 * @param {Array.<Object>} queue - Updated queue of wanted segments.
 */
function cancelUnwantedRequests(
  contentInfo: ISegmentQueueContentInfo,
  queue: IQueuedSegment[],
): void {
  const { initSegmentRequest, currentMediaTask, downloadQueueCounter } = contentInfo;
  const firstWanted: IQueuedSegment | undefined = queue[0];
  const keepInitSegment =
    initSegmentRequest !== null &&
    !initSegmentRequest.removedFromQueue &&
    firstWanted !== undefined &&
    firstWanted.segment.isInit &&
    initSegmentRequest.segment.id === firstWanted.segment.id;

  let keepMediaSegment: boolean;
  if (currentMediaTask === null || firstWanted === undefined) {
    keepMediaSegment = false;
  } else if (firstWanted.segment.isInit) {
    const nextWanted: IQueuedSegment | undefined = queue[1];
    keepMediaSegment =
      keepInitSegment &&
      nextWanted !== undefined &&
      currentMediaTask.request.segment.id === nextWanted.segment.id;
  } else {
    keepMediaSegment = currentMediaTask.request.segment.id === firstWanted.segment.id;
  }

  if (currentMediaTask !== null && !keepMediaSegment) {
    currentMediaTask.request.removedFromQueue = true;
    if (!currentMediaTask.request.fullyLoadedSegmentEmitted) {
      // A cancellation callback may complete init and check whether any media remains.
      contentInfo.currentMediaTask = null;
      log.debug("SF", "Cancelling media segment after queue update", {
        type: contentInfo.content.adaptation.type,
        segmentId: currentMediaTask.request.segment.id,
      });
      currentMediaTask.request.canceller.cancel("media segment no longer wanted");
    }
  }

  if (initSegmentRequest === null || keepInitSegment) {
    return;
  }
  if (
    contentInfo.currentCanceller.isUsed() ||
    contentInfo.downloadQueueCounter !== downloadQueueCounter ||
    contentInfo.initSegmentRequest !== initSegmentRequest
  ) {
    return; // Cancelling media changed the queue or completed init.
  }
  initSegmentRequest.removedFromQueue = true;
  if (!initSegmentRequest.fullyLoadedSegmentEmitted) {
    contentInfo.initSegmentRequest = null;
    contentInfo.hasFirstInitRequestEnded = true;
    initSegmentRequest.canceller.cancel("init segment no longer wanted");
    // Release any retained media waiting for this init with the last known timescale.
    initSegmentRequest.initSegmentInfoRef.setValue(contentInfo.initTimescale ?? null);
    initSegmentRequest.initSegmentInfoRef.finish();
  }
}

/**
 * Re-check the invariant: The init segment should be only in first position in
 * the queue.
 *
 * If not respected, clean-up in place the queue and log the invariant violation.
 * @param {Array.<Object>} queue - The whole downloading queue
 */
function removeUnneededInitSegments(queue: IQueuedSegment[]): void {
  for (let i = queue.length - 1; i > 0; i--) {
    if (queue[i].segment.isInit) {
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
   * be pending. Thus calling e.g. the `stop` or `resetForContent` API at this
   * step might interrupt valuable work.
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
   * Sent after the `segmentRequestEnded` event for the last loaded segment.
   * The queue is now empty.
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
  /** Whether the caller has removed this request from the queue since. */
  removedFromQueue: boolean;
}

interface IInitSegmentRequest extends ISegmentRequestObject {
  /**
   * `undefined` until the init request ends or is cancelled.
   * A media request waiting for this init can then parse its chunks with the
   * given timescale (or `null` if unknown).
   */
  initSegmentInfoRef: SharedReference<number | undefined | null>;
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
   * Current queue of segments scheduled for download.
   *
   * Segments whose request are still pending are still in that queue. Segments
   * are only removed from it once their request has succeeded.
   */
  downloadQueue: SharedReference<IQueuedSegment[]>;
  /**
   * Iteration of the `downloadQueue`. Allows e.g. reentrancy checks by checking
   * if the last known iteration is already outdated.
   */
  downloadQueueCounter: number;
  /** Allows to stop listening to queue updates and stop performing requests. */
  currentCanceller: TaskCanceller;
  /**
   * Pending request for the initialization segment.
   * `null` if no request is pending for it.
   */
  initSegmentRequest: IInitSegmentRequest | null;
  /**
   * Set to `true` when the first init request ends or is cancelled.
   * Initially `false`.
   */
  hasFirstInitRequestEnded: boolean;
  /** The current media segment-related task. */
  currentMediaTask:
    | { phase: "request"; request: ISegmentRequestObject }
    | { phase: "await-init"; request: ISegmentRequestObject }
    | null;
  /**
   * Timescale of the last successfully loaded initialization segment.
   * `undefined` if no init segment has been loaded until now or if the
   * last one had no timescale.
   */
  initTimescale: number | undefined;
}
