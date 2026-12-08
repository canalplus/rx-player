import { afterEach, beforeEach, describe, expect, it } from "vitest";
import RxPlayer from "../../../dist/es2017";
import { EMBEDDED_DASH_WASM } from "../../../dist/es2017/__GENERATED_CODE/index.js";
import { MULTI_THREAD } from "../../../dist/es2017/features/list/index.js";
import {
  withoutSidxManifestInfos,
  withoutSidxSegmentListManifestInfos,
} from "../../contents/static/DASH_static_SegmentBase";
import TestWorkerEmbed from "../../embedded_worker_bundle";
import { checkAfterSleepWithBackoff } from "../../utils/checkAfterSleepWithBackoff.js";
import waitForPlayerState from "../../utils/waitForPlayerState";

runSegmentBaseWithoutSidxTests();
runSegmentBaseWithoutSidxTests({ multithread: true });

function runSegmentBaseWithoutSidxTests({ multithread = false } = {}) {
  let title = "DASH SegmentBase without sidx";
  if (multithread) {
    RxPlayer.addFeatures([MULTI_THREAD]);
    title += " with worker";
  }

  describe(title, () => {
    let player;
    let requestedSegments;

    beforeEach(() => {
      player = new RxPlayer({ stopAtEnd: false });
      requestedSegments = [];
      if (multithread) {
        player.attachWorker({
          workerUrl: TestWorkerEmbed,
          dashWasmUrl: EMBEDDED_DASH_WASM,
        });
        const workerInterface = player.getWorkerInterface();
        expect(workerInterface).not.toBeNull();
        workerInterface.addMessageListener("segment-loader", (info) => {
          requestedSegments.push(info);
        });
      }
    });

    afterEach(() => {
      player.dispose();
    });

    it("should play a whole MP4 file through to the end", async () => {
      await loadContent(withoutSidxManifestInfos);
      expect(requestedSegments).toHaveLength(1);
      expect(requestedSegments[0].url).toBe(withoutSidxManifestInfos.mediaUrl);
      expect(requestedSegments[0].byteRanges).toBeUndefined();
      expect(requestedSegments[0].isInit).toBe(false);
      await playToEnd();
      expect(requestedSegments).toHaveLength(1);
    }, 30000);

    it("should play the same video through to the end with SegmentList", async () => {
      await loadContent(withoutSidxSegmentListManifestInfos);
      await playToEnd();
    }, 30000);

    async function loadContent({ url, transport }) {
      const loaded = waitForPlayerState(player, "LOADED", ["LOADING"]);
      player.loadVideo({
        url,
        transport,
        mode: multithread ? "multithread" : "main",
        segmentLoader: {
          fn: (info, callbacks) => {
            requestedSegments.push(info);
            callbacks.fallback();
          },
          workerId: "default-segment-loader",
        },
      });
      await loaded;
      expect(player.getCurrentModeInformation().useWorker).toBe(multithread);
    }

    async function playToEnd() {
      const mediaElement = player.getVideoElement();
      const startTime = mediaElement.currentTime;
      await player.play();
      await checkAfterSleepWithBackoff({ stepMs: 100, maxTimeMs: 5000 }, () => {
        expect(player.getError()).toBeNull();
        expect(mediaElement.currentTime).toBeGreaterThan(startTime);
        expect(mediaElement.buffered.length).toBeGreaterThan(0);
      });
      player.seekTo(player.getMaximumPosition() - 2.5);
      await checkAfterSleepWithBackoff({ stepMs: 100, maxTimeMs: 15000 }, () => {
        expect(player.getError()).toBeNull();
        expect(mediaElement.ended).toBe(true);
        expect(player.getPlayerState()).toBe("ENDED");
      });
    }
  });
}
