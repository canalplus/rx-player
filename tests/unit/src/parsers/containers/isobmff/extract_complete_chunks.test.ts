import { describe, it, expect } from "vitest";
import { createBox } from "../../../../../../src/parsers/containers/isobmff/create_box.ts";
import extractCompleteChunks, {
  extractInitSegment,
} from "../../../../../../src/parsers/containers/isobmff/extract_complete_chunks.ts";
import { concat, itobe4, itobe8 } from "../../../../../../src/utils/byte_parsing.ts";
import { strToUtf8 } from "../../../../../../src/utils/string_parsing.ts";

/** Create a box with a 64-bit size, without allocating a large payload. */
function createExtendedBox(name: string, content: Uint8Array): Uint8Array {
  return concat(itobe4(1), strToUtf8(name), itobe8(content.length + 16), content);
}

describe("extractCompleteChunks", () => {
  const moofData = new Uint8Array([1, 2, 3]);
  const mdatData = new Uint8Array([4, 5, 6]);
  const regularMoof = createBox("moof", moofData);
  const extendedMoof = createExtendedBox("moof", moofData);
  const regularMdat = createBox("mdat", mdatData);
  const extendedMdat = createExtendedBox("mdat", mdatData);

  for (const { name, moof, mdat } of [
    { name: "regular boxes", moof: regularMoof, mdat: regularMdat },
    { name: "an extended moof", moof: extendedMoof, mdat: regularMdat },
    { name: "an extended mdat", moof: regularMoof, mdat: extendedMdat },
    { name: "two extended boxes", moof: extendedMoof, mdat: extendedMdat },
  ]) {
    it(`should extract complete fragments with ${name}`, () => {
      const first = concat(createBox("styp", new Uint8Array(0)), moof, mdat);
      const second = concat(moof, mdat);
      const remainder = second.subarray(0, second.length - 1);
      // Exercise both an offset within the buffer and a nonzero byteOffset.
      const buffer = concat([99, 98], first, second, remainder).subarray(2);
      expect(extractCompleteChunks(buffer)).toEqual([[first, second], remainder]);
      expect(extractCompleteChunks(second)).toEqual([[second], null]);
    });
  }

  it("should include the whole extended moof when it follows the mdat", () => {
    const data = concat(
      createBox("mdat", new Uint8Array([1, 2, 3])),
      createExtendedBox("moof", new Uint8Array([4, 5, 6])),
    );
    expect(extractCompleteChunks(data)).toEqual([[data], null]);
  });

  it("should wait for complete extended headers and payloads", () => {
    const data = concat(extendedMoof, extendedMdat);
    for (let length = 1; length < data.length; length++) {
      const partial = data.subarray(0, length);
      expect(extractCompleteChunks(partial)).toEqual([null, partial]);
    }
    expect(extractCompleteChunks(data)).toEqual([[data], null]);
  });
});

describe("extractInitSegment", () => {
  const moovData = new Uint8Array([5, 6, 7]);
  for (const { name, moov } of [
    { name: "regular", moov: createBox("moov", moovData) },
    { name: "extended", moov: createExtendedBox("moov", moovData) },
  ]) {
    it(`should separate initialization from media when the moov is ${name}`, () => {
      const init = concat(createBox("ftyp", new Uint8Array([1, 2, 3, 4])), moov);
      const media = concat(
        createBox("moof", new Uint8Array([8])),
        createBox("mdat", new Uint8Array([9])),
      );
      const buffer = concat([99], init, media).subarray(1);
      expect(extractInitSegment(buffer)).toEqual([init, media]);
      expect(extractInitSegment(init)).toEqual([init, new Uint8Array(0)]);
    });
  }

  it("should wait for the whole extended moov", () => {
    const init = createExtendedBox("moov", new Uint8Array([1, 2, 3]));
    for (let length = 1; length < init.length; length++) {
      const partial = init.subarray(0, length);
      expect(extractInitSegment(partial)).toEqual([null, partial]);
    }
    expect(extractInitSegment(init)).toEqual([init, new Uint8Array(0)]);
  });
});
