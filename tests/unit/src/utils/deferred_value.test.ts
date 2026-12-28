import { describe, it, expect, vi } from "vitest";
import DeferredValue from "../../../../src/utils/deferred_value.ts";
import TaskCanceller from "../../../../src/utils/task_canceller.ts";

describe("utils - DeferredValue", () => {
  it("should wait for the first release even when registered before the first set", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const received: number[] = [];
    value.whenAvailable((n) => received.push(n), signal);
    expect(received).toEqual([]);

    const release = value.setAndHold(1);
    value.whenAvailable((n) => received.push(n + 1), signal);
    expect(received).toEqual([]);
    release();
    expect(received).toEqual([1, 2]);
    release();
    expect(received).toEqual([1, 2]);
  });

  it("should call new callbacks immediately until another value is held", () => {
    const value = new DeferredValue<number | null>();
    const { signal } = new TaskCanceller("test");
    const release = value.setAndHold(null);
    release();
    const first = vi.fn();
    value.whenAvailable(first, signal);
    expect(first).toHaveBeenCalledExactlyOnceWith(null);

    const releaseNext = value.setAndHold(2);
    const second = vi.fn();
    value.whenAvailable(second, signal);
    expect(second).not.toHaveBeenCalled();
    releaseNext();
    expect(second).toHaveBeenCalledExactlyOnceWith(2);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("should only release the latest value to pending callbacks", () => {
    const value = new DeferredValue<number>();
    const callback = vi.fn();
    const releaseFirst = value.setAndHold(1);
    value.whenAvailable(callback, new TaskCanceller("test").signal);
    const releaseSecond = value.setAndHold(2);
    releaseFirst();
    expect(callback).not.toHaveBeenCalled();
    releaseSecond();
    expect(callback).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("should ignore an earlier release even when the same value is set twice", () => {
    const value = new DeferredValue<number>();
    const callback = vi.fn();
    const releaseFirst = value.setAndHold(1);
    const releaseSecond = value.setAndHold(1);
    value.whenAvailable(callback, new TaskCanceller("test").signal);
    releaseFirst();
    expect(callback).not.toHaveBeenCalled();
    releaseSecond();
    expect(callback).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("should pause pending callbacks when a callback holds a new value", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const callback = vi.fn();
    const releaseFirst = value.setAndHold(1);
    let releaseSecond: (() => void) | undefined;
    value.whenAvailable(() => {
      releaseSecond = value.setAndHold(2);
    }, signal);
    value.whenAvailable(callback, signal);
    releaseFirst();
    expect(callback).not.toHaveBeenCalled();
    releaseSecond?.();
    expect(callback).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("should queue callbacks registered during a flush of the same value", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const events: string[] = [];
    value.whenAvailable(() => {
      value.whenAvailable((n) => events.push(`third: ${n}`), signal);
      events.push("first ended");
    }, signal);
    value.whenAvailable((n) => events.push(`second: ${n}`), signal);
    const release = value.setAndHold(1);
    release();
    expect(events).toEqual(["first ended", "second: 1", "third: 1"]);
  });

  it("should preserve callback order when a callback releases a new value", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const events: string[] = [];
    value.whenAvailable((n) => {
      events.push(`first: ${n}`);
      const releaseNext = value.setAndHold(2);
      value.whenAvailable((next) => events.push(`third: ${next}`), signal);
      releaseNext();
      events.push("first ended");
    }, signal);
    value.whenAvailable((n) => events.push(`second: ${n}`), signal);
    const release = value.setAndHold(1);
    release();
    expect(events).toEqual(["first: 1", "first ended", "second: 2", "third: 2"]);
  });

  it("should ignore cancelled callbacks even if the value is already available", () => {
    const value = new DeferredValue<number>();
    const canceller = new TaskCanceller("test");
    const callback = vi.fn();
    canceller.cancel("test");
    value.whenAvailable(callback, canceller.signal);
    const release = value.setAndHold(1);
    release();
    value.whenAvailable(callback, canceller.signal);
    expect(callback).not.toHaveBeenCalled();
  });

  it("should skip cancelled callbacks when cancellation triggers a release", () => {
    const value = new DeferredValue<number>();
    const canceller = new TaskCanceller("test");
    const { signal } = new TaskCanceller("test");
    const cancelled = vi.fn();
    const active = vi.fn();
    const release = value.setAndHold(1);
    value.whenAvailable(cancelled, canceller.signal);
    value.whenAvailable(active, signal);
    value.whenAvailable(cancelled, canceller.signal);

    // Cancellation listeners run in reverse order, so the release happens
    // before either cancelled callback has been removed from the queue.
    canceller.signal.register(release);
    canceller.cancel("test");
    expect(cancelled).not.toHaveBeenCalled();
    expect(active).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("should skip callbacks cancelled by an earlier callback", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const canceller = new TaskCanceller("test");
    const cancelled = vi.fn();
    const last = vi.fn();
    value.whenAvailable(() => canceller.cancel("test"), signal);
    value.whenAvailable(cancelled, canceller.signal);
    value.whenAvailable(last, signal);
    const release = value.setAndHold(1);
    release();
    expect(cancelled).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("should skip callbacks cancelled while a new value is held", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const canceller = new TaskCanceller("test");
    const cancelled = vi.fn();
    const active = vi.fn();
    let releaseSecond: (() => void) | undefined;
    value.whenAvailable(() => {
      releaseSecond = value.setAndHold(2);
    }, signal);
    value.whenAvailable(cancelled, canceller.signal);
    value.whenAvailable(active, signal);
    const releaseFirst = value.setAndHold(1);
    releaseFirst();
    canceller.cancel("test");
    releaseSecond?.();
    expect(cancelled).not.toHaveBeenCalled();
    expect(active).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("should continue calling callbacks when one throws", () => {
    const value = new DeferredValue<number>();
    const { signal } = new TaskCanceller("test");
    const callback = vi.fn();
    value.whenAvailable(() => {
      throw new Error("callback failed");
    }, signal);
    value.whenAvailable(callback, signal);
    const release = value.setAndHold(1);
    release();
    expect(callback).toHaveBeenCalledExactlyOnceWith(1);
  });
});
