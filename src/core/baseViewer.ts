import { v4 as uuidv4 } from "uuid";
import { EventEmitter } from "events";
import { SessionDescription } from "sdp-transform";

import { SfuProtocol, SfuEndpointDescription } from "./sfu/interface";
import { MediaStreamsInfo } from "./mediaStreamsInfo";

/**
 * Thrown when a client-sent SDP offer cannot be answered (unparseable, no
 * audio/video m-line, a sendonly/inactive m-line, or no acceptable m-line).
 * The WHEP route maps this to 400 Bad Request.
 */
export class InvalidOfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOfferError";
    Object.setPrototypeOf(this, InvalidOfferError.prototype);
  }
}

export class BaseViewer extends EventEmitter {
  private resourceId: string;
  private viewerId: string;
  private sfuProtocol: SfuProtocol;
  private nextMid: number = 0;
  private usedMids: string[] = [];

  protected mediaStreams?: MediaStreamsInfo;
  protected endpointDescription: SfuEndpointDescription;

  constructor(channelId: string, resourceId: string, sfuProtocol: SfuProtocol, mediaStreams: MediaStreamsInfo) {
    super();
    this.resourceId = resourceId;
    this.viewerId = uuidv4();
    this.sfuProtocol = sfuProtocol;
    this.mediaStreams = mediaStreams;
    this.log(`Create, channelId ${channelId}, sfuResourceId ${resourceId}`);
  }
  
  getId(): string {
    return this.viewerId;
  }

  getResourceId(): string {
    return this.resourceId;
  }

  getSfuProtocol(): SfuProtocol {
    return this.sfuProtocol;
  }

  protected log(...args: any[]) {
    console.log(`[Viewer ${this.viewerId}]`, ...args);
  }

  protected error(...args: any[]) {
    console.error(`[Viewer ${this.viewerId}]`, ...args);
  }

  /**
   * Convert parsed SDP candidates (sdp-transform format) into the SFU
   * candidate format used in the endpoint configure request.
   */
  protected parseRemoteCandidates(candidates?: any[]): any[] {
    return !candidates
      ? []
      : candidates.flatMap((element) => {
          return {
            generation: element.generation ? element.generation : 0,
            component: element.component,
            protocol: element.transport.toLowerCase(),
            port: element.port,
            ip: element.ip,
            relPort: element.rport,
            relAddr: element.raddr,
            foundation: element.foundation.toString(),
            priority: parseInt(element.priority.toString(), 10),
            type: element.type,
            network: element["network-id"],
          };
        });
  }

  /**
   * Local (SFU side) ICE and DTLS attributes for an answer m-line.
   */
  protected localTransportAttributes(setup: string): any {
    const transport = this.endpointDescription["bundle-transport"];
    return {
      iceUfrag: transport.ice.ufrag,
      icePwd: transport.ice.pwd,
      fingerprint: {
        type: transport.dtls.type,
        hash: transport.dtls.hash,
      },
      setup: setup,
      candidates: transport.ice.candidates.map((element) => {
        return {
          foundation: element.foundation,
          component: element.component,
          transport: element.protocol,
          priority: element.priority,
          ip: element.ip,
          port: element.port,
          type: element.type,
          raddr: element["rel-addr"],
          rport: element["rel-port"],
          generation: element.generation,
          "network-id": element.network,
        };
      }),
    };
  }

  protected createOffer(): SessionDescription {
    let offer: SessionDescription = {
      version: 0,
      origin: {
        "username": "-",
        "sessionId": "2438602337097565327",
        "sessionVersion": 2,
        "netType": "IN",
        "ipVer": 4,
        "address": "127.0.0.1"
      },
      name: "-",
      timing: {
        "start": 0,
        "stop": 0
      },
      media: []
    };

    if (this.mediaStreams.video.codec === 'H264') {
      this.endpointDescription.video["payload-types"] = [{
        id: 96,
        clockrate: 90000,
        name: "H264",
        parameters: {},
        'rtcp-fbs': [
          { type: 'goog-remb', subtype: undefined },
          { type: 'nack', subtype: undefined },
          { subtype: 'pli', type: 'nack' }
        ]
      }];
    }
    this.addSFUMids(offer);
    this.addIngestMids(offer);

    let msidSemanticToken = 'feedbackvideomslabel';
    if (this.mediaStreams.audio.ssrcs.length !== 0) {
      msidSemanticToken = `${msidSemanticToken} ${this.mediaStreams.audio.ssrcs[0].mslabel}`;
    } else if (this.mediaStreams.video.ssrcs.length !== 0) {
      msidSemanticToken = `${msidSemanticToken} ${this.mediaStreams.video.ssrcs[0].mslabel}`;
    }

    offer.msidSemantic = {
      semantic: 'WMS',
      token: msidSemanticToken
    }
    offer.groups = [{
      type: 'BUNDLE',
      mids: this.usedMids.join(' ')
    }];

    return offer;
  }

  protected makeMediaDescription(type: string): any {
    const transport = this.endpointDescription["bundle-transport"];

    const result = {
      mid: this.nextMid.toString(),
      type: type,
      port: 9,
      protocol: 'RTP/SAVPF',
      payloads: '',
      rtp: [],
      fmtp: [],
      rtcpFb: [],
      rtcp: {
        "port": 9,
        "netType": "IN",
        "ipVer": 4,
        "address": "0.0.0.0"
      },
      ext: [],
      ssrcs: [],
      ssrcGroups: [],
      iceUfrag: transport.ice.ufrag,
      icePwd: transport.ice.pwd,
      fingerprint: {
        type: transport.dtls.type,
        hash: transport.dtls.hash
      },
      setup: transport.dtls.setup === 'actpass' ? 'active' : 'actpass',
      direction: <'sendrecv' | 'recvonly' | 'sendonly' | 'inactive' | undefined>'sendonly',
      rtcpMux: 'rtcp-mux',
      connection: {
        version: 4,
        ip: "0.0.0.0"
      },
      candidates: transport.ice.candidates.map(element => {
        return {
          foundation: element.foundation,
          component: element.component,
          transport: element.protocol,
          priority: element.priority,
          ip: element.ip,
          port: element.port,
          type: element.type,
          raddr: element['rel-addr'],
          rport: element['rel-port'],
          generation: element.generation,
          'network-id': element.network
        };
      })
    }

    this.usedMids.push(this.nextMid.toString());
    this.nextMid++;
    return result;
  }

  protected addIngestMids(offer: SessionDescription) {    
    const audio = this.endpointDescription.audio;
    const audioPayloadType = audio["payload-type"];

    for (let element of this.mediaStreams.audio.ssrcs) {
      let audioDescription = this.makeMediaDescription('audio');
      audioDescription.payloads = audioPayloadType.id.toString();
      audioDescription.rtp = [{
        payload: audioPayloadType.id,
        codec: audioPayloadType.name,
        rate: audioPayloadType.clockrate,
        encoding: audioPayloadType.channels
      }];

      const parameters = Object.keys(audioPayloadType.parameters);
      if (parameters.length !== 0) {
        audioDescription.fmtp = [{
          payload: audioPayloadType.id,
          config: parameters
            .map(element => `${element}=${audioPayloadType.parameters[element]}`)
            .join(';')
        }];
      }

      audioDescription.ext = audio["rtp-hdrexts"] ? audio["rtp-hdrexts"].flatMap(element => {
        return { value: element.id, uri: element.uri }
      }) : undefined;

      audioDescription.ssrcs.push({ id: element.ssrc, attribute: 'cname', value: element.cname });
      audioDescription.ssrcs.push({ id: element.ssrc, attribute: 'label', value: element.label });
      audioDescription.ssrcs.push({ id: element.ssrc, attribute: 'mslabel', value: element.mslabel });
      audioDescription.ssrcs.push({ id: element.ssrc, attribute: 'msid', value: `${element.mslabel} ${element.label}` });

      offer.media.push(audioDescription);
    }

    let videoMsLabels = new Set(this.mediaStreams.video.ssrcs.flatMap(element => element.mslabel));

    for (let msLabel of videoMsLabels) {
      const video = this.endpointDescription.video;
      let videoDescription = this.makeMediaDescription('video');
      videoDescription.payloads = video["payload-types"]
        .flatMap(element => element.id)
        .join(' ');
      videoDescription.rtp = video["payload-types"].flatMap(element => {
        return {
          payload: element.id,
          codec: element.name,
          rate: element.clockrate,
          encoding: element.channels
        }
      });
      videoDescription.ext = video["rtp-hdrexts"].flatMap(element => {
        return { value: element.id, uri: element.uri }
      });

      video["payload-types"].forEach(payloadType => {
        const parameters = Object.keys(payloadType.parameters);
        if (parameters.length !== 0) {
          videoDescription.fmtp.push({
            payload: payloadType.id,
            config: parameters
              .map(element => `${element}=${payloadType.parameters[element]}`)
              .join(';')
          });
        }

        payloadType["rtcp-fbs"].forEach(rtcpFb => {
          videoDescription.rtcpFb.push({
            payload: payloadType.id,
            type: rtcpFb.type,
            subtype: rtcpFb.subtype
          });
        });
      });

      for (let ssrc of this.mediaStreams.video.ssrcs.filter(element => element.mslabel === msLabel)) {
        videoDescription.ssrcs.push({ id: ssrc.ssrc, attribute: 'cname', value: ssrc.cname });
        videoDescription.ssrcs.push({ id: ssrc.ssrc, attribute: 'label', value: ssrc.label });
        videoDescription.ssrcs.push({ id: ssrc.ssrc, attribute: 'mslabel', value: ssrc.mslabel });
        videoDescription.ssrcs.push({ id: ssrc.ssrc, attribute: 'msid', value: `${ssrc.mslabel} ${ssrc.label}` });
      }

      videoDescription.ssrcGroups = this.mediaStreams.video.ssrcGroups && this.mediaStreams.video.ssrcGroups.flatMap(element => {
        return {
          semantics: element.semantics,
          ssrcs: element.ssrcs.join(' ')
        }
      });
      offer.media.push(videoDescription);
    }
  }

  protected addSFUMids(offer: SessionDescription) {
    const video = this.endpointDescription.video;
    const videoSsrc = video.streams[0].sources[0].main;

    let videoDescription = this.makeMediaDescription('video');
    videoDescription.payloads = video["payload-types"]
      .flatMap(element => element.id)
      .join(' ');
    videoDescription.rtp = video["payload-types"].flatMap(element => {
      return {
        payload: element.id,
        codec: element.name,
        rate: element.clockrate,
        encoding: element.channels
      }
    });

    video["payload-types"].forEach(payloadType => {
      const parameters = Object.keys(payloadType.parameters);
      if (parameters.length !== 0) {
        videoDescription.fmtp.push({
          payload: payloadType.id,
          config: parameters
            .map(element => `${element}=${payloadType.parameters[element]}`)
            .join(';')
        });
      }
    });

    videoDescription.ext = video["rtp-hdrexts"].flatMap(element => {
      return { value: element.id, uri: element.uri }
    });
    videoDescription.ssrcs = [
      { id: videoSsrc, attribute: 'cname', value: 'feedbackvideocname' },
      { id: videoSsrc, attribute: 'label', value: 'feedbackvideolabel' },
      { id: videoSsrc, attribute: 'mslabel', value: 'feedbackvideomslabel' },
      { id: videoSsrc, attribute: 'msid', value: 'feedbackvideomslabel feedbackvideolabel' }
    ];
    offer.media.push(videoDescription);

    let dataDescription = this.makeMediaDescription('application');
    dataDescription.protocol = 'UDP/DTLS/SCTP';
    dataDescription.payloads = 'webrtc-datachannel';
    dataDescription.sctpmap = {
      sctpmapNumber: 5000,
      app: 'webrtc-datachannel',
      maxMessageSize: 262144
    };
    offer.media.push(dataDescription);
  }  
}
