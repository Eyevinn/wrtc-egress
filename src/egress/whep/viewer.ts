import { write, parse, SessionDescription } from "sdp-transform";

import { SfuProtocol } from "../../core/sfu/interface";
import { BaseViewer, InvalidOfferError } from "../../core/baseViewer";
import { Viewer } from "../../core/interface";
import { MediaStreamsInfo } from "../../core/mediaStreamsInfo";

export { InvalidOfferError };

const DEFAULT_SCTP_PORT = 5000;
const MAX_MESSAGE_SIZE = 262144;

function sameCodec(rtp: any, payloadType: any): boolean {
  return (
    rtp.codec.toLowerCase() === payloadType.name.toLowerCase() &&
    rtp.rate === payloadType.clockrate &&
    (rtp.encoding ? Number(rtp.encoding) : 1) ===
      (payloadType.channels ? payloadType.channels : 1)
  );
}

function fmtpOf(media: any, payload: number): string | undefined {
  const fmtp = (media.fmtp || []).find((f) => f.payload === payload);
  return fmtp ? fmtp.config : undefined;
}

function fmtpParameters(config?: string): { [key: string]: string } {
  const result = {};
  if (!config) {
    return result;
  }
  config.split(";").forEach((pair) => {
    const [key, value] = pair.trim().split("=");
    if (key) {
      result[key] = value;
    }
  });
  return result;
}

function parametersToFmtp(parameters?: any): string | undefined {
  const keys = parameters ? Object.keys(parameters) : [];
  if (keys.length === 0) {
    return undefined;
  }
  return keys.map((key) => `${key}=${parameters[key]}`).join(";");
}

function rejectedMedia(offered: any): any {
  return {
    mid: offered.mid,
    type: offered.type,
    port: 0,
    protocol: offered.protocol,
    payloads: offered.payloads,
    rtp: [],
    fmtp: [],
    direction: "inactive",
  };
}

/**
 * ICE credentials and DTLS fingerprint of an offered m-line, falling back to
 * the session level. Undefined if any of them is missing.
 */
function offeredTransport(
  media: any,
  session: any,
): { ufrag: string; pwd: string; fingerprint: any } | undefined {
  const ufrag = media.iceUfrag || session.iceUfrag;
  const pwd = media.icePwd || session.icePwd;
  const fingerprint = media.fingerprint || session.fingerprint;
  if (!ufrag || !pwd || !fingerprint) {
    return undefined;
  }
  return { ufrag, pwd, fingerprint };
}

function audioAccepted(media: any[]): boolean {
  return media.some((m) => m.type === "audio" && m.port !== 0);
}

function videoAccepted(media: any[]): boolean {
  return media.some((m) => m.type === "video" && m.port !== 0);
}

export class WhepViewer extends BaseViewer implements Viewer {
  constructor(
    channelId: string,
    resourceId: string,
    sfuProtocol: SfuProtocol,
    mediaStreams: MediaStreamsInfo,
  ) {
    super(channelId, resourceId, sfuProtocol, mediaStreams);
  }

  async generateOfferResponse(): Promise<string> {
    try {
      this.endpointDescription = await this.getSfuProtocol().allocateEndpoint(
        this.getResourceId(),
        this.getId(),
        true,
        true,
        true,
        true,
      );
      let offer = this.createOffer();
      this.emit("connect");
      return write(offer);
    } catch (exc) {
      this.error(exc);
      throw exc;
    }
  }

  /**
   * Answer a client-sent WHEP offer (draft-ietf-wish-whep §4.3.1).
   * The client is the offerer and therefore ICE controlling; the SFU endpoint
   * is allocated as ICE controlled and configured with the client's transport,
   * payload-type numbers and header extension ids.
   */
  async generateAnswerResponse(offer: string): Promise<string> {
    try {
      const parsedOffer = this.validateOffer(offer);
      const offeredMedia: any[] = parsedOffer.media;
      const hasKind = (kind: string) =>
        offeredMedia.some((m) => m.type === kind);

      this.endpointDescription = await this.getSfuProtocol().allocateEndpoint(
        this.getResourceId(),
        this.getId(),
        hasKind("audio"),
        hasKind("video"),
        hasKind("application"),
        false,
      );
      if (this.endpointDescription.audio) {
        this.endpointDescription.audio.ssrcs = [];
      }

      const offerSetup =
        offeredMedia.find((m) => m.setup)?.setup || parsedOffer["setup"];
      const answerSetup = offerSetup === "passive" ? "active" : "passive";
      const clientSetup = answerSetup === "passive" ? "active" : "passive";

      const streamId = this.answerStreamId();
      const answerMedia: any[] = [];
      let audioAnswered = false;
      let videoAnswered = false;
      let dataAnswered = false;
      let firstAccepted: any = undefined;

      for (const offered of offeredMedia) {
        let answered: any = undefined;
        if (offered.type === "audio" && !audioAnswered) {
          audioAnswered = true;
          answered = this.answerAudio(offered, streamId);
        } else if (offered.type === "video" && !videoAnswered) {
          videoAnswered = true;
          answered = this.answerVideo(offered, streamId);
        } else if (offered.type === "application" && !dataAnswered) {
          dataAnswered = true;
          answered = this.answerData(offered);
        }

        if (answered) {
          Object.assign(answered, this.localTransportAttributes(answerSetup));
          answered.mid = offered.mid;
          answered.port = 9;
          answered.connection = { version: 4, ip: "0.0.0.0" };
          answered.rtcpMux = "rtcp-mux";
          if (offered.type !== "application") {
            answered.direction = "sendonly";
            answered.rtcp = {
              port: 9,
              netType: "IN",
              ipVer: 4,
              address: "0.0.0.0",
            };
          }
          if (!firstAccepted) {
            firstAccepted = offered;
          }
          answerMedia.push(answered);
        } else {
          answerMedia.push(rejectedMedia(offered));
        }
      }

      const acceptedMids = answerMedia
        .filter((m) => m.port !== 0 && m.type !== "application")
        .map((m) => m.mid);
      if (acceptedMids.length === 0) {
        throw new InvalidOfferError(
          "No audio or video m-line in the offer could be accepted",
        );
      }

      // The SFU endpoint is configured only with the kinds that were answered
      if (this.endpointDescription.audio && !audioAccepted(answerMedia)) {
        delete this.endpointDescription.audio;
      }
      if (this.endpointDescription.video && !videoAccepted(answerMedia)) {
        delete this.endpointDescription.video;
      }

      // The bundle transport is the one of the first accepted m-line
      const clientTransport = offeredTransport(firstAccepted, parsedOffer);
      if (!clientTransport) {
        throw new InvalidOfferError(
          `m-line ${firstAccepted.mid} is missing ICE credentials or DTLS fingerprint`,
        );
      }
      const transport = this.endpointDescription["bundle-transport"];
      transport.dtls.type = clientTransport.fingerprint.type;
      transport.dtls.hash = clientTransport.fingerprint.hash;
      transport.dtls.setup = clientSetup;
      transport.ice.ufrag = clientTransport.ufrag;
      transport.ice.pwd = clientTransport.pwd;
      transport.ice.candidates = this.parseRemoteCandidates(
        firstAccepted.candidates,
      );

      await this.getSfuProtocol().configureEndpoint(
        this.getResourceId(),
        this.getId(),
        this.endpointDescription,
      );

      const answer: SessionDescription = {
        version: 0,
        origin: {
          username: "-",
          sessionId: "2438602337097565327",
          sessionVersion: 2,
          netType: "IN",
          ipVer: 4,
          address: "127.0.0.1",
        },
        name: "-",
        timing: { start: 0, stop: 0 },
        groups: [
          {
            type: "BUNDLE",
            mids: answerMedia
              .filter((m) => m.port !== 0)
              .map((m) => m.mid)
              .join(" "),
          },
        ],
        msidSemantic: { semantic: "WMS", token: streamId },
        media: answerMedia,
      };

      this.emit("connect");
      return write(answer);
    } catch (exc) {
      this.error(exc);
      throw exc;
    }
  }

  private validateOffer(offer: string): SessionDescription {
    let parsedOffer: SessionDescription;
    try {
      parsedOffer = parse(offer || "");
    } catch (exc) {
      throw new InvalidOfferError(`Failed to parse SDP offer: ${exc}`);
    }
    if (!parsedOffer || !parsedOffer.media || parsedOffer.media.length === 0) {
      throw new InvalidOfferError("SDP offer has no m-lines");
    }
    if (
      !parsedOffer.media.some((m) => m.type === "audio" || m.type === "video")
    ) {
      throw new InvalidOfferError("SDP offer has no audio or video m-line");
    }
    const sessionDirection = parsedOffer["direction"];
    for (const media of parsedOffer.media) {
      const direction = media.direction || sessionDirection;
      if (direction === "sendonly" || direction === "inactive") {
        throw new InvalidOfferError(
          `m-line ${media.mid} has unsupported direction ${direction}`,
        );
      }
      if (media.mid === undefined) {
        throw new InvalidOfferError("SDP offer m-line without a=mid");
      }
    }
    // Early check before allocation; the transport of the first accepted
    // m-line is validated again once it is known.
    if (!parsedOffer.media.some((m) => offeredTransport(m, parsedOffer))) {
      throw new InvalidOfferError(
        "SDP offer is missing ICE credentials or DTLS fingerprint",
      );
    }
    return parsedOffer;
  }

  private answerStreamId(): string {
    if (this.mediaStreams.audio.ssrcs.length !== 0) {
      return this.mediaStreams.audio.ssrcs[0].mslabel;
    }
    if (this.mediaStreams.video.ssrcs.length !== 0) {
      return this.mediaStreams.video.ssrcs[0].mslabel;
    }
    return "-";
  }

  private answerExtensions(offered: any, sfuExtensions?: any[]): any[] {
    return (offered.ext || [])
      .filter((ext) =>
        (sfuExtensions || []).some((sfuExt) => sfuExt.uri === ext.uri),
      )
      .map((ext) => ({ id: ext.value, uri: ext.uri }));
  }

  private answerAudio(offered: any, streamId: string): any | undefined {
    const audio = this.endpointDescription.audio;
    const ingest = this.mediaStreams.audio.ssrcs[0];
    if (!audio || !ingest) {
      return undefined;
    }
    const sfuPayloadType = audio["payload-type"];
    const offeredRtp = (offered.rtp || []).find((rtp) =>
      sameCodec(rtp, sfuPayloadType),
    );
    if (!offeredRtp) {
      return undefined;
    }
    const payload = offeredRtp.payload;
    audio["payload-type"] = { ...sfuPayloadType, id: payload };
    const extensions = this.answerExtensions(offered, audio["rtp-hdrexts"]);
    audio["rtp-hdrexts"] = extensions;

    const fmtp =
      fmtpOf(offered, payload) || parametersToFmtp(sfuPayloadType.parameters);
    const trackId = ingest.label || "audio";
    return {
      type: "audio",
      protocol: offered.protocol,
      payloads: payload.toString(),
      rtp: [
        {
          payload: payload,
          codec: offeredRtp.codec,
          rate: offeredRtp.rate,
          encoding: offeredRtp.encoding,
        },
      ],
      fmtp: fmtp ? [{ payload: payload, config: fmtp }] : [],
      rtcpFb: [],
      ext: extensions.map((ext) => ({ value: ext.id, uri: ext.uri })),
      msid: `${streamId} ${trackId}`,
      ssrcs: [
        { id: ingest.ssrc, attribute: "cname", value: ingest.cname },
        {
          id: ingest.ssrc,
          attribute: "msid",
          value: `${streamId} ${trackId}`,
        },
      ],
    };
  }

  private videoPayloadTypes(): any[] {
    const video = this.endpointDescription.video;
    if (this.mediaStreams.video.codec === "H264") {
      // Same override as createOffer: the ingest is H264 and is forwarded as is
      return [
        {
          id: 96,
          clockrate: 90000,
          name: "H264",
          parameters: {},
          "rtcp-fbs": [
            { type: "goog-remb", subtype: undefined },
            { type: "nack", subtype: undefined },
            { subtype: "pli", type: "nack" },
          ],
        },
      ];
    }
    return video["payload-types"];
  }

  private answerVideo(offered: any, streamId: string): any | undefined {
    const video = this.endpointDescription.video;
    const ingestMsLabel =
      this.mediaStreams.video.ssrcs.length !== 0
        ? this.mediaStreams.video.ssrcs[0].mslabel
        : undefined;
    if (!video || ingestMsLabel === undefined) {
      return undefined;
    }

    const sfuPayloadTypes = this.videoPayloadTypes();
    const offeredRtp: any[] = offered.rtp || [];
    let chosen: { sfu: any; rtp: any } = undefined;
    for (const sfuPayloadType of sfuPayloadTypes) {
      if (sfuPayloadType.name.toLowerCase() === "rtx") {
        continue;
      }
      const candidates = offeredRtp.filter((rtp) =>
        sameCodec(rtp, sfuPayloadType),
      );
      // For H264 prefer packetization-mode=1 when several are offered
      const rtp =
        candidates.find(
          (c) =>
            fmtpParameters(fmtpOf(offered, c.payload))["packetization-mode"] ===
            "1",
        ) || candidates[0];
      if (rtp) {
        chosen = { sfu: sfuPayloadType, rtp: rtp };
        break;
      }
    }
    if (!chosen) {
      return undefined;
    }
    const payload = chosen.rtp.payload;

    const sfuRtx = sfuPayloadTypes.find(
      (pt) =>
        pt.name.toLowerCase() === "rtx" &&
        (!pt.parameters ||
          pt.parameters.apt === undefined ||
          Number(pt.parameters.apt) === chosen.sfu.id),
    );
    const offeredRtx = sfuRtx
      ? offeredRtp.find(
          (rtp) =>
            rtp.codec.toLowerCase() === "rtx" &&
            Number(fmtpParameters(fmtpOf(offered, rtp.payload)).apt) ===
              payload,
        )
      : undefined;

    const offeredFbs = (offered.rtcpFb || []).filter(
      (fb) => fb.payload === payload || fb.payload === "*",
    );
    const commonFbs = (chosen.sfu["rtcp-fbs"] || []).filter((sfuFb) =>
      offeredFbs.some(
        (fb) =>
          fb.type === sfuFb.type &&
          (fb.subtype || undefined) === (sfuFb.subtype || undefined),
      ),
    );

    const mainPayloadType = {
      ...chosen.sfu,
      id: payload,
      "rtcp-fbs": commonFbs,
    };
    const payloadTypes: any[] = [mainPayloadType];
    if (offeredRtx) {
      payloadTypes.push({
        ...sfuRtx,
        id: offeredRtx.payload,
        parameters: { ...(sfuRtx.parameters || {}), apt: payload },
      });
    }
    video["payload-types"] = payloadTypes;
    const extensions = this.answerExtensions(offered, video["rtp-hdrexts"]);
    video["rtp-hdrexts"] = extensions;

    const fmtp: any[] = [];
    const mainFmtp =
      fmtpOf(offered, payload) || parametersToFmtp(chosen.sfu.parameters);
    if (mainFmtp) {
      fmtp.push({ payload: payload, config: mainFmtp });
    }
    if (offeredRtx) {
      fmtp.push({ payload: offeredRtx.payload, config: `apt=${payload}` });
    }

    // Ingest SSRCs for the first video stream; RTX SSRCs only if rtx is answered
    const labelSsrcs = this.mediaStreams.video.ssrcs.filter(
      (ssrc) => ssrc.mslabel === ingestMsLabel,
    );
    const labelSsrcIds = labelSsrcs.map((ssrc) => ssrc.ssrc.toString());
    const fidGroups = (this.mediaStreams.video.ssrcGroups || []).filter(
      (group) =>
        group.semantics === "FID" &&
        group.ssrcs.every((ssrc) => labelSsrcIds.includes(ssrc.toString())),
    );
    const rtxSsrcIds = fidGroups.flatMap((group) =>
      group.ssrcs.slice(1).map((ssrc) => ssrc.toString()),
    );
    const answeredSsrcs = offeredRtx
      ? labelSsrcs
      : labelSsrcs.filter((ssrc) => !rtxSsrcIds.includes(ssrc.ssrc.toString()));
    const trackId = labelSsrcs[0].label || "video";

    return {
      type: "video",
      protocol: offered.protocol,
      payloads: payloadTypes.map((pt) => pt.id).join(" "),
      rtp: [
        {
          payload: payload,
          codec: chosen.rtp.codec,
          rate: chosen.rtp.rate,
          encoding: chosen.rtp.encoding,
        },
        ...(offeredRtx
          ? [
              {
                payload: offeredRtx.payload,
                codec: offeredRtx.codec,
                rate: offeredRtx.rate,
              },
            ]
          : []),
      ],
      fmtp: fmtp,
      rtcpFb: commonFbs.map((fb) => ({
        payload: payload,
        type: fb.type,
        subtype: fb.subtype,
      })),
      ext: extensions.map((ext) => ({ value: ext.id, uri: ext.uri })),
      msid: `${streamId} ${trackId}`,
      ssrcs: answeredSsrcs.flatMap((ssrc) => [
        { id: ssrc.ssrc, attribute: "cname", value: ssrc.cname },
        {
          id: ssrc.ssrc,
          attribute: "msid",
          value: `${streamId} ${trackId}`,
        },
      ]),
      ssrcGroups: offeredRtx
        ? fidGroups.map((group) => ({
            semantics: group.semantics,
            ssrcs: group.ssrcs.join(" "),
          }))
        : [],
    };
  }

  private answerData(offered: any): any | undefined {
    const data = (this.endpointDescription as any).data;
    if (!data) {
      return undefined;
    }
    const answered: any = {
      type: "application",
      protocol: offered.protocol,
      payloads: offered.payloads,
    };
    if (offered.sctpmap) {
      answered.sctpmap = {
        sctpmapNumber: offered.sctpmap.sctpmapNumber,
        app: offered.sctpmap.app,
        maxMessageSize: MAX_MESSAGE_SIZE,
      };
    } else {
      answered.sctpPort = data.port || DEFAULT_SCTP_PORT;
      answered.maxMessageSize = MAX_MESSAGE_SIZE;
    }
    return answered;
  }

  async handleAnswerRequest(answer: string): Promise<void> {
    try {
      this.endpointDescription.audio.ssrcs = [];

      const parsedAnswer = parse(answer);
      const answerMediaDescription = parsedAnswer.media[0];
      let transport = this.endpointDescription["bundle-transport"];
      const answerFingerprint = parsedAnswer.fingerprint
        ? parsedAnswer.fingerprint
        : answerMediaDescription.fingerprint;
      transport.dtls.type = answerFingerprint.type;
      transport.dtls.hash = answerFingerprint.hash;
      transport.dtls.setup = answerMediaDescription.setup;
      transport.ice.ufrag = answerMediaDescription.iceUfrag;
      transport.ice.pwd = answerMediaDescription.icePwd;
      transport.ice.candidates = this.parseRemoteCandidates(
        answerMediaDescription.candidates,
      );

      return await this.getSfuProtocol().configureEndpoint(
        this.getResourceId(),
        this.getId(),
        this.endpointDescription,
      );
    } catch (exc) {
      this.error(exc);
      throw exc;
    }
  }

  async handleIceCandidateRequest(candidate: string): Promise<void> {
    try {
      throw new Error("PATCH not supported");
    } catch (exc) {
      this.error(exc);
      throw exc;
    }
  }

  private destroyed = false;

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    // The SFU protocol interface (SfuProtocol) has no call to release an
    // allocated endpoint, so the SFU-side endpoint is not freed here; it is
    // left to the SFU's own idle/ICE-consent expiry. Add the release call here
    // once the interface provides one.
    this.emit("disconnect");
  }

  supportIceTrickle(): boolean {
    return false;
  }
}
