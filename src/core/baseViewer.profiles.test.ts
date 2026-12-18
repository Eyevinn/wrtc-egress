import { parse } from "sdp-transform";

import { SfuProtocol, SfuEndpointDescription } from "./sfu/interface";
import { MediaStreamsInfo } from "./mediaStreamsInfo";
import { WhepViewer } from "../egress/whep/viewer";
import { WhppViewer } from "../egress/whpp/viewer";

const makeEndpointDescription = (): SfuEndpointDescription => ({
  "bundle-transport": {
    "rtcp-mux": true,
    ice: {
      ufrag: "ufrag",
      pwd: "password",
      candidates: [
        {
          generation: 0,
          component: 1,
          protocol: "udp",
          port: 10000,
          ip: "192.0.2.1",
          foundation: "1",
          priority: 2130706431,
          type: "host",
          network: 1,
        },
      ],
    },
    dtls: {
      setup: "actpass",
      type: "sha-256",
      hash: "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
    },
  },
  audio: {
    ssrcs: [],
    "payload-type": {
      id: 111,
      name: "opus",
      clockrate: 48000,
      channels: 2,
      parameters: {},
      "rtcp-fbs": [],
    },
    "rtp-hdrexts": [],
  },
  video: {
    streams: [
      { id: "feedback", content: "video", sources: [{ main: 12345678 }] },
    ],
    "payload-types": [
      {
        id: 100,
        name: "VP8",
        clockrate: 90000,
        parameters: {},
        "rtcp-fbs": [{ type: "nack", subtype: "pli" }],
      },
    ],
    "rtp-hdrexts": [
      { id: 3, uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time" },
    ],
  },
});

const makeSfuProtocol = (): SfuProtocol => ({
  log: () => {},
  allocateEndpoint: async () => makeEndpointDescription(),
  configureEndpoint: async () => {},
});

const makeMediaStreams = (): MediaStreamsInfo => ({
  audio: {
    ssrcs: [{ ssrc: "1111", cname: "cname", mslabel: "stream", label: "audio" }],
  },
  video: {
    ssrcs: [{ ssrc: "2222", cname: "cname", mslabel: "stream", label: "video" }],
    ssrcGroups: [],
  },
});

const viewers: [string, () => Promise<string>][] = [
  [
    "WhepViewer",
    async () =>
      new WhepViewer("channel", "resource", makeSfuProtocol(), makeMediaStreams()).generateOfferResponse(),
  ],
  [
    "WhppViewer",
    async () =>
      (await new WhppViewer("channel", "resource", makeSfuProtocol(), makeMediaStreams()).generateOfferResponse())
        .offer,
  ],
];

describe.each(viewers)("%s offer m-line profiles", (_name, generateOffer) => {
  let logSpy: jest.SpyInstance;
  let sdp: string;

  beforeEach(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    sdp = await generateOffer();
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("uses UDP/TLS/RTP/SAVPF on every audio and video m-line", () => {
    const rtpMedia = parse(sdp).media.filter((m) => m.type === "audio" || m.type === "video");
    expect(rtpMedia).toHaveLength(3);
    for (const m of rtpMedia) {
      expect(m.protocol).toBe("UDP/TLS/RTP/SAVPF");
    }
    expect(sdp).not.toMatch(/^m=\S+ \d+ RTP\/SAVPF/m);
  });

  it("emits sctp-port and max-message-size on the data m-line, without sctpmap or direction", () => {
    // @types/sdp-transform does not declare sctpPort/maxMessageSize, but parse() emits them
    const app = parse(sdp).media.find((m) => m.type === "application") as ReturnType<
      typeof parse
    >["media"][number] & { sctpPort?: number; maxMessageSize?: number };
    expect(app).toBeDefined();
    expect(app.protocol).toBe("UDP/DTLS/SCTP");
    expect(app.payloads).toBe("webrtc-datachannel");
    expect(app.sctpPort).toBe(5000);
    expect(app.maxMessageSize).toBe(262144);
    expect(app.sctpmap).toBeUndefined();
    expect(app.direction).toBeUndefined();
    expect(sdp).toContain("m=application 9 UDP/DTLS/SCTP webrtc-datachannel");
    expect(sdp).not.toContain("a=sctpmap");
  });

  it("keeps the BUNDLE group and the m-line order", () => {
    const parsed = parse(sdp);
    expect(parsed.groups[0].type).toBe("BUNDLE");
    expect(parsed.groups[0].mids).toBe("0 1 2 3");
    expect(parsed.media.map((m) => `${m.type}:${m.mid}`)).toEqual([
      "video:0",
      "application:1",
      "audio:2",
      "video:3",
    ]);
  });
});
