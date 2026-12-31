import config from "../../../config.ts";
import { formatError } from "../../../errors/index.ts";
import log from "../../../log.ts";
import type { IRepresentation } from "../../../manifest/index.ts";
import type { IReadOnlyPlaybackObserver } from "../../../playback_observer/index.ts";
import arrayIncludes from "../../../utils/array_includes.ts";
import { assertUnreachable } from "../../../utils/assert.ts";
import cancellableSleep from "../../../utils/cancellable_sleep.ts";
import noop from "../../../utils/noop.ts";
import objectAssign from "../../../utils/object_assign.ts";
import queueMicrotask from "../../../utils/queue_microtask.ts";
import type { IReadOnlySharedReference } from "../../../utils/reference.ts";
import SharedReference, { createMappedReference } from "../../../utils/reference.ts";
import type { CancellationSignal } from "../../../utils/task_canceller.ts";
import TaskCanceller from "../../../utils/task_canceller.ts";
import type { SegmentSink } from "../../segment_sinks/index.ts";
import type {
  IRepresentationsChoice,
  IRepresentationStreamCallbacks,
  ITerminationOrder,
} from "../representation/index.ts";
import RepresentationStream from "../representation/index.ts";
import getRepresentationsSwitchingStrategy from "./get_representations_switch_strategy.ts";
import type {
  IAdaptationStreamArguments,
  IAdaptationStreamCallbacks,
  IAdaptationStreamPlaybackObservation,
} from "./types.ts";

/**
 * When the buffer is full, we progressively limit how many seconds of
 * media we load in advance to try to fit in the available memory.
 * If the buffer still fills up with this limit, we give up.
 */
const MINIMUM_BUFFER_GOAL_LIMIT = 2;

/** Each time the buffer is full, we try buffering 30% less data in advance. */
const BUFFER_GOAL_REDUCTION_FACTOR = 0.7;

/**
 * When the buffer is full and the application set `wantedBufferAhead` to
 * `Infinity`, we need a finite buffer goal to start reducing it. We chose
 * an arbitrarily high value of 5 minutes, expressed here in seconds.
 */
const INFINITE_BUFFER_GOAL_FALLBACK = 5 * 60;

/**
 * Create new `AdaptationStream` whose task will be to download the media data
 * for a given Adaptation (i.e. "track").
 *
 * It will rely on the IRepresentationEstimator to choose at any time the
 * best Representation for this Adaptation and then run the logic to download
 * and push the corresponding segments in the SegmentSink.
 *
 * @param {Object} args - Various arguments allowing the `AdaptationStream` to
 * determine which Representation to choose and which segments to load from it.
 * You can check the corresponding type for more information.
 * @param {Object} callbacks - The `AdaptationStream` relies on a system of
 * callbacks that it will call on various events.
 *
 * Depending on the event, the caller may be supposed to perform actions to
 * react upon some of them.
 *
 * This approach is taken instead of a more classical EventEmitter pattern to:
 *   - Allow callbacks to be called synchronously after the
 *     `AdaptationStream` is called.
 *   - Simplify bubbling events up, by just passing through callbacks
 *   - Force the caller to explicitely handle or not the different events.
 *
 * Callbacks may start being called immediately after the `AdaptationStream`
 * call and may be called until either the `parentCancelSignal` argument is
 * triggered, or until the `error` callback is called, whichever comes first.
 * @param {Object} parentCancelSignal - `CancellationSignal` allowing, when
 * triggered, to immediately stop all operations the `AdaptationStream` is
 * doing.
 */
export default function AdaptationStream(
  {
    playbackObserver,
    content,
    options,
    representationEstimator,
    segmentSink,
    segmentQueueCreator,
    wantedBufferAhead,
    maxVideoBufferSize,
  }: IAdaptationStreamArguments,
  callbacks: IAdaptationStreamCallbacks,
  parentCancelSignal: CancellationSignal,
): void {
  const { manifest, period, adaptation } = content;

  /** Allows to cancel everything the `AdaptationStream` is doing. */
  const adapStreamCanceller = new TaskCanceller("AdaptationStream " + adaptation.type);
  adapStreamCanceller.linkToSignal(parentCancelSignal);

  /**
   * When the browser throws a `QuotaExceededError`, we limit how many seconds
   * we load in advance for the corresponding Representation:
   * https://developers.google.com/web/updates/2017/10/quotaexceedederror
   *
   * We keep that limit in seconds so that if the application later asks for
   * less through `wantedBufferAhead`, we don't reduce that value further.
   */
  const maximumBufferGoalMap: Map<string, number> = new Map();

  /**
   * Emit the currently chosen `Representation`.
   * `null` if no Representation is chosen for now.
   */
  const currentRepresentation = new SharedReference<IRepresentation | null>(
    null,
    adapStreamCanceller.signal,
  );

  /** Stores the last emitted bitrate. */
  let previouslyEmittedBitrate: number | undefined;

  const initialRepIds = content.representations.getValue().representationIds;
  const initialRepresentations = getRepresentationList(
    content.adaptation.representations,
    initialRepIds,
  );

  /** Emit the list of Representation for the adaptive logic. */
  const representationsList = new SharedReference(
    initialRepresentations,
    adapStreamCanceller.signal,
  );

  // Start-up Adaptive logic
  const { estimates: estimateRef, callbacks: abrCallbacks } = representationEstimator(
    { manifest, period, adaptation },
    currentRepresentation,
    representationsList,
    playbackObserver,
    adapStreamCanceller.signal,
  );

  const isMediaSegmentQueueInterrupted = new SharedReference<boolean>(false);
  /** Update the `canLoad` ref on observation update */
  playbackObserver.listen(
    (observation) => {
      const observationCanStream = observation.canStream ?? true;
      if (isMediaSegmentQueueInterrupted.getValue() === observationCanStream) {
        log.debug(
          "Stream",
          "isMediaSegmentQueueInterrupted updated to",
          !observationCanStream,
        );
        isMediaSegmentQueueInterrupted.setValue(!observationCanStream);
      }
    },
    { clearSignal: adapStreamCanceller.signal },
  );

  /** Allows a `RepresentationStream` to easily fetch media segments. */
  const segmentQueue = segmentQueueCreator.createSegmentQueue(
    adaptation.type,
    /* eslint-disable @typescript-eslint/unbound-method */
    {
      onRequestBegin: abrCallbacks.requestBegin,
      onRequestEnd: abrCallbacks.requestEnd,
      onProgress: abrCallbacks.requestProgress,
      onMetrics: abrCallbacks.metrics,
    },
    isMediaSegmentQueueInterrupted,
  );
  /* eslint-enable @typescript-eslint/unbound-method */

  /** Used to determine when "fast-switching" is possible. */
  const fastSwitchThreshold = new SharedReference<number | undefined>(0);

  estimateRef.onUpdate(
    ({ bitrate, knownStableBitrate }) => {
      if (options.enableFastSwitching) {
        fastSwitchThreshold.setValueIfChanged(knownStableBitrate);
      }
      if (bitrate === undefined || bitrate === previouslyEmittedBitrate) {
        return;
      }
      previouslyEmittedBitrate = bitrate;
      log.debug("Stream", `new ${adaptation.type} bitrate estimate received from ABR`, {
        bitrate,
      });
      callbacks.bitrateEstimateChange({ type: adaptation.type, bitrate });
    },
    { emitCurrentValue: true, clearSignal: adapStreamCanceller.signal },
  );

  /**
   * When triggered, cancel all `RepresentationStream`s currently created.
   * Set to `undefined` initially.
   */
  let cancelCurrentStreams: TaskCanceller | undefined;

  // Each time the list of wanted Representations changes, we restart the logic
  content.representations.onUpdate(
    (val) => {
      if (cancelCurrentStreams !== undefined) {
        cancelCurrentStreams.cancel("locked representations changed");
      }
      const newRepIds = content.representations.getValue().representationIds;

      // NOTE: We expect that the rest of the RxPlayer code is already handling
      // cases where the list of playable `Representation` changes:
      // decipherability updates, "`Representation` avoidance" etc.
      const newRepresentations = getRepresentationList(
        content.adaptation.representations,
        newRepIds,
      );
      representationsList.setValueIfChanged(newRepresentations);
      const currentStreamCanceller = new TaskCanceller(
        "AdaptationStream: RepresentationStream Group " + adaptation.type,
      );
      cancelCurrentStreams = currentStreamCanceller;
      currentStreamCanceller.linkToSignal(adapStreamCanceller.signal);
      onRepresentationsChoiceChange(val, currentStreamCanceller.signal).catch((err) => {
        if (currentStreamCanceller.isUsed() && TaskCanceller.isCancellationError(err)) {
          return;
        }
        adapStreamCanceller.cancel("RepresentationStream err");
        callbacks.error(err);
      });
    },
    { clearSignal: adapStreamCanceller.signal, emitCurrentValue: true },
  );

  return;

  /**
   * Function called each time the list of wanted Representations is updated.
   *
   * Returns a Promise to profit from async/await syntax. The Promise resolution
   * does not indicate anything. The Promise may reject however, either on some
   * error or on some cancellation.
   * @param {Object} choice - The last Representations choice that has been
   * made.
   * @param {Object} repsChoiceCancelSignal - `CancellationSignal` allowing to
   * cancel everything this function is doing and free all related resources.
   */
  async function onRepresentationsChoiceChange(
    choice: IRepresentationsChoice,
    repsChoiceCancelSignal: CancellationSignal,
  ): Promise<void> {
    // First check if we should perform any action regarding what was previously
    // in the buffer
    const switchStrat = getRepresentationsSwitchingStrategy(
      period,
      adaptation,
      choice,
      segmentSink,
      playbackObserver,
    );

    switch (switchStrat.type) {
      case "continue":
        break; // nothing to do
      case "needs-reload": // Just ask to reload
        // We begin by scheduling a micro-task to reduce the possibility of race
        // conditions where the inner logic would be called synchronously before
        // the next observation (which may reflect very different playback conditions)
        // is actually received.
        return queueMicrotask(() => {
          playbackObserver.listen(
            () => {
              if (repsChoiceCancelSignal.isCancelled()) {
                return;
              }
              const { DELTA_POSITION_AFTER_RELOAD } = config.getCurrent();
              const timeOffset = DELTA_POSITION_AFTER_RELOAD.bitrateSwitch;
              return callbacks.waitingMediaSourceReload({
                bufferType: adaptation.type,
                period,
                timeOffset,
                stayInPeriod: true,
              });
            },
            { includeLastObservation: true, clearSignal: repsChoiceCancelSignal },
          );
        });

      case "flush-buffer": // Clean + flush
      case "clean-buffer": // Just clean
        for (const range of switchStrat.value) {
          await segmentSink.removeBuffer(range.start, range.end);
          if (repsChoiceCancelSignal.isCancelled()) {
            return;
          }
        }
        if (switchStrat.type === "flush-buffer") {
          callbacks.needsBufferFlush();
          if (repsChoiceCancelSignal.isCancelled()) {
            return;
          }
        }
        break;
      default: // Should be impossible
        assertUnreachable(switchStrat);
    }

    recursivelyCreateRepresentationStreams(repsChoiceCancelSignal);
  }

  /**
   * Create `RepresentationStream`s starting with the Representation of the last
   * estimate performed.
   * Each time a new estimate is made, this function will create a new
   * `RepresentationStream` corresponding to that new estimate.
   * @param {Object} fnCancelSignal - `CancellationSignal` which will abort
   * anything this function is doing and free allocated resources.
   */
  function recursivelyCreateRepresentationStreams(
    fnCancelSignal: CancellationSignal,
  ): void {
    /**
     * `TaskCanceller` triggered when the current `RepresentationStream` is
     * terminating and as such the next one might be immediately created
     * recursively.
     */
    const repStreamTerminatingCanceller = new TaskCanceller(
      "AdaptationStream: RepresentationStream creation " + adaptation.type,
    );
    repStreamTerminatingCanceller.linkToSignal(fnCancelSignal);
    const { representation } = estimateRef.getValue();
    if (representation === null) {
      return;
    }

    /**
     * Stores the last estimate emitted, starting with `null`.
     * This allows to easily rely on that value in inner Observables which might also
     * need the last already-considered value.
     */
    const terminateCurrentStream = new SharedReference<ITerminationOrder | null>(
      null,
      repStreamTerminatingCanceller.signal,
    );

    /** Allows to stop listening to estimateRef on the following line. */
    estimateRef.onUpdate(
      (estimate) => {
        if (
          estimate.representation === null ||
          estimate.representation.id === representation.id
        ) {
          return;
        }
        if (estimate.urgent) {
          log.info("Stream", "urgent Representation switch", {
            bufferType: adaptation.type,
            estimateBitrate: estimate.bitrate,
            prevRepresentationBitrate: representation.bitrate,
            newRepresentationBitrate: estimate.representation.bitrate,
          });
          return terminateCurrentStream.setValue({
            urgent: true,
            reason: "Urgent Representation switch",
          });
        } else {
          log.info("Stream", "slow Representation switch", {
            bufferType: adaptation.type,
            estimateBitrate: estimate.bitrate,
            prevRepresentationBitrate: representation.bitrate,
            newRepresentationBitrate: estimate.representation.bitrate,
          });
          return terminateCurrentStream.setValue({
            urgent: false,
            reason: "Non-urgent Representation switch",
          });
        }
      },
      {
        clearSignal: repStreamTerminatingCanceller.signal,
        emitCurrentValue: true,
      },
    );

    const repInfo = {
      type: adaptation.type,
      adaptation,
      period,
      representation,
    };
    currentRepresentation.setValue(representation);
    if (fnCancelSignal.isCancelled()) {
      return; // previous callback has stopped everything by side-effect
    }
    callbacks.representationChange(repInfo);
    if (fnCancelSignal.isCancelled()) {
      return; // previous callback has stopped everything by side-effect
    }

    const representationStreamCallbacks: IRepresentationStreamCallbacks = {
      streamStatusUpdate: callbacks.streamStatusUpdate,
      encryptionDataEncountered: callbacks.encryptionDataEncountered,
      manifestMightBeOufOfSync: callbacks.manifestMightBeOufOfSync,
      needsManifestRefresh: callbacks.needsManifestRefresh,
      inbandEvent: callbacks.inbandEvent,
      warning: callbacks.warning,
      error(err: unknown) {
        adapStreamCanceller.cancel("RepresentationStream err cb");
        callbacks.error(err);
      },
      addedSegment(segmentInfo) {
        abrCallbacks.addedSegment(segmentInfo);
      },
      terminating() {
        if (repStreamTerminatingCanceller.isUsed()) {
          return; // Already handled
        }
        repStreamTerminatingCanceller.cancel("RepresentationStream terminating");
        return recursivelyCreateRepresentationStreams(fnCancelSignal);
      },
    };

    createRepresentationStream(
      representation,
      terminateCurrentStream,
      representationStreamCallbacks,
      fnCancelSignal,
    );
  }

  /**
   * Create and returns a new `RepresentationStream`, linked to the
   * given Representation.
   * @param {Object} representation - The Representation the
   * `RepresentationStream` has to be created for.
   * @param {Object} terminateCurrentStream - Gives termination orders,
   * indicating that the `RepresentationStream` should stop what it's doing.
   * @param {Object} representationStreamCallbacks - Callbacks to call on
   * various `RepresentationStream` events.
   * @param {Object} globalCancelSignal - `CancellationSignal` which will
   * immediately clean every resources allocated by this function.
   */
  function createRepresentationStream(
    representation: IRepresentation,
    terminateCurrentStream: IReadOnlySharedReference<ITerminationOrder | null>,
    representationStreamCallbacks: IRepresentationStreamCallbacks,
    globalCancelSignal: CancellationSignal,
  ): void {
    /** Set to `true` if we've encountered an error with this `RepresentationStream` */
    let hasEncounteredError = false;

    /**
     * Construct a `TaskCanceller`, triggered when the `RepresentationStream`
     * announces that it is "terminating" or is about to be retried after a
     * buffer-full error.
     *
     * We keep it distinct from `globalCancelSignal` as the latter's lifetime may
     * be much much longer than our `RepresentationStream`'s.
     * Thus it wouldn't be adapted as a canceller for the listeners we're
     * registering here.
     */
    const terminatingCanceller = new TaskCanceller(
      "RepresentationStream-linked listeners in AdaptationStream - " +
        `periodStart=${period.start} type=${adaptation.type}`,
    );
    terminatingCanceller.linkToSignal(globalCancelSignal);

    /** How many seconds of media we want to load ahead for this Representation. */
    const bufferGoal = createMappedReference(
      wantedBufferAhead,
      (wanted) =>
        Math.min(wanted, maximumBufferGoalMap.get(representation.id) ?? Infinity),
      terminatingCanceller.signal,
    );

    const maxBufferSize =
      adaptation.type === "video" ? maxVideoBufferSize : new SharedReference(Infinity);
    log.info("Stream", "changing representation", {
      bufferType: adaptation.type,
      representationId: representation.id,
      representationBitrate: representation.bitrate,
    });
    const updatedCallbacks = objectAssign({}, representationStreamCallbacks, {
      error(err: Error) {
        if (hasEncounteredError) {
          // A RepresentationStream might trigger multiple Errors (for example
          // multiple segments it tried to push at once led to errors).
          // In that case, we'll only consider the first Error.
          //
          // That could mean that we're hiding legitimate issues but handling
          // multiple of those errors at once is too hard a task for now.
          log.warn("Stream", "Ignoring RepresentationStream error", err);
          return;
        }
        hasEncounteredError = true;
        const formattedError = formatError(err, {
          defaultCode: "NONE",
          defaultReason: "Unknown `RepresentationStream` error",
        });
        if (formattedError.code !== "BUFFER_FULL_ERROR") {
          representationStreamCallbacks.error(err);
        } else {
          log.warn("Stream", "received BUFFER_FULL_ERROR", {
            bufferType: adaptation.type,

            representationBitrate: representation.bitrate,
          });
          if (terminatingCanceller.isUsed()) {
            return;
          }
          const previousLimit = maximumBufferGoalMap.get(representation.id) ?? Infinity;
          const lastBufferGoal = bufferGoal.getValue();
          if (previousLimit <= MINIMUM_BUFFER_GOAL_LIMIT || isNaN(lastBufferGoal)) {
            representationStreamCallbacks.error(formattedError);
            return;
          }
          const baseGoal =
            lastBufferGoal === Infinity ? INFINITE_BUFFER_GOAL_FALLBACK : lastBufferGoal;
          maximumBufferGoalMap.set(
            representation.id,
            Math.max(MINIMUM_BUFFER_GOAL_LIMIT, baseGoal * BUFFER_GOAL_REDUCTION_FACTOR),
          );

          // Make room, then wait 2 seconds to let the playhead advance before
          // loading segments again. The new `RepresentationStream` will
          // request the segment whose push failed if it's still needed.
          freeBufferAroundPosition(
            playbackObserver,
            segmentSink,
            lastBufferGoal,
            terminatingCanceller.signal,
          )
            .then(() => cancellableSleep(2000, terminatingCanceller.signal))
            .then(() => {
              if (terminatingCanceller.isUsed()) {
                return;
              }
              terminatingCanceller.cancel("Retrying RepresentationStream");
              return createRepresentationStream(
                representation,
                terminateCurrentStream,
                representationStreamCallbacks,
                globalCancelSignal,
              );
            })
            .catch(noop);
        }
      },
      terminating() {
        terminatingCanceller.cancel("Representation terminating");
        representationStreamCallbacks.terminating();
      },
    });
    RepresentationStream(
      {
        playbackObserver,
        content: { representation, adaptation, period, manifest },
        segmentSink,
        segmentQueue,
        terminate: terminateCurrentStream,
        options: {
          bufferGoal,
          maxBufferSize,
          drmSystemId: options.drmSystemId,
          fastSwitchThreshold,
        },
      },
      updatedCallbacks,
      // NOTE: We give the long-lived `globalCancelSignal` here (and not
      // `terminatingCanceller.signal`) on purpose.
      // `RepresentationStream` should clean-up themselves automatically based
      // on their `terminate` parameter.
      //
      // This `CancellationSignal` is a killswitch which if triggered too
      // soon might interrupt some async operations done when this
      // `RepresentationStream` is terminating: e.g. stop pushing the segments
      // it has just loaded.
      globalCancelSignal,
    );

    // reload if the Representation disappears from the Manifest
    manifest.addEventListener(
      "manifestUpdate",
      (updates) => {
        for (const element of updates.updatedPeriods) {
          if (element.period.id === period.id) {
            for (const updated of element.result.updatedAdaptations) {
              if (updated.adaptation === adaptation.id) {
                for (const rep of updated.removedRepresentations) {
                  if (rep === representation.id) {
                    if (terminatingCanceller.isUsed()) {
                      return;
                    }
                    return callbacks.waitingMediaSourceReload({
                      bufferType: adaptation.type,
                      period,
                      timeOffset: 0,
                      stayInPeriod: true,
                    });
                  }
                }
              }
            }
          } else if (element.period.start > period.start) {
            break;
          }
        }
      },
      terminatingCanceller.signal,
    );
  }
}

/**
 * Construct the list of the `Representation` to play, based on what's supported
 * and what the API seem to authorize.
 * @param {Array.<Object>} availableRepresentations - All available
 * Representation in the current `Adaptation`, including unsupported ones.
 * @param {Array.<string>} authorizedRepIds - The subset of `Representation`
 * that the API authorize us to play.
 * @returns {Array.<Object>}
 */
function getRepresentationList(
  availableRepresentations: IRepresentation[],
  authorizedRepIds: string[],
): IRepresentation[] {
  const filteredRepresentations = availableRepresentations.filter(
    (r) =>
      arrayIncludes(authorizedRepIds, r.id) &&
      !r.shouldBeAvoided &&
      r.isPlayable() !== false,
  );
  if (filteredRepresentations.length > 0) {
    return filteredRepresentations;
  }
  // Retry without "`Representation` avoidance"
  return availableRepresentations.filter(
    (r) => arrayIncludes(authorizedRepIds, r.id) && r.isPlayable() !== false,
  );
}

/**
 * After a `BUFFER_FULL_ERROR`, remove buffered data far from the current
 * position to make room.
 *
 * Removal errors are only logged: loading restarts anyway.
 * @param {Object} playbackObserver - Gives the current position.
 * @param {Object} segmentSink - The `SegmentSink` which is full.
 * @param {number} bufferGoal - Buffer goal, in seconds, of the
 * `RepresentationStream` which received the error.
 * @param {Object} cancelSignal - Cancellation signal for the buffer cleanup.
 * @returns {Promise}
 */
async function freeBufferAroundPosition(
  playbackObserver: IReadOnlyPlaybackObserver<IAdaptationStreamPlaybackObservation>,
  segmentSink: SegmentSink,
  bufferGoal: number,
  cancelSignal: CancellationSignal,
): Promise<void> {
  const currentPos = playbackObserver.getReference().getValue().position.getWanted();
  const start = Math.max(currentPos - 5, 0);
  const end = currentPos + bufferGoal + 12;
  log.warn("Stream", "Freeing buffer after BUFFER_FULL_ERROR", {
    bufferType: segmentSink.bufferType,
    start,
    end,
  });
  try {
    if (cancelSignal.isCancelled()) {
      return;
    }
    if (start > 0) {
      await segmentSink.removeBuffer(0, start);
      if (cancelSignal.isCancelled()) {
        return;
      }
    }
    if (end < Number.MAX_VALUE) {
      await segmentSink.removeBuffer(end, Number.MAX_VALUE);
    }
  } catch (err) {
    log.warn(
      "Stream",
      "Could not free buffer after BUFFER_FULL_ERROR",
      err instanceof Error ? err : null,
    );
  }
}
