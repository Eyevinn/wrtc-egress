import { parse } from "sdp-transform";

import { WhepViewer } from "../egress/whep/viewer";
import { MediaStreamsInfo } from "./mediaStreamsInfo";
import { SfuEndpointDescription, SfuProtocol } from "./sfu/interface";

const OPUS_PARAMETERS = { minptime: 10, useinbandfec: 1 };

function makeEndpointDescription(): SfuEndpointDescription {
  return {
    "bundle-transport": {
      "rtcp-mux": true,
      ice: {
        ufrag: "ufrag",
        pwd: "pwd",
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
          },
        ],
      },
      dtls: {
        setup: "actpass",
        type: "sha-256",
        hash: "AA:BB:CC:DD",
      },
    },
    audio: {
      ssrcs: [],
      "payload-type": {
        id: 111,
        name: "opus",
        clockrate: 48000,
        channels: 2,
        parameters: { ...OPUS_PARAMETERS },
      },
      "rtp-hdrexts": [],
    },
    video: {
      streams: [{ sources: [{ main: 1234 }], id: "feedback", content: "video" }],
      "payload-types": [
        {
          id: 100,
          name: "VP8",
          clockrate: 90000,
          parameters: {},
          "rtcp-fbs": [],
        },
      ],
      "rtp-hdrexts": [],
    },
  };
}

function makeMediaStreams(fmtp?: string): MediaStreamsInfo {
  const audio: MediaStreamsInfo["audio"] = {
    ssrcs: [
      { ssrc: "5555", cname: "cname", mslabel: "mslabel", label: "audiolabel" },
    ],
  };
  if (fmtp !== undefined) {
    audio.fmtp = fmtp;
  }
  return { audio, video: { ssrcs: [], ssrcGroups: [] } };
}

function makeSfu(): SfuProtocol & {
  allocateEndpoint: jest.Mock;
  configureEndpoint: jest.Mock;
} {
  return {
    log: jest.fn(),
    allocateEndpoint: jest.fn().mockResolvedValue(makeEndpointDescription()),
    configureEndpoint: jest.fn().mockResolvedValue(undefined),
  };
}

async function audioFmtp(fmtp?: string) {
  const viewer = new WhepViewer("channel", "resource", makeSfu(), makeMediaStreams(fmtp));
  const offer = parse(await viewer.generateOfferResponse());
  const audio = offer.media.filter((m) => m.type === "audio");
  expect(audio).toHaveLength(1);
  return audio[0].fmtp;
}

function configParams(config: string): string[] {
  return config.split(";").map((p) => p.trim());
}

const ANSWER = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=ice-ufrag:answerufrag",
  "a=ice-pwd:answerpassword",
  "a=fingerprint:sha-256 11:22:33:44",
  "a=setup:active",
  "a=recvonly",
  "a=rtpmap:111 opus/48000/2",
  "",
].join("\r\n");

describe("BaseViewer Opus stereo fmtp (RFC 7587 section 7.1)", () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  test("carries publisher stereo and sprop-stereo over the SFU parameters", async () => {
    const fmtp = await audioFmtp("minptime=10;sprop-stereo=1;stereo=1;useinbandfec=1");
    expect(fmtp).toHaveLength(1);
    expect(fmtp[0].payload).toEqual(111);
    const params = configParams(fmtp[0].config);
    expect(params).toEqual(
      expect.arrayContaining(["minptime=10", "useinbandfec=1", "stereo=1", "sprop-stereo=1"]),
    );
    expect(params).toHaveLength(4);
  });

  test("leaves the fmtp line unchanged when the publisher fmtp is absent", async () => {
    const fmtp = await audioFmtp();
    expect(fmtp).toHaveLength(1);
    expect(fmtp[0].payload).toEqual(111);
    expect(fmtp[0].config).toEqual("minptime=10;useinbandfec=1");
  });

  test("ignores invalid stereo values and other publisher parameters", async () => {
    const fmtp = await audioFmtp("stereo=2;sprop-stereo=yes;maxaveragebitrate=510000");
    expect(fmtp).toHaveLength(1);
    expect(fmtp[0].config).toEqual("minptime=10;useinbandfec=1");
    expect(fmtp[0].config).not.toMatch(/stereo|maxaveragebitrate/);
  });

  test("does not mutate the SFU payload type parameters sent to configureEndpoint", async () => {
    const sfu = makeSfu();
    const viewer = new WhepViewer(
      "channel",
      "resource",
      sfu,
      makeMediaStreams("minptime=10;sprop-stereo=1;stereo=1;useinbandfec=1"),
    );
    await viewer.generateOfferResponse();
    const allocated: SfuEndpointDescription = await sfu.allocateEndpoint.mock.results[0].value;
    await viewer.handleAnswerRequest(ANSWER);

    expect(sfu.configureEndpoint).toHaveBeenCalledTimes(1);
    const configured: SfuEndpointDescription = sfu.configureEndpoint.mock.calls[0][2];
    expect(configured.audio["payload-type"].parameters).toEqual(OPUS_PARAMETERS);
    expect(configured.audio["payload-type"].parameters).toEqual(
      allocated.audio["payload-type"].parameters,
    );
  });
});
