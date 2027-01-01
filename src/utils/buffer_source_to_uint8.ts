/**
 * Convert a vague "BufferSource" binary data into a more exploitable and known
 * `Uint8Array`.
 * @param {ArrayBufferView | BufferSource} bs
 * @returns {Uint8Array}
 */
export default function bufferSourceToUint8(
  bs: ArrayBufferView | BufferSource,
): Uint8Array {
  if (bs instanceof Uint8Array) {
    return bs;
  } else if (bs instanceof ArrayBuffer) {
    return new Uint8Array(bs);
  }
  return new Uint8Array(bs.buffer, bs.byteOffset, bs.byteLength);
}
