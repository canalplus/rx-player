import type { MainSourceBufferInterface } from "../../../src/mse/main_media_source_interface.ts";
import { SourceBufferType } from "../../../src/mse/types.ts";
import { makeMockedClass } from "./utils.ts";

export const DummyMainSourceBufferInterface = makeMockedClass<MainSourceBufferInterface>(
  {
    appendBuffer: notImplemented("appendBuffer"),
    remove: notImplemented("remove"),
    getBuffered: notImplemented("getBuffered"),
    abort: notImplemented("abort"),
    dispose: notImplemented("dispose"),
  },
  { type: SourceBufferType.Video, codec: "not implemented" },
);

function notImplemented(name: string): () => never {
  return () => {
    throw new Error(`${name} not implemented`);
  };
}
