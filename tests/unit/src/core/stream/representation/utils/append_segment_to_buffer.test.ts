import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type {
  IInsertedChunkInfos,
  IPushChunkInfos,
  SegmentSink,
} from "../../../../../../../src/core/segment_sinks/index.ts";
import appendSegmentToBuffer from "../../../../../../../src/core/stream/representation/utils/append_segment_to_buffer.ts";
import { MediaError, SourceBufferError } from "../../../../../../../src/errors/index.ts";
import TaskCanceller, {
  CancellationError,
} from "../../../../../../../src/utils/task_canceller.ts";
import {
  DummyRepresentation,
  DummyAdaptation,
  DummyPeriod,
  createSegment,
} from "../../../../../mocks/manifest.ts";
import { DummySegmentSink } from "../../../../../mocks/segment_sinks.ts";

vi.mock("../../../../../../../src/log", () => ({
  default: {
    debug: vi.fn(),
    warn: vi.fn(),
  },
}));

describe("appendSegmentToBuffer", () => {
  let mockDataInfos: IPushChunkInfos<unknown> & { inventoryInfos: IInsertedChunkInfos };
  let mockTaskCanceller: TaskCanceller;
  const mockPushChunk = vi.fn();
  const mockRemoveBuffer = vi.fn();
  let mockSegmentSink: SegmentSink;

  beforeEach(() => {
    mockTaskCanceller = new TaskCanceller("test canceller");

    mockPushChunk.mockImplementation(() => Promise.resolve([{ start: 0, end: 10 }]));
    mockRemoveBuffer.mockImplementation(() => Promise.resolve(undefined));
    mockSegmentSink = new DummySegmentSink({
      pushChunk: mockPushChunk,
      removeBuffer: mockRemoveBuffer,
    });

    mockDataInfos = {
      inventoryInfos: {
        adaptation: new DummyAdaptation({
          id: "test-adaptation",
          type: "video",
          representations: [],
        }),
        representation: new DummyRepresentation(),
        period: new DummyPeriod(),
        segment: createSegment(),
        chunkSize: 1024,
        start: 0,
        end: 2,
      },
      data: {
        initSegmentUniqueId: "...",
        codec: "...",
        chunk: new Uint8Array([1, 2, 3]),
        timestampOffset: 0,
        appendWindow: [undefined, undefined],
      },
    };
  });

  afterEach(() => {
    mockTaskCanceller.cancel("test end");
    vi.resetAllMocks();
  });

  describe("successful append", () => {
    it("should push chunk successfully on first try", async () => {
      const result = await appendSegmentToBuffer(
        mockSegmentSink,
        mockDataInfos,
        mockTaskCanceller.signal,
      );

      expect(mockPushChunk).toHaveBeenCalledTimes(1);
      expect(mockPushChunk).toHaveBeenCalledWith(mockDataInfos);
      expect(result).toEqual([{ start: 0, end: 10 }]);
    });
  });

  describe("buffer full error handling", () => {
    it("should throw BUFFER_FULL_ERROR without removing data nor retrying", async () => {
      const bufferFullError = new SourceBufferError(
        "BUFFER_FULL",
        "Buffer is full",
        true,
      );
      mockPushChunk.mockRejectedValueOnce(bufferFullError);

      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(
        new MediaError("BUFFER_FULL_ERROR", "BUFFER_FULL: Buffer is full", {
          tracks: [
            {
              type: "video",
              track: {
                id: "test-adaptation",
                representations: [],
              },
            },
          ],
        }),
      );
      expect(mockPushChunk).toHaveBeenCalledTimes(1);
      expect(mockRemoveBuffer).not.toHaveBeenCalled();
    });

    it("should throw CancellationError on a full buffer if cancelled", async () => {
      const bufferFullError = new SourceBufferError(
        "BUFFER_FULL",
        "Buffer is full",
        true,
      );
      mockPushChunk.mockRejectedValueOnce(bufferFullError);
      mockTaskCanceller.cancel("test cancellation");

      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(CancellationError);
    });
  });

  describe("non-buffer-full errors", () => {
    it("should throw BUFFER_APPEND_ERROR for non-buffer-full SourceBufferError", async () => {
      const error = new SourceBufferError("SOME_ERROR", "Some error", false);
      mockPushChunk.mockRejectedValueOnce(error);
      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(
        new MediaError("BUFFER_APPEND_ERROR", "SOME_ERROR: Some error", {
          tracks: [
            {
              type: "video",
              track: {
                id: "test-adaptation",
                representations: [],
              },
            },
          ],
        }),
      );
    });

    it("should throw BUFFER_APPEND_ERROR for generic Error", async () => {
      const error = new Error("Generic error");
      mockPushChunk.mockRejectedValueOnce(error);

      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(MediaError);
    });

    it("should throw BUFFER_APPEND_ERROR for unknown error type", async () => {
      mockPushChunk.mockRejectedValueOnce("string error");

      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(MediaError);
    });
  });

  describe("cancellation handling", () => {
    it("should throw CancellationError on pushChunk if cancelled", async () => {
      const cancellationError = new CancellationError("Test", "test");
      mockTaskCanceller.cancel("test cancellation");
      mockPushChunk.mockRejectedValueOnce(cancellationError);

      await expect(
        appendSegmentToBuffer(mockSegmentSink, mockDataInfos, mockTaskCanceller.signal),
      ).rejects.toThrow(CancellationError);
    });
  });
});
