import log from "../../../log.ts";
import { be4toi, be8toi } from "../../../utils/byte_parsing.ts";
import { utf8ToStr } from "../../../utils/string_parsing.ts";
import {
  getBoxContent,
  getBoxOffsets,
  getMDAT,
  getTrackFragmentDecodeTime,
} from "../../containers/isobmff/index.ts";
import type { ITrunSampleInfo } from "../../containers/isobmff/utils.ts";
import { getTrunSamplesFromTraf } from "../../containers/isobmff/utils.ts";
import { parseSettings } from "./parse_cue_block.ts";
import type { IStyleElements } from "./parse_style_block.ts";

/**
 * WebVTT embedded in an MP4 file weirdly follow another format.
 * This function attempts to parse it.
 * @param {BufferSource|string} buffer
 * @param {number} timescale
 * @param {number} timeOffset
 * @param {Function} cueProducer
 * @returns {Array.<Object>}
 */
export default function parseMp4EmbeddedWebVtt<T>(
  buffer: Uint8Array,
  timescale: number,
  timeOffset: number,
  cueProducer: ICueProducerFunction<T>,
): T[] {
  const cuesArray = [];
  const trackDecodeTime = getTrackFragmentDecodeTime(buffer);
  if (trackDecodeTime === undefined) {
    return [];
  }
  const trunSamples = getTrunSamples(buffer);
  // TODO: Only the first `mdat` is read, while `trunSamples` comes from every
  // `moof`. Samples from the following `moof`s are read past this `mdat`'s end
  // and their cues are silently lost.
  const mdat = getMDAT(buffer);
  if (mdat === null) {
    return [];
  }
  let mdatOffset = 0;
  let lastTime = trackDecodeTime;

  for (const sample of trunSamples) {
    const duration = sample.duration ?? 0;
    const startTime =
      sample.compositionTimeOffset !== undefined
        ? lastTime + sample.compositionTimeOffset
        : lastTime;
    lastTime = startTime + duration;

    // Read samples until it adds up to the given size.
    let totalSize = 0;
    // No sample size == a single sample
    while (totalSize < (sample.size ?? 0)) {
      // Read the payload size.
      let payloadSize = be4toi(mdat, mdatOffset);
      mdatOffset += 4;

      const currentBoxName = utf8ToStr(mdat.slice(mdatOffset, mdatOffset + 4));
      mdatOffset += 4;

      let headerSize = 8;
      if (payloadSize === 1) {
        payloadSize = be8toi(mdat, mdatOffset);
        mdatOffset += 8;
        headerSize = 16;
      }
      totalSize += payloadSize;

      let currentBoxData: Uint8Array | null = null;
      if (currentBoxName === "vttc") {
        if (payloadSize > headerSize) {
          currentBoxData = mdat.slice(
            mdatOffset,
            mdatOffset + (payloadSize - headerSize),
          );
          mdatOffset += payloadSize - headerSize;
        }
      } else if (currentBoxName === "vtte") {
        if (payloadSize > headerSize) {
          mdatOffset += payloadSize - headerSize;
        }
      } else {
        log.error("vtt", "encountered unknown fragmented vtt box", {
          box: currentBoxName,
        });
        mdatOffset += Math.min(payloadSize - headerSize, 1);
      }

      if (duration > 0) {
        if (currentBoxData !== null) {
          const cue = parseVttC(
            currentBoxData,
            timeOffset + startTime / timescale,
            timeOffset + lastTime / timescale,
            cueProducer,
          );
          if (cue !== null) {
            cuesArray.push(cue);
          }
        }
      } else {
        log.error("vtt", "cue duration missing");
      }
    }
  }

  if (mdatOffset !== mdat.length) {
    log.error("vtt", "end offset is not equal to mdat length", {
      mdataOffset: mdatOffset,
      mdatLength: mdat.length,
    });
  }

  return cuesArray;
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
 * Parse VTT cue data as found in an "vttc" mp4 box.
 * @param {Uint8Array} data
 * @param {number} startTime
 * @param {number} endTime
 * @returns {Object|null}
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
 * Returns the content of the first "payl" box encountered in the given ISOBMFF
 * data.
 * Returns null if not found.
 * @param {Uint8Array} buf
 * @returns {Uint8Array|null}
 */
function getPayl(buf: Uint8Array): Uint8Array | null {
  return getBoxContent(buf, 0x7061796c /* "payl" */);
}
/**
 * Returns the content of the first "sttg" box encountered in the given ISOBMFF
 * data.
 * Returns null if not found.
 * @param {Uint8Array} buf
 * @returns {Uint8Array|null}
 */
function getSttg(buf: Uint8Array): Uint8Array | null {
  return getBoxContent(buf, 0x73747467 /* "sttg" */);
}

/**
 * Parse the trun boxes of every moof (first traf of each) found in the given
 * ISOBMFF data into "trun sample" objects.
 *
 * If unreadable data is encountered, the samples read until then are returned:
 * cues obtained from them are still valid.
 * @param {Uint8Array} buffer
 * @returns {Array.<Object>}
 */
function getTrunSamples(buffer: Uint8Array): ITrunSampleInfo[] {
  const samples: ITrunSampleInfo[] = [];
  let remaining = buffer;
  while (remaining.length > 0) {
    let trafSamples;
    try {
      const moofOffsets = getBoxOffsets(remaining, 0x6d6f6f66 /* moof */);
      if (moofOffsets === null) {
        break;
      }
      const moof = remaining.subarray(moofOffsets[1], moofOffsets[2]);
      remaining = remaining.subarray(moofOffsets[2]);
      const traf = getBoxContent(moof, 0x74726166 /* traf */);
      if (traf === null) {
        continue;
      }
      trafSamples = getTrunSamplesFromTraf(traf);
    } catch (err) {
      log.warn(
        "vtt",
        "Could not read further trun samples",
        err instanceof Error ? err : "",
      );
      break;
    }
    if (trafSamples === null) {
      return [];
    }
    samples.push(...trafSamples);
  }
  return samples;
}
