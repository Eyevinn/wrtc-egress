import { parse } from "sdp-transform";

import { WhepViewer, InvalidOfferError } from "./viewer";
import { SfuEndpointDescription, SfuProtocol } from "../../core/sfu/interface";
import { MediaStreamsInfo } from "../../core/mediaStreamsInfo";

const VIDEO_SSRC = "1111";
const VIDEO_RTX_SSRC = "2222";
const AUDIO_SSRC = "3333";

const mediaStreams: MediaStreamsInfo = {
  audio: {
    ssrcs: [
      {
        ssrc: AUDIO_SSRC,
        cname: "ingestcname",
        mslabel: "ingeststream",
        label: "audiotrack",
      },
    ],
  },
  video: {
    ssrcs: [
      {
        ssrc: VIDEO_SSRC,
        cname: "ingestcname",
        mslabel: "ingeststream",
        label: "videotrack",
      },
      {
        ssrc: VIDEO_RTX_SSRC,
        cname: "ingestcname",
        mslabel: "ingeststream",
        label: "videotrack",
      },
    ],
    ssrcGroups: [{ semantics: "FID", ssrcs: [VIDEO_SSRC, VIDEO_RTX_SSRC] }],
  },
};

function sfuEndpointDescription(): SfuEndpointDescription {
  return {
    "bundle-transport": {
      "rtcp-mux": true,
      ice: {
        ufrag: "sfuufrag",
        pwd: "sfupassword0123456789",
        candidates: [
          {
            generation: 0,
            component: 1,
            protocol: "udp",
            port: 10000,
            ip: "192.0.2.1",
            foundation: "1",
            priority: 2113667327,
            type: "host",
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
      ssrcs: [12345],
      "payload-type": {
        id: 111,
        name: "opus",
        clockrate: 48000,
        channels: 2,
        parameters: { minptime: "10", useinbandfec: "1" },
        "rtcp-fbs": [],
      },
      "rtp-hdrexts": [
        { id: 1, uri: "urn:ietf:params:rtp-hdrext:ssrc-audio-level" },
        {
          id: 3,
          uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
        },
      ],
    },
    video: {
      streams: [
        {
          sources: [{ main: 54321, feedback: 54322 }],
          id: "feedback",
          content: "video",
        },
      ],
      "payload-types": [
        {
          id: 100,
          name: "VP8",
          clockrate: 90000,
          parameters: {},
          "rtcp-fbs": [
            { type: "goog-remb", subtype: undefined },
            { type: "nack", subtype: undefined },
            { type: "nack", subtype: "pli" },
          ],
        },
        {
          id: 96,
          name: "rtx",
          clockrate: 90000,
          parameters: { apt: "100" },
          "rtcp-fbs": [],
        },
      ],
      "rtp-hdrexts": [
        {
          id: 3,
          uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
        },
        { id: 4, uri: "urn:3gpp:video-orientation" },
      ],
    },
    // SMB specific data section
    ...({ data: { port: 5000 } } as any),
  };
}

const sessionHeader = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
];

const transportLines = [
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:clnt",
  "a=ice-pwd:clientpassword0123456789",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22",
  "a=setup:actpass",
  "a=candidate:1 1 udp 2122260223 198.51.100.7 54321 typ host generation 0 network-id 1",
];

function videoSection(mid: string, direction = "recvonly"): string[] {
  return [
    "m=video 9 UDP/TLS/RTP/SAVPF 96 97 98",
    ...transportLines,
    `a=mid:${mid}`,
    "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
    "a=extmap:3 urn:3gpp:video-orientation",
    "a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay",
    `a=${direction}`,
    "a=rtcp-mux",
    "a=rtcp-rsize",
    "a=rtpmap:96 VP8/90000",
    "a=rtcp-fb:96 goog-remb",
    "a=rtcp-fb:96 transport-cc",
    "a=rtcp-fb:96 nack",
    "a=rtcp-fb:96 nack pli",
    "a=rtpmap:97 rtx/90000",
    "a=fmtp:97 apt=96",
    "a=rtpmap:98 VP9/90000",
    "a=fmtp:98 profile-id=0",
  ];
}

function audioSection(mid: string, direction = "recvonly"): string[] {
  return [
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
    ...transportLines,
    `a=mid:${mid}`,
    "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
    "a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
    `a=${direction}`,
    "a=rtcp-mux",
    "a=rtpmap:111 opus/48000/2",
    "a=rtcp-fb:111 transport-cc",
    "a=fmtp:111 minptime=10;stereo=1;useinbandfec=1",
    "a=rtpmap:63 red/48000/2",
    "a=fmtp:63 111/111",
    "a=rtpmap:9 G722/8000",
  ];
}

function applicationSection(mid: string): string[] {
  return [
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    ...transportLines.filter((line) => !line.startsWith("a=rtcp:")),
    `a=mid:${mid}`,
    "a=sctp-port:5000",
    "a=max-message-size:262144",
  ];
}

function makeOffer(sections: string[][]): string {
  const mids = sections.map((section) =>
    section.find((line) => line.startsWith("a=mid:")).substring(6),
  );
  return (
    [
      ...sessionHeader,
      `a=group:BUNDLE ${mids.join(" ")}`,
      "a=msid-semantic: WMS",
      ...sections.flat(),
    ].join("\r\n") + "\r\n"
  );
}

const browserOffer = makeOffer([videoSection("0"), audioSection("1")]);

function stubSfu() {
  const sfu = {
    log: jest.fn(),
    allocateEndpoint: jest.fn(async () => sfuEndpointDescription()),
    configureEndpoint: jest.fn(
      async (
        _conferenceId: string,
        _endpointId: string,
        _description: SfuEndpointDescription,
      ) => {},
    ),
  };
  return sfu;
}

function makeViewer(sfu: SfuProtocol) {
  const viewer = new WhepViewer("channel", "resource", sfu, mediaStreams);
  jest.spyOn(viewer as any, "log").mockImplementation(() => {});
  jest.spyOn(viewer as any, "error").mockImplementation(() => {});
  return viewer;
}

describe("WhepViewer.generateAnswerResponse", () => {
  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  test("answers a browser recvonly offer", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const onConnect = jest.fn();
    viewer.on("connect", onConnect);

    const answer = parse(await viewer.generateAnswerResponse(browserOffer));

    // mids and order match the offer
    expect(answer.media.map((m) => String(m.mid))).toEqual(["0", "1"]);
    expect(answer.media.map((m) => m.type)).toEqual(["video", "audio"]);
    expect(answer.groups).toEqual([{ type: "BUNDLE", mids: "0 1" }]);

    // every m-line sendonly, rtcp-mux, one shared msid
    for (const media of answer.media) {
      expect(media.port).toEqual(9);
      expect(media.direction).toEqual("sendonly");
      expect(media.rtcpMux).toEqual("rtcp-mux");
      expect(media.setup).toEqual("passive");
      expect(media.iceUfrag).toEqual("sfuufrag");
      expect(media.fingerprint.type).toEqual("sha-256");
    }
    const streamIds = answer.media.map((m) => m.msid.split(" ")[0]);
    expect(new Set(streamIds)).toEqual(new Set(["ingeststream"]));

    // VP8 answered on the client's PT 96, with rtx on the client's PT 97
    const video = answer.media[0];
    expect(String(video.payloads)).toEqual("96 97");
    expect(video.rtp).toEqual([
      { payload: 96, codec: "VP8", rate: 90000 },
      { payload: 97, codec: "rtx", rate: 90000 },
    ]);
    expect(video.fmtp).toEqual([{ payload: 97, config: "apt=96" }]);
    expect(video.rtcpFb.map((fb) => `${fb.type} ${fb.subtype || ""}`.trim()))
      .toEqual(["goog-remb", "nack", "nack pli"]);
    expect(video.ext).toEqual([
      {
        value: 2,
        uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
      },
      { value: 3, uri: "urn:3gpp:video-orientation" },
    ]);
    expect(video.ssrcGroups).toEqual([
      { semantics: "FID", ssrcs: `${VIDEO_SSRC} ${VIDEO_RTX_SSRC}` },
    ]);

    // opus fmtp preserved
    const audio = answer.media[1];
    expect(String(audio.payloads)).toEqual("111");
    expect(audio.fmtp).toEqual([
      { payload: 111, config: "minptime=10;stereo=1;useinbandfec=1" },
    ]);
    expect(audio.ext.map((e) => e.value)).toEqual([1, 2]);

    // SFU allocated as ICE controlled, audio + video, no data
    expect(sfu.allocateEndpoint).toHaveBeenCalledWith(
      "resource",
      viewer.getId(),
      true,
      true,
      false,
      false,
    );

    // SFU configured with the client's PT numbers, extmap ids and transport
    expect(sfu.configureEndpoint).toHaveBeenCalledTimes(1);
    const configured: SfuEndpointDescription =
      sfu.configureEndpoint.mock.calls[0][2];
    expect(configured.video["payload-types"].map((pt) => pt.id)).toEqual([
      96, 97,
    ]);
    expect(configured.video["payload-types"][1].parameters.apt).toEqual(96);
    expect(configured.video["rtp-hdrexts"]).toEqual([
      {
        id: 2,
        uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
      },
      { id: 3, uri: "urn:3gpp:video-orientation" },
    ]);
    expect(configured.audio["payload-type"].id).toEqual(111);
    expect(configured.audio.ssrcs).toEqual([]);
    const transport = configured["bundle-transport"];
    expect(transport.ice.ufrag).toEqual("clnt");
    expect(transport.ice.pwd).toEqual("clientpassword0123456789");
    expect(transport.dtls.setup).toEqual("active");
    expect(transport.dtls.type).toEqual("sha-256");
    expect(transport.ice.candidates).toHaveLength(1);
    expect(transport.ice.candidates[0].ip).toEqual("198.51.100.7");

    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  test("omits rtx and the FID group when the client does not offer rtx", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const noRtx = videoSection("0")
      .filter((line) => !line.includes(":97 "))
      .map((line) => line.replace(" 96 97 98", " 96 98"));

    const answer = parse(
      await viewer.generateAnswerResponse(makeOffer([noRtx])),
    );
    const video = answer.media[0];
    expect(String(video.payloads)).toEqual("96");
    expect(video.ssrcGroups).toBeUndefined();
    expect(video.ssrcs.every((s) => s.id.toString() === VIDEO_SSRC)).toBe(
      true,
    );
    const configured: SfuEndpointDescription =
      sfu.configureEndpoint.mock.calls[0][2];
    expect(configured.video["payload-types"].map((pt) => pt.id)).toEqual([96]);
    expect(configured.audio).toBeUndefined();
  });

  test("rejects a second video m-line with port 0 and no rtpmap", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const offer = makeOffer([
      videoSection("0"),
      audioSection("1"),
      videoSection("2"),
    ]);

    const answer = parse(await viewer.generateAnswerResponse(offer));
    expect(answer.media.map((m) => String(m.mid))).toEqual(["0", "1", "2"]);
    const rejected = answer.media[2];
    expect(rejected.port).toEqual(0);
    expect(rejected.rtp).toEqual([]);
    expect(rejected.fmtp).toEqual([]);
    expect(answer.groups[0].mids).toEqual("0 1");
  });

  test("accepts an application m-line when data is allocated", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const offer = makeOffer([
      videoSection("0"),
      audioSection("1"),
      applicationSection("2"),
    ]);

    const answer = parse(await viewer.generateAnswerResponse(offer));
    expect(sfu.allocateEndpoint.mock.calls[0].slice(2)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    const data: any = answer.media[2];
    expect(data.port).toEqual(9);
    expect(data.sctpPort).toEqual(5000);
    expect(answer.groups[0].mids).toEqual("0 1 2");
  });

  test("throws InvalidOfferError for an offer with only an application m-line", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    await expect(
      viewer.generateAnswerResponse(makeOffer([applicationSection("0")])),
    ).rejects.toBeInstanceOf(InvalidOfferError);
    expect(sfu.allocateEndpoint).not.toHaveBeenCalled();
  });

  test("throws InvalidOfferError for an offer with a sendonly m-line", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const offer = makeOffer([videoSection("0"), audioSection("1", "sendonly")]);
    await expect(viewer.generateAnswerResponse(offer)).rejects.toBeInstanceOf(
      InvalidOfferError,
    );
    expect(sfu.allocateEndpoint).not.toHaveBeenCalled();
  });

  test("throws InvalidOfferError for an unparseable offer", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    await expect(
      viewer.generateAnswerResponse("not an sdp"),
    ).rejects.toBeInstanceOf(InvalidOfferError);
  });

  test("throws InvalidOfferError when no m-line has a common codec", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const vp9Only = videoSection("0")
      .filter((line) => !line.includes(":96 ") && !line.includes(":97 "))
      .map((line) => line.replace(" 96 97 98", " 98"));
    await expect(
      viewer.generateAnswerResponse(makeOffer([vp9Only])),
    ).rejects.toBeInstanceOf(InvalidOfferError);
    expect(sfu.configureEndpoint).not.toHaveBeenCalled();
  });

  test("accepts only the first application m-line", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const offer = makeOffer([
      videoSection("0"),
      audioSection("1"),
      applicationSection("2"),
      applicationSection("3"),
    ]);

    const answer = parse(await viewer.generateAnswerResponse(offer));
    expect(answer.media.map((m) => String(m.mid))).toEqual([
      "0",
      "1",
      "2",
      "3",
    ]);
    expect(answer.media[2].port).toEqual(9);
    const rejected = answer.media[3];
    expect(rejected.type).toEqual("application");
    expect(rejected.port).toEqual(0);
    expect(answer.groups[0].mids).toEqual("0 1 2");
  });

  test("throws InvalidOfferError when the first accepted m-line lacks a fingerprint", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    // The first m-line is rejected (no common codec) and is the only one that
    // carries a fingerprint; the accepted audio m-line has none and there is
    // none at session level.
    const vp9Only = videoSection("0")
      .filter((line) => !line.includes(":96 ") && !line.includes(":97 "))
      .map((line) => line.replace(" 96 97 98", " 98"));
    const audioNoFingerprint = audioSection("1").filter(
      (line) => !line.startsWith("a=fingerprint:"),
    );
    const offer = makeOffer([vp9Only, audioNoFingerprint]);

    await expect(viewer.generateAnswerResponse(offer)).rejects.toBeInstanceOf(
      InvalidOfferError,
    );
    expect(sfu.configureEndpoint).not.toHaveBeenCalled();
  });

  test("takes the transport from the first accepted m-line", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    // The first m-line is rejected and has no transport of its own; the
    // accepted audio m-line carries ICE credentials and the fingerprint.
    const vp9NoTransport = videoSection("0")
      .filter((line) => !line.includes(":96 ") && !line.includes(":97 "))
      .filter(
        (line) =>
          !line.startsWith("a=fingerprint:") &&
          !line.startsWith("a=ice-ufrag:") &&
          !line.startsWith("a=ice-pwd:"),
      )
      .map((line) => line.replace(" 96 97 98", " 98"));
    const audioFingerprint =
      "sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
    const audio = audioSection("1").map((line) =>
      line.startsWith("a=fingerprint:")
        ? `a=fingerprint:${audioFingerprint}`
        : line,
    );

    const answer = parse(
      await viewer.generateAnswerResponse(makeOffer([vp9NoTransport, audio])),
    );
    expect(answer.media[0].port).toEqual(0);
    expect(answer.media[1].port).toEqual(9);
    const transport: any =
      sfu.configureEndpoint.mock.calls[0][2]["bundle-transport"];
    expect(transport.dtls.hash).toEqual(audioFingerprint.split(" ")[1]);
    expect(transport.ice.ufrag).toEqual("clnt");
  });
});

describe("WhepViewer server-offer path", () => {
  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  test("allocates as ICE controlling and keeps the SFU payload types", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    const offer = parse(await viewer.generateOfferResponse());
    expect(sfu.allocateEndpoint).toHaveBeenCalledWith(
      "resource",
      viewer.getId(),
      true,
      true,
      true,
      true,
    );
    expect(offer.media.map((m) => String(m.mid))).toEqual(["0", "1", "2", "3"]);
    expect(String(offer.media[3].payloads)).toEqual("100 96");
  });

  test("configures the SFU with the client transport from a browser answer", async () => {
    const sfu = stubSfu();
    const viewer = makeViewer(sfu);
    await viewer.generateOfferResponse();

    const browserAnswer =
      [
        ...sessionHeader,
        "a=group:BUNDLE 0 1",
        "a=msid-semantic: WMS",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "c=IN IP4 0.0.0.0",
        "a=rtcp:9 IN IP4 0.0.0.0",
        "a=candidate:842163049 1 udp 2122260223 198.51.100.7 54321 typ host generation 0 network-id 1",
        "a=ice-ufrag:brws",
        "a=ice-pwd:browserpassword0123456789",
        "a=ice-options:trickle",
        "a=fingerprint:sha-256 12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0",
        "a=setup:active",
        "a=mid:0",
        "a=recvonly",
        "a=rtcp-mux",
        "a=rtpmap:111 opus/48000/2",
        "m=video 9 UDP/TLS/RTP/SAVPF 100",
        "c=IN IP4 0.0.0.0",
        "a=ice-ufrag:brws",
        "a=ice-pwd:browserpassword0123456789",
        "a=setup:active",
        "a=mid:1",
        "a=recvonly",
        "a=rtcp-mux",
        "a=rtpmap:100 VP8/90000",
      ].join("\r\n") + "\r\n";

    await viewer.handleAnswerRequest(browserAnswer);

    expect(sfu.configureEndpoint).toHaveBeenCalledTimes(1);
    const [conferenceId, endpointId, configured] =
      sfu.configureEndpoint.mock.calls[0];
    expect(conferenceId).toEqual("resource");
    expect(endpointId).toEqual(viewer.getId());
    expect(configured.audio.ssrcs).toEqual([]);
    const transport = configured["bundle-transport"];
    expect(transport.ice.ufrag).toEqual("brws");
    expect(transport.ice.pwd).toEqual("browserpassword0123456789");
    expect(transport.dtls.type).toEqual("sha-256");
    expect(transport.dtls.hash).toEqual(
      "12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0",
    );
    expect(transport.dtls.setup).toEqual("active");
    expect(transport.ice.candidates).toHaveLength(1);
    expect(transport.ice.candidates[0]).toEqual({
      generation: 0,
      component: 1,
      protocol: "udp",
      port: 54321,
      ip: "198.51.100.7",
      foundation: "842163049",
      priority: 2122260223,
      type: "host",
      network: 1,
    });
  });
});
