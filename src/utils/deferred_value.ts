import log from "../log.ts";
import noop from "./noop.ts";
import type { CancellationSignal } from "./task_canceller.ts";

/**
 * Holds a value whose updates are performed in two steps:
 * 1. Setting the value: subsequent consumers will now wait for that value (or a
 *    more recent one), not a previous one.
 * 2. Releasing the value: consumers can now actually use it.
 *
 * This allows the producer to declare a new value as soon as it is known,
 * yet control when it can be consumed, whether to avoid reentrancy or to
 * finish related work before consumers can act on the update.
 *
 * Initially, no value is set. Consumers already requesting a value at that
 * point will wait for the first release.
 */
export default class DeferredValue<T> {
  /** Latest value set. `null` until a value is first given. */
  private _state: { value: T; released: boolean } | null;
  /**
   * Callbacks to call on the next flush, in registration order, with the
   * function removing them from their `clearSignal`.
   */
  private _scheduledCallbacks: Array<{
    callback: (value: T) => void;
    clearSignal: CancellationSignal;
    unregister: () => void;
  }>;
  /** Prevent a reentrant release from starting a nested flush. */
  private _isFlushing: boolean;

  constructor() {
    this._state = null;
    this._scheduledCallbacks = [];
    this._isFlushing = false;
  }

  /**
   * Set the new value without releasing it. Both pending and new consumers
   * now wait for the producer to release the latest value.
   * @param {*} value - The new value, replacing any previous one immediately.
   * @returns {Function} Call this function to release the value. It has no
   * effect if already called or if `setAndHold` has since been called again.
   */
  public setAndHold(value: T): () => void {
    const state = { value, released: false };
    this._state = state;
    return () => {
      if (this._state !== state || state.released) {
        return;
      }
      state.released = true;
      if (!this._isFlushing) {
        this._flush();
      }
    };
  }

  /**
   * Consume the latest value once. If no value has been set yet or the
   * latest value is still held, wait for the producer to release it.
   *
   * If the value is already available, `callback` runs immediately unless
   * waiting consumers are being notified, in which case it waits its turn.
   * @param {Function} callback - Called with the latest value at the time
   * it runs, even if the producer replaced the value while it was waiting.
   * @param {Object} clearSignal - Cancels this callback if it hasn't run yet.
   */
  public whenAvailable(
    callback: (value: T) => void,
    clearSignal: CancellationSignal,
  ): void {
    if (clearSignal.isCancelled()) {
      return;
    }
    if (!this._isFlushing && this._state?.released === true) {
      callSafely(callback, this._state.value);
      return;
    }
    const entry = { callback, clearSignal, unregister: noop };
    this._scheduledCallbacks.push(entry);
    entry.unregister = clearSignal.register(() => {
      const index = this._scheduledCallbacks.indexOf(entry);
      if (index >= 0) {
        this._scheduledCallbacks.splice(index, 1);
      }
    });
  }

  /**
   * Notify waiting consumers in registration order. If a callback sets a
   * new value, remaining consumers wait for that value to be released.
   */
  private _flush(): void {
    this._isFlushing = true;
    try {
      while (this._state?.released === true) {
        const entry = this._scheduledCallbacks.shift();
        if (entry === undefined) {
          break;
        }
        entry.unregister();
        // Another cancellation listener may have released the value before
        // this callback's cancellation listener had a chance to run.
        if (!entry.clearSignal.isCancelled()) {
          callSafely(entry.callback, this._state.value);
        }
      }
    } finally {
      this._isFlushing = false;
    }
  }
}

/**
 * Call `callback` with `value`, logging instead of throwing if it fails.
 * @param {Function} callback
 * @param {*} value
 */
function callSafely<T>(callback: (value: T) => void, value: T): void {
  try {
    callback(value);
  } catch (err) {
    log.error(
      "utils",
      "DeferredValue callback failed",
      err instanceof Error ? err : "Unknown Error",
    );
  }
}
