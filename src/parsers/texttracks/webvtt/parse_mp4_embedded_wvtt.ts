import log from "../../../log.ts";
import { be3toi, be4toi, be4toiSigned } from "../../../utils/byte_parsing.ts";
import { utf8ToStr } from "../../../utils/string_parsing.ts";
import { getBoxesContent } from "../../containers/isobmff/get_box.ts";
import {
  getBoxContent,
  getBoxOffsets,
  getNextBoxOffsets,
  getTrackFragmentDecodeTime,
} from "../../containers/isobmff/index.ts";
import { parseSettings } from "./parse_cue_block.ts";
import type { IStyleElements } from "./parse_style_block.ts";

/**
 * Parse the WebVTT samples described by the MP4 segment's moof boxes.
 * @param {Uint8Array} buffer - MP4 segment data, including its moof and mdat boxes.
 * @param {number} timescale - Number of track time units per second.
 * @param {number} timeOffset - Offset in seconds added to each cue's start and end.
 * @param {ICueProducerFunction<T>} cueProducer - Creates a cue or returns null to skip it.
 * @returns {Array.<T>} The produced cues in sample order.
 */
export default function parseMp4EmbeddedWebVtt<T>(
  buffer: Uint8Array,
  timescale: number,
  timeOffset: number,
  cueProducer: ICueProducerFunction<T>,
): T[] {
  const cues: T[] = [];
  let nextBox = 0;
  let nextDecodeTime: number | undefined;
  while (nextBox < buffer.length) {
    let moof;
    try {
      moof = getMoofSamples(buffer, nextBox);
    } catch (err) {
      if (nextBox === 0) {
        throw err;
      }
      log.warn(
        "vtt",
        "Could not read further trun samples",
        err instanceof Error ? err : "",
      );
      break;
    }
    if (moof === null) {
      break;
    }
    nextBox = moof.endOffset;
    let sampleDecodeTime: number | undefined = moof.decodeTime ?? nextDecodeTime;
    nextDecodeTime = undefined;
    if (sampleDecodeTime === undefined) {
      continue;
    }

    for (const { data, duration, compositionOffset } of moof.samples) {
      const start = sampleDecodeTime + compositionOffset;
      sampleDecodeTime += duration;
      if (duration > 0) {
        parseSample(
          data,
          timeOffset + start / timescale,
          timeOffset + (start + duration) / timescale,
          cueProducer,
          cues,
        );
      } else if (data.length > 0) {
        log.error("vtt", "cue duration missing");
      }
    }
    if (moof.complete) {
      nextDecodeTime = sampleDecodeTime;
    }
  }
  return cues;
}

/**
 * Append the cues read from one WebVTT sample to the output array.
 * @param {Uint8Array} sample - Bytes of the sample, including its cue box headers.
 * @param {number} start - Cue start time in seconds.
 * @param {number} end - Cue end time in seconds.
 * @param {ICueProducerFunction<T>} cueProducer - Creates a cue or returns null to skip it.
 * @param {Array.<T>} cues - Output array to append to.
 */
function parseSample<T>(
  sample: Uint8Array,
  start: number,
  end: number,
  cueProducer: ICueProducerFunction<T>,
  cues: T[],
): void {
  let offset = 0;
  while (offset + 8 <= sample.length) {
    const box = sample.subarray(offset);
    let offsets;
    try {
      offsets = getNextBoxOffsets(box);
    } catch (err) {
      log.warn(
        "vtt",
        "Could not read WebVTT sample box",
        err instanceof Error ? err : "",
      );
      break;
    }
    if (offsets === null || offsets[2] > box.length) {
      log.warn("vtt", "Incomplete WebVTT sample box");
      break;
    }
    const [, contentStart, boxEnd] = offsets;
    const name = be4toi(box, 4);
    if (name === 0x76747463 /* vttc */ && contentStart < boxEnd) {
      const cue = parseVttC(box.subarray(contentStart, boxEnd), start, end, cueProducer);
      if (cue !== null) {
        cues.push(cue);
      }
    } else if (name !== 0x76747463 /* vttc */ && name !== 0x76747465 /* vtte */) {
      log.error("vtt", "encountered unknown fragmented vtt box", {
        box: utf8ToStr(box.subarray(4, 8)),
      });
    }
    offset += boxEnd;
  }
}

export type ICueProducerFunction<T> = (
  cueObj: {
    start: number;
    end: number;
    settings: Partial<Record<string, string>>;
    header?: string | undefined;
    payload: string[];
  },
  styling: { classes: IStyleElements; global?: string | undefined },
) => T | null;

/**
 * Read the cue text and optional settings from a vttc box.
 * @param {Uint8Array} data - Contents of the vttc box, excluding its header.
 * @param {number} startTime - Cue start time in seconds.
 * @param {number} endTime - Cue end time in seconds.
 * @param {ICueProducerFunction<T>} cueProducer - Creates a cue or returns null to skip it.
 * @returns {T|null} The produced cue, or null if the payload is absent or the cue is skipped.
 */
function parseVttC<T>(
  data: Uint8Array,
  startTime: number,
  endTime: number,
  cueProducer: ICueProducerFunction<T>,
): T | null {
  const payload = getPayl(data);
  const settings = getSttg(data);
  if (payload === null) {
    return null;
  }
  const cue = cueProducer(
    {
      start: startTime,
      end: endTime,
      settings: settings !== null ? parseSettings(utf8ToStr(settings)) : {},
      header: undefined,
      payload: [utf8ToStr(payload)],
    },
    {
      classes: {},
      global: undefined,
    },
  );
  return cue;
}

/**
 * @param {Uint8Array} buf - Contents of a vttc box.
 * @returns {Uint8Array|null} Contents of the first payl box, or null if absent.
 */
function getPayl(buf: Uint8Array): Uint8Array | null {
  return getBoxContent(buf, 0x7061796c /* "payl" */);
}
/**
 * @param {Uint8Array} buf - Contents of a vttc box.
 * @returns {Uint8Array|null} Contents of the first sttg box, or null if absent.
 */
function getSttg(buf: Uint8Array): Uint8Array | null {
  return getBoxContent(buf, 0x73747467 /* "sttg" */);
}

interface IWebVttSample {
  data: Uint8Array;
  duration: number;
  compositionOffset: number;
}

interface IWebVttMoofSamples {
  /** Byte offset immediately after the declared moof, relative to the input buffer. */
  endOffset: number;
  /** Base decode time from the first traf's tfdt, in track timescale units. */
  decodeTime: number | undefined;
  /** Samples read from the first traf, in trun order. May contain a partial result. */
  samples: IWebVttSample[];
  /** Whether the first traf was found and every sample described by its truns was read. */
  complete: boolean;
}

/**
 * Read the WebVTT samples described by the first traf in the next moof.
 * @param {Uint8Array} buffer - MP4 segment data.
 * @param {number} offset - Byte offset in buffer at which to start looking for a moof.
 * @returns {IWebVttMoofSamples|null} Samples and timing, or null if no moof was found.
 */
function getMoofSamples(buffer: Uint8Array, offset: number): IWebVttMoofSamples | null {
  const moofOffsets = getBoxOffsets(buffer.subarray(offset), 0x6d6f6f66 /* moof */);
  if (moofOffsets === null) {
    return null;
  }
  const moofStart = offset + moofOffsets[0];
  const moofEnd = offset + moofOffsets[2];
  const traf = getBoxContent(
    buffer.subarray(offset + moofOffsets[1], moofEnd),
    0x74726166 /* traf */,
  );
  const decodeTime = getTrackFragmentDecodeTime(buffer.subarray(moofStart, moofEnd));
  const samples: IWebVttSample[] = [];
  const moof = { endOffset: moofEnd, decodeTime, samples, complete: false };
  if (traf === null || moofEnd > buffer.length) {
    return moof;
  }

  const tfhd = getBoxContent(traf, 0x74666864 /* tfhd */);
  let hasFileOffset = false;
  let defaultDuration: number | undefined;
  let defaultSize: number | undefined;
  if (tfhd !== null) {
    const flags = be3toi(tfhd, 1);
    hasFileOffset = (flags & 0x000001) !== 0;
    let cursor = 8 + (hasFileOffset ? 8 : 0) + ((flags & 0x000002) !== 0 ? 4 : 0);
    if ((flags & 0x000008) !== 0) {
      defaultDuration = be4toi(tfhd, cursor);
      cursor += 4;
    }
    if ((flags & 0x000010) !== 0) {
      defaultSize = be4toi(tfhd, cursor);
    }
  }

  const runs = getBoxesContent(traf, 0x7472756e /* trun */);
  let dataOffset: number | undefined;
  // Keep the old first-run behavior when tfhd declares a file-relative base.
  for (const trun of hasFileOffset ? runs.slice(0, 1) : runs) {
    const version = trun[0];
    const flags = be3toi(trun, 1);
    const sampleCount = be4toi(trun, 4);
    const hasDuration = (flags & 0x000100) !== 0;
    const hasSize = (flags & 0x000200) !== 0;
    const hasFlags = (flags & 0x000400) !== 0;
    const hasCompositionOffset = (flags & 0x000800) !== 0;
    const sampleFields =
      Number(hasDuration) +
      Number(hasSize) +
      Number(hasFlags) +
      Number(hasCompositionOffset);
    let cursor = 8;
    if ((flags & 0x000001) !== 0) {
      if (!hasFileOffset) {
        dataOffset = moofStart + be4toiSigned(trun, cursor);
      }
      cursor += 4;
    }
    if ((flags & 0x000004) !== 0) {
      cursor += 4;
    }
    if (
      version > 1 ||
      trun.length < 8 ||
      cursor + sampleCount * sampleFields * 4 > trun.length
    ) {
      log.warn("vtt", "Could not read WebVTT sample run");
      return moof;
    }
    if (sampleCount === 0) {
      continue;
    }
    if (
      (!hasDuration && !Number.isFinite(defaultDuration)) ||
      (!hasSize && !(defaultSize !== undefined && defaultSize > 0))
    ) {
      log.warn("vtt", "WebVTT sample size or duration is missing");
      return moof;
    }
    const mdat = findMdat(buffer, moofEnd, dataOffset);
    if (mdat === null) {
      log.warn("vtt", "Could not locate WebVTT sample data");
      return moof;
    }
    const [mdatStart, mdatEnd] = mdat;
    // Keep reading from the start of mdat when the first run has no usable offset.
    let sampleOffset = dataOffset ?? mdatStart;
    const readCompositionOffset = version === 0 ? be4toi : be4toiSigned;
    for (let i = 0; i < sampleCount; i++) {
      const duration = hasDuration ? be4toi(trun, cursor) : (defaultDuration ?? 0);
      cursor += hasDuration ? 4 : 0;
      const size = hasSize ? be4toi(trun, cursor) : (defaultSize ?? 0);
      cursor += hasSize ? 4 : 0;
      cursor += hasFlags ? 4 : 0;
      const compositionOffset = hasCompositionOffset
        ? readCompositionOffset(trun, cursor)
        : 0;
      cursor += hasCompositionOffset ? 4 : 0;
      const sampleEnd = sampleOffset + size;
      if (sampleEnd > mdatEnd) {
        log.warn("vtt", "WebVTT sample extends beyond its mdat");
        return moof;
      }
      samples.push({
        data: buffer.subarray(sampleOffset, sampleEnd),
        duration,
        compositionOffset,
      });
      sampleOffset = sampleEnd;
    }
    dataOffset = sampleOffset;
  }
  moof.complete = !hasFileOffset || runs.length <= 1;
  return moof;
}

/**
 * Find the mdat containing the first byte of a trun's sample data.
 * Search stops at the next moof.
 * @param {Uint8Array} buffer - MP4 segment data.
 * @param {number} start - Byte offset in buffer immediately after the current moof.
 * @param {number|undefined} dataOffset - Byte offset of the first sample in buffer.
 * If undefined, select the first mdat after start.
 * @returns {Array.<number>|null} Start and exclusive end of the available mdat
 * payload, relative to buffer, or null if no matching mdat was found.
 */
function findMdat(
  buffer: Uint8Array,
  start: number,
  dataOffset: number | undefined,
): [number, number] | null {
  for (let offset = start; offset + 8 <= buffer.length;) {
    if (dataOffset !== undefined && dataOffset < offset) {
      return null;
    }
    if (be4toi(buffer, offset) === 4) {
      // Match getBoxOffsets' tolerance for a 4-byte filler.
      offset += 4;
      continue;
    }
    const type = be4toi(buffer, offset + 4);
    if (type === 0x6d6f6f66 /* moof */) {
      break;
    }
    const box = getNextBoxOffsets(buffer.subarray(offset));
    if (box === null) {
      break;
    }
    const payloadStart = offset + box[1];
    const end = offset + box[2];
    if (
      type === 0x6d646174 /* mdat */ &&
      (dataOffset === undefined || (dataOffset >= payloadStart && dataOffset < end))
    ) {
      return [payloadStart, Math.min(end, buffer.length)];
    }
    offset = end;
  }
  return null;
}
