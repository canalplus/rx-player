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

/**
 * This file allows any Stream to push data to a SegmentSink.
 */

import { MediaError, SourceBufferError } from "../../../../errors/index.ts";
import { toTaggedTrack } from "../../../../manifest/index.ts";
import type { IRange } from "../../../../utils/ranges.ts";
import type { CancellationSignal } from "../../../../utils/task_canceller.ts";
import TaskCanceller from "../../../../utils/task_canceller.ts";
import type {
  IInsertedChunkInfos,
  IPushChunkInfos,
  SegmentSink,
} from "../../../segment_sinks/index.ts";

/**
 * Append a segment to the given segmentSink.
 *
 * A full buffer is reported as a `BUFFER_FULL_ERROR` `MediaError`.
 * @param {Object} segmentSink
 * @param {Object} dataInfos
 * @param {Object} cancellationSignal
 * @returns {Promise}
 */
export default async function appendSegmentToBuffer<T>(
  segmentSink: SegmentSink,
  dataInfos: IPushChunkInfos<T> & { inventoryInfos: IInsertedChunkInfos },
  cancellationSignal: CancellationSignal,
): Promise<IRange[]> {
  try {
    return await segmentSink.pushChunk(dataInfos);
  } catch (appendError: unknown) {
    if (
      cancellationSignal.isCancelled() &&
      TaskCanceller.isCancellationError(appendError)
    ) {
      throw appendError;
    }
    const isBufferFull =
      appendError instanceof SourceBufferError && appendError.isBufferFull;
    if (isBufferFull && cancellationSignal.cancellationError !== null) {
      throw cancellationSignal.cancellationError;
    }
    const reason =
      appendError instanceof Error
        ? appendError.toString()
        : "An unknown error happened when pushing content";
    throw new MediaError(
      isBufferFull ? "BUFFER_FULL_ERROR" : "BUFFER_APPEND_ERROR",
      reason,
      {
        tracks: [toTaggedTrack(dataInfos.inventoryInfos.adaptation)],
      },
    );
  }
}
