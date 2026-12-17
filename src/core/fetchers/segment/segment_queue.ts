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
   * segment that is needed before communicating any media segment.
   * A `SegmentQueue` ALWAYS wait for the initialization segment to have been
   * loaded and parsed at least once before communicating a media segment,
   * unless if set to `null`.
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * reset. Used for debugging matters, especially for debug log
   * inspection.
   * @returns {Object} - Indicate every wanted media segments, in order.
   * Listed init segment entries will be considered invalid and filtered out,
   * the only exception being the configured init segment, if not yet loaded
   * and if as first entry. In that case we will load it with that priority.
   * This is optional: if media is already needed but the init segment is not
   * yet loaded, the init will be loaded and communicated first anyway with the
   * same priority as the initial media segment.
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

    /**
     * Associate a count to the last downloadQueue iteration.
     * Allows to cheaply detect when it is outdated.
     */
    let downloadQueueCounter = 0;
    this.isMediaSegmentQueueInterrupted.onUpdate(
      (val) => {
        if (val || currentCanceller.isUsed()) {
          return;
        } else {
          const { currentMediaTask } = currentContentInfo;
          if (currentMediaTask !== null && !currentMediaTask.request.canceller.isUsed()) {
            // Interruptions only prevent new requests: this one never stopped.
            return;
          }
          const cnt = downloadQueueCounter;
          log.debug("SF", "Media segment can be loaded again, restarting queue.", {
            type: content.adaptation.type,
          });
          this._restartMediaSegmentDownloadingQueue(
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
        if (currentCanceller.isUsed()) {
          return;
        }
        const cnt = ++downloadQueueCounter;
        /** Returns `true` if a nested queue update superseded this one. */
        const hasNewerUpdate = () => cnt !== downloadQueueCounter;

        // Defensive check, we only want the announced init segment at the start
        // of the queue, and only if we haven't loaded it yet.
        removeUnneededInitSegments(queue, currentContentInfo);

        const firstMedia = queue[0]?.segment.isInit ? queue[1] : queue[0];
        this._handleMediaQueueUpdate(currentContentInfo, firstMedia, hasNewerUpdate);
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

  /**
   * Restart the media segment downloading queue if needed according to
   * `nextItem`, or update the current request's priority if sufficient.
   * Note that a task that already emitted `fullyLoadedSegment` is allowed to
   * finish even if the queue changed.
   * @param {Object} currentContentInfo
   * @param {Object | undefined} nextItem - First wanted media segment and its
   * priority, or `undefined` if no media segment is wanted.
   * @param {Function} hasNewerUpdate - Whether a newer queue update superseded
   * this one.
   */
  private _handleMediaQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    nextItem: IQueuedSegment | undefined,
    hasNewerUpdate: () => boolean,
  ): void {
    const { content, currentCanceller, currentMediaTask } = currentContentInfo;
    if (
      currentCanceller.isUsed() ||
      currentMediaTask?.request.fullyLoadedSegmentEmitted === true
    ) {
      return;
    }
    if (currentMediaTask !== null && currentMediaTask.phase === "await-init") {
      if (
        nextItem !== undefined &&
        currentMediaTask.request.segment.id === nextItem.segment.id
      ) {
        return; // already awaiting it
      }
      currentContentInfo.currentMediaTask = null;
      currentMediaTask.request.canceller.cancel("media segment no longer wanted");
      if (hasNewerUpdate() || currentCanceller.isUsed()) {
        return;
      }
    }

    const restartQueue = (queueRestartReason: string) =>
      this._restartMediaSegmentDownloadingQueue(
        currentContentInfo,
        queueRestartReason,
        hasNewerUpdate,
      );
    const currentSegmentRequest = currentContentInfo.currentMediaTask?.request ?? null;
    const type = content.adaptation.type;
    if (nextItem === undefined) {
      if (currentSegmentRequest === null) {
        return; // There's nothing to load but there's already no request pending.
      }
      log.debug("SF", "no more media segment to request. Cancelling queue.", { type });
      restartQueue("media segment queue empty");
    } else if (currentSegmentRequest === null) {
      log.debug("SF", "Starting media segment queue.", { type });
      restartQueue("media segment queue start");
    } else if (currentSegmentRequest.segment.id !== nextItem.segment.id) {
      log.debug("SF", "Next media segment changed, restart", { type });
      restartQueue("next media segment changed");
    } else if (currentSegmentRequest.canceller.isUsed()) {
      log.debug("SF", "Wanted media segment request cancelling, restarting", { type });
      restartQueue("media segment queue segment re-start");
    } else if (currentSegmentRequest.priority !== nextItem.priority) {
      log.debug("SF", "Priority of next media segment changed, updating", {
        type,
        prevPriority: currentSegmentRequest.priority,
        newPriority: nextItem.priority,
      });
      currentSegmentRequest.priority = nextItem.priority;
      currentSegmentRequest.request.updatePriority(nextItem.priority);
    }
  }

  /**
   * Start or reprioritize the initialization segment request using the priority
   * of the first wanted segment. An empty queue leaves the request unchanged.
   * @param {Object} currentContentInfo
   * @param {Array.<Object>} next - Updated queue of wanted segments.
   */
  private _handleInitQueueUpdate(
    currentContentInfo: ISegmentQueueContentInfo,
    next: IQueuedSegment[],
  ): void {
    const { initSegment, initSegmentRequest } = currentContentInfo;
    if (
      currentContentInfo.currentCanceller.isUsed() ||
      currentContentInfo.initSegmentLoaded ||
      initSegment === null ||
      (initSegmentRequest !== null && initSegmentRequest.fullyLoadedSegmentEmitted)
    ) {
      return;
    }
    if (next.length === 0) {
      // NOTE: Init keeps its last priority. Other requests may still have to
      // wait for it even when this queue is empty.
      return;
    }
    const priority = next[0].priority;
    if (initSegmentRequest === null) {
      this._startInitSegmentRequest(currentContentInfo, initSegment, priority);
    } else if (priority !== initSegmentRequest.priority) {
      initSegmentRequest.priority = priority;
      initSegmentRequest.request.updatePriority(priority);
    }
  }

  /**
   * Cancel any pending media request and try to start the first wanted media
   * segment.
   * @param {Object} contentInfo
   * @param {string | undefined} reason - Human-inspectable reason behind the
   * restart. Used for debugging matters, especially for debug log inspection.
   * @param {Function} hasNewerUpdate - Whether this operation was superseded
   * by a newer wanted list.
   */
  private _restartMediaSegmentDownloadingQueue(
    contentInfo: ISegmentQueueContentInfo,
    reason: string | undefined,
    hasNewerUpdate: () => boolean,
  ): void {
    if (
      contentInfo.currentCanceller.isUsed() ||
      contentInfo.currentMediaTask?.request.fullyLoadedSegmentEmitted === true
    ) {
      return;
    }
    const previous = contentInfo.currentMediaTask;
    if (previous !== null) {
      assert(previous.phase === "request");
      previous.request.canceller.cancel(reason ?? "SegmentQueue media restart");
      if (hasNewerUpdate()) {
        return;
      }
      const current = contentInfo.currentMediaTask;
      if (current !== null && current !== previous) {
        return; // defensive reentrancy check failed
      }
    }

    this._requestNextMediaSegment(contentInfo);
  }

  /**
   * Start the first wanted media segment request if fetching is allowed.
   * @param {Object} contentInfo
   */
  private _requestNextMediaSegment(contentInfo: ISegmentQueueContentInfo): void {
    if (contentInfo.currentCanceller.isUsed()) {
      return;
    }
    if (this.isMediaSegmentQueueInterrupted.getValue()) {
      log.debug("SF", "Segment fetching postponed because it cannot stream now.");
      return;
    }
    const wantedSegments = contentInfo.downloadQueue.getValue();
    const firstMediaIndex = wantedSegments[0]?.segment.isInit ? 1 : 0;
    const startingSegment = wantedSegments[firstMediaIndex];
    if (startingSegment === undefined) {
      return;
    }
    this._startMediaSegmentRequest(
      contentInfo,
      startingSegment,
      wantedSegments[firstMediaIndex + 1]?.segment,
    );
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
              this._onMediaSegmentEnded(contentInfo, segment);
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
   * To call once a media segment request task has completed, it handles what
   * follows:
   * - Remove the completed segment if still the first wanted media segment.
   * - emit the right event(s) on task completion
   * - continue to the next request if needed
   * @param {Object} contentInfo
   * @param {Object} segment - Media segment whose download and parsing ended.
   */
  private _onMediaSegmentEnded(
    contentInfo: ISegmentQueueContentInfo,
    segment: ISegment,
  ): void {
    const { downloadQueue, currentCanceller } = contentInfo;
    if (currentCanceller.isUsed()) {
      return;
    }
    const remaining = downloadQueue.getValue();
    const firstMediaIndex = remaining[0]?.segment.isInit ? 1 : 0;
    if (remaining[firstMediaIndex]?.segment.id === segment.id) {
      remaining.splice(firstMediaIndex, 1);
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
    this._requestNextMediaSegment(contentInfo);
    if (!currentCanceller.isUsed() && contentInfo.initSegmentRequest !== null) {
      this._handleInitQueueUpdate(contentInfo, downloadQueue.getValue());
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
            if (wanted[0]?.segment.isInit) {
              wanted.shift();
            }
          }
          this.trigger("segmentRequestEnded", initSegment);
          if (shouldEmitQueueEnded(contentInfo)) {
            this.trigger("queueEnded", null);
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
            // First communicate about parsed init segment, then trigger
            // `initSementInfoRef`, as the latter may lead to `parsedMediaSegment`
            this.trigger(
              "parsedInitSegment",
              objectAssign({}, parsed, { segment: initSegment }),
            );
            if (isObsolete()) {
              return;
            }
            initSegmentInfoRef.setValue(parsed.initTimescale ?? null);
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
 * Re-check the invariants linked to init segments that the SegmentQueue expect
 * on the queue:
 * - The init segment should be only in first position
 * - The init segment should be only the one configured
 * - The init segment should not be re-asked when it has already been fetched
 *
 * If any is not respected, clean-up in place the queue and log the invariant
 * violation.
 * @param {Array.<Object>} queue - The whole downloading queue
 * @param {Object} contentInfo - The `SegmentQueue`'s context for that
 * content.
 */
function removeUnneededInitSegments(
  queue: IQueuedSegment[],
  { initSegment, initSegmentLoaded }: ISegmentQueueContentInfo,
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
    } else if (initSegmentLoaded) {
      queue.splice(i, 1);
      log.warn("SF", "Ignoring init segment, already loaded");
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
   * point. Media can be requested again in a later update. A fully loaded
   * initialization segment will not be requested again until reset.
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
  /** Whether init delivered all its data and the request has ended. */
  initSegmentLoaded: boolean;
  /** The current media segment-related task. */
  currentMediaTask:
    | { phase: "request"; request: ISegmentRequestObject }
    | { phase: "await-init"; request: ISegmentRequestObject }
    | null;
  /**
   * Emit the timescale anounced in the initialization segment once parsed.
   * Emit `undefined` when this is not yet known.
   * Emit `null` when no initialization segment or timescale exists.
   */
  initSegmentInfoRef: SharedReference<number | undefined | null>;
}
