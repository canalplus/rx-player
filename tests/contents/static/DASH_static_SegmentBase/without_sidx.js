const BASE_URL =
  "http://" +
  __TEST_CONTENT_SERVER__.URL +
  ":" +
  __TEST_CONTENT_SERVER__.PORT +
  "/DASH_static_SegmentBase/media/";

export const withoutSidxManifestInfos = {
  url: BASE_URL + "without_sidx.mpd",
  transport: "dash",
  mediaUrl: BASE_URL + "without_sidx.mp4",
};

export const withoutSidxSegmentListManifestInfos = {
  ...withoutSidxManifestInfos,
  url: BASE_URL + "without_sidx_segment_list.mpd",
};
