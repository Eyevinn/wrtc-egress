import { parse, write, SessionDescription } from "sdp-transform";

import { BaseViewer } from "./baseViewer";
import { SfuEndpointDescription, SfuProtocol } from "./sfu/interface";
import { MediaStreamsInfo } from "./mediaStreamsInfo";
import {
  FEEDBACK_VIDEO_STREAM_ID,
  FEEDBACK_VIDEO_TRACK_ID,
  FEEDBACK_VIDEO_CNAME
} from "./feedbackVideo";
import * as pkg from "../index";

const FEEDBACK_SSRC = 222;

const endpointDescription = (): SfuEndpointDescription => ({
  "bundle-transport": {
    "rtcp-mux": true,
    ice: {
      ufrag: "ufrag",
      pwd: "pwd",
      candidates: [{
        generation: 0, component: 1, protocol: "udp", port: 10000,
        ip: "192.0.2.1", foundation: "1", priority: 100, type: "host"
      }]
    },
    dtls: { setup: "actpass", type: "sha-256", hash: "AA:BB:CC" }
  },
  audio: {
    ssrcs: [111],
    "payload-type": {
      id: 111, name: "opus", clockrate: 48000, channels: 2,
      parameters: { minptime: 10 }, "rtcp-fbs": []
    },
    "rtp-hdrexts": []
  },
  video: {
    streams: [{ sources: [{ main: FEEDBACK_SSRC }], id: "stream", content: "video" }],
    "payload-types": [{
      id: 100, name: "VP8", clockrate: 90000, parameters: {},
      "rtcp-fbs": [{ type: "nack", subtype: "pli" }]
    }],
    "rtp-hdrexts": []
  }
});

const mediaStreams: MediaStreamsInfo = {
  audio: { ssrcs: [{ ssrc: "1", cname: "cname", mslabel: "ingest-ms", label: "ingest-audio" }] },
  video: { ssrcs: [{ ssrc: "2", cname: "cname", mslabel: "ingest-ms", label: "ingest-video" }], ssrcGroups: [] }
};

const stubSfu: SfuProtocol = {
  log: () => undefined,
  allocateEndpoint: async () => endpointDescription(),
  configureEndpoint: async () => undefined
};

class TestViewer extends BaseViewer {
  protected log() {}
  offer(): SessionDescription {
    this.endpointDescription = endpointDescription();
    return this.createOffer();
  }
}

const createOffer = (): SessionDescription =>
  new TestViewer("channel", "resource", stubSfu, mediaStreams).offer();

const generateOffer = (): SessionDescription => parse(write(createOffer()));

describe("SFU feedback video m-line identifiers", () => {
  test("keep their established string values", () => {
    expect(FEEDBACK_VIDEO_STREAM_ID).toBe("feedbackvideomslabel");
    expect(FEEDBACK_VIDEO_TRACK_ID).toBe("feedbackvideolabel");
    expect(FEEDBACK_VIDEO_CNAME).toBe("feedbackvideocname");
  });

  test("are re-exported from the package entry point", () => {
    expect(pkg.FEEDBACK_VIDEO_STREAM_ID).toBe(FEEDBACK_VIDEO_STREAM_ID);
    expect(pkg.FEEDBACK_VIDEO_TRACK_ID).toBe(FEEDBACK_VIDEO_TRACK_ID);
    expect(pkg.FEEDBACK_VIDEO_CNAME).toBe(FEEDBACK_VIDEO_CNAME);
  });

  test("first m-line of the offer is the sendonly feedback video", () => {
    const offer = generateOffer();
    const first = offer.media[0];
    expect(first.type).toBe("video");
    expect(first.direction).toBe("sendonly");

    const msid = first.ssrcs.find(s => s.attribute === "msid");
    expect(msid).toBeDefined();
    expect(msid.id).toBe(FEEDBACK_SSRC);
    expect(msid.value).toBe(`${FEEDBACK_VIDEO_STREAM_ID} ${FEEDBACK_VIDEO_TRACK_ID}`);
    expect(first.ssrcs.find(s => s.attribute === "cname").value).toBe(FEEDBACK_VIDEO_CNAME);
  });

  test("msid-semantic token starts with the feedback stream id", () => {
    // sdp-transform only parses the first WMS token, so check the generated
    // offer object for the full token and the parsed SDP for the prefix.
    const offer = createOffer();
    expect(offer.msidSemantic.semantic).toBe("WMS");
    expect(offer.msidSemantic.token.startsWith(FEEDBACK_VIDEO_STREAM_ID)).toBe(true);
    expect(offer.msidSemantic.token).toBe(`${FEEDBACK_VIDEO_STREAM_ID} ingest-ms`);
    expect(generateOffer().msidSemantic.token.startsWith(FEEDBACK_VIDEO_STREAM_ID)).toBe(true);
  });
});
