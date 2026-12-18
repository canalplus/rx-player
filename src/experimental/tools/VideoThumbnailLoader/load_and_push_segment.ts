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

import type {
  ISegmentFetcher,
  ISegmentLoaderContent,
} from "../../../core/fetchers/segment/segment_fetcher.ts";
import log from "../../../log.ts";
import type { MainSourceBufferInterface } from "../../../mse/main_media_source_interface.ts";
import type { CancellationSignal } from "../../../utils/task_canceller.ts";
import TaskCanceller from "../../../utils/task_canceller.ts";

/**
 * @param {Object} segmentInfo
 * @param {Object} sourceBufferInterface
 * @param {Object} segmentFetcher
 * @param {Object} cancelSignal
 * @returns {Promise}
 */
export default async function loadAndPushSegment(
  segmentInfo: ISegmentLoaderContent,
  sourceBufferInterface: MainSourceBufferInterface,
  segmentFetcher: ISegmentFetcher<ArrayBuffer | Uint8Array<ArrayBuffer>>,
  cancelSignal: CancellationSignal,
): Promise<unknown> {
  const pushOperations: Array<Promise<unknown>> = [];
  const requestCanceller = new TaskCanceller("VTL: Segment load");
  const unlinkCanceller = requestCanceller.linkToSignal(cancelSignal);
  try {
    // Wrap in a promise to let parse-related error go ultimately through the
    // same rejection path than segmentFetcher-related rejections.
    await new Promise<void>((resolve, reject) => {
      segmentFetcher(
        segmentInfo,
        {
          onChunk(parseChunk) {
            if (requestCanceller.isUsed()) {
              return;
            }
            try {
              const parsed = parseChunk(undefined);
              let data: BufferSource | null;
              let timestampOffset: number;
              const codec = segmentInfo.representation.getMimeTypeString();
              if (parsed.segmentType === "init") {
                data = parsed.initializationData;
                timestampOffset = 0;
              } else {
                data = parsed.chunkData;
                timestampOffset = parsed.chunkOffset;
              }
              let pushOperation;
              if (data === null) {
                pushOperation = Promise.resolve(null);
              } else {
                pushOperation = sourceBufferInterface.appendBuffer(data, {
                  appendWindow: [segmentInfo.period.start, segmentInfo.period.end],
                  timestampOffset,
                  codec,
                });
              }
              pushOperations.push(pushOperation);
            } catch (error) {
              reject(error);
              requestCanceller.cancel("VTL: Segment processing failure");
            }
          },
          onAllChunksReceived() {
            return;
          },
          onRetry(error) {
            log.warn("VideoThumbnailLoader", "Retrying segment request", error);
          },
        },
        requestCanceller.signal,
      ).then(resolve, reject);
    });
  } finally {
    unlinkCanceller();
  }
  return Promise.all(pushOperations);
}
