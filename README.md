# Standardized WebRTC Egress Endpoint Library

[![Badge OSC](https://img.shields.io/badge/Evaluate-24243B?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iMTIiIGZpbGw9InVybCgjcGFpbnQwX2xpbmVhcl8yODIxXzMxNjcyKSIvPgo8Y2lyY2xlIGN4PSIxMiIgY3k9IjEyIiByPSI3IiBzdHJva2U9ImJsYWNrIiBzdHJva2Utd2lkdGg9IjIiLz4KPGRlZnM%2BCjxsaW5lYXJHcmFkaWVudCBpZD0icGFpbnQwX2xpbmVhcl8yODIxXzMxNjcyIiB4MT0iMTIiIHkxPSIwIiB4Mj0iMTIiIHkyPSIyNCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgo8c3RvcCBzdG9wLWNvbG9yPSIjQzE4M0ZGIi8%2BCjxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iIzREQzlGRiIvPgo8L2xpbmVhckdyYWRpZW50Pgo8L2RlZnM%2BCjwvc3ZnPgo%3D)](https://www.liivo.ai/service/eyevinn-wrtc-egress.html?utm_source=github&utm_medium=readme&utm_campaign=wrtc-egress)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT) [![Slack](http://slack.streamingtech.se/badge.svg)](http://slack.streamingtech.se)

Server endpoint for standardized WebRTC based streaming. Currently supports the following egress / playback protocol:
- WHPP: [WebRTC HTTP Playback Protocol](https://github.com/Eyevinn/webrtc-http-playback-protocol/blob/master/webrtc-http-playback-protocol.md)
- WHEP: [WebRTC HTTP Egress Protocol](https://datatracker.ietf.org/doc/draft-murillo-whep/)

And support for the following SFUs:
- Symphony Media Bridge (`SfuType.smb`)

![Example of a setup using WHIP and WHPP](docs/webrtc_egress_endpoint.png)

## Usage

Install library

```
npm install --save @eyevinn/wrtc-egress
```

### WHPP Example

Use WHPP as egress protocol and Symphony Media Bridge as SFU.

```javascript
import { WHPPEndpoint, SfuType } from "@eyevinn/wrtc-egress";

const endpoint = new WHPPEndpoint({
  port: 8001,
  hostname: "wrtc-edge.eyevinn.technology",
  prefix: "/whpp",
  sfuAdapter: SfuType.smb,
  sfuOptions: { smbUrl: "http://localhost:8080", apiKey: "secret" },
  iceServers: [{ urls: "stun:stun.example.net:19302" }],
});
endpoint.listen();
```

When running an HTTP API for managing the channel is available at `/api/channels` by default. 

Access to WHPP endpoint at `/whpp/channels`.

### WHEP Example

Use WHEP as egress protocol and Symphony Media Bridge as SFU.

```javascript
import { WHEPEndpoint, SfuType } from "@eyevinn/wrtc-egress";

const endpoint = new WHEPEndpoint({
  port: 8001,
  hostname: "wrtc-edge.eyevinn.technology",
  prefix: "/whep",
  sfuAdapter: SfuType.smb,
  sfuOptions: { smbUrl: "http://localhost:8080", apiKey: "secret" },
  iceServers: [{ urls: "stun:stun.example.net:19302" }],
});
endpoint.listen();
```

Access to WHEP endpoint at `/whep/channels`.

The configured `iceServers` are sent to WHEP clients in the `201 Created` response to the
`POST /whep/channel/:channelId` request, as one `Link` header per server URL (RFC 9725 sec. 4.6):

```
Link: <stun:stun.example.net:19302>; rel="ice-server"
Link: <turn:turn.example.net:3478?transport=udp>; rel="ice-server"; username="user"; credential="secret"; credential-type="password"
```

`username` and `credential` are only included for `turn:`/`turns:` URLs that have both set. The
`Link` header is exposed through CORS so browser clients can read it. It is not sent on `OPTIONS`
responses.

### WHEP server-sent events (opt-in, non-standard)

Set `enableServerSentEvents: true` (default `false`) to give each WHEP viewer session a
server-sent event stream. This follows the expired individual draft
[draft-murillo-whep-02 Section 4.6.1](https://datatracker.ietf.org/doc/html/draft-murillo-whep-02#section-4.6.1)
("Server Sent Events extension"). It is **not** part of
[draft-ietf-wish-whep-05](https://datatracker.ietf.org/doc/draft-ietf-wish-whep/), whose
Section 4.10 only keeps the generic protocol-extension mechanism and mentions server-sent events as
a non-normative example. The `rel` below is not a URN registered at IANA. It is the value from
draft-murillo-whep-02 Figure 5, exported as `WHEP_SSE_LINK_REL`.

```javascript
const endpoint = new WHEPEndpoint({
  // ...
  prefix: "/whep",
  enableServerSentEvents: true,
});
```

When enabled, the `201 Created` reply to `POST /whep/channel/:channelId` also carries:

```
Link: </whep/channel/:channelId/:viewerId/sse>; rel="urn:ietf:params:whep:ext:core:server-sent-events"
```

The URL is origin-relative, like the session `Location`, and is resolved against the request URL.

| Resource | Method | Description |
| -------- | ------ | ----------- |
| `.../:viewerId/sse` | POST | Body: JSON array of event types (`Content-Type: application/json`). Unknown types are ignored. Replies `201` with `Location: .../:viewerId/sse/event-stream`, `400` if the body is malformed or has no supported type, `404` for an unknown viewer. |
| `.../:viewerId/sse/event-stream` | GET | Opens the stream (`200`, `Content-Type: text/event-stream`). Each message is `event: <type>` and `data: <JSON>` on one line each. A `: keepalive` comment is sent every 15 s. |
| `.../:viewerId/sse/event-stream` | DELETE | Closes the stream (`200`). Later GETs reply `404`. |

Supported event types: `viewercount`, `active`, `inactive`. Only the types a player subscribed to
are sent to it. The stream is also closed when the viewer session is deleted or its channel is
removed. This release provides the transport only: the endpoint does not produce these events yet.
Applications can push events through `endpoint.getServerSentEvents()`
(`emitViewerEvent(channelId, viewerId, type, data)` or `emitChannelEvent(channelId, type, data)`).

With the option off, no `Link` header is added and the `/sse` routes reply `404`.

## SDP offer layout (WHEP/WHPP)

The library currently answers only with a server-generated offer: the player sends a POST with an empty body, and the server responds with an SDP offer. With WHEP the player then sends its SDP answer with a PATCH to the session resource (WHPP uses PUT). A WHEP POST that carries an SDP offer from the player is rejected with 400.

The m-lines in the generated offer always come in this order:

1. **Feedback video** (`video`, `UDP/TLS/RTP/SAVPF`, `sendonly`)
2. **Data channel** (`application`, `UDP/DTLS/SCTP`)
3. **Audio** m-lines (`UDP/TLS/RTP/SAVPF`), one per ingested audio SSRC
4. **Video** m-lines (`UDP/TLS/RTP/SAVPF`), one per ingested video media stream (msid stream id)

The feedback video m-line carries the SFU's own video SSRC, which the SFU uses internally for RTCP and bandwidth probing. It never carries decodable media. Players should not render a track whose msid stream id equals `feedbackvideomslabel`. The m-line must stay negotiated and cannot be marked inactive, because a server counter-offer MUST NOT use the "inactive" attribute ([draft-ietf-wish-whep §4.2.5](https://datatracker.ietf.org/doc/draft-ietf-wish-whep/)).

The identifiers of this m-line are exported as stable constants:

```javascript
import {
  FEEDBACK_VIDEO_STREAM_ID, // "feedbackvideomslabel"
  FEEDBACK_VIDEO_TRACK_ID,  // "feedbackvideolabel"
  FEEDBACK_VIDEO_CNAME,     // "feedbackvideocname"
} from "@eyevinn/wrtc-egress";

peerConnection.ontrack = (ev) => {
  if (ev.streams[0]?.id === FEEDBACK_VIDEO_STREAM_ID) return; // SFU-internal, nothing to render
  // ... attach ev.track / ev.streams[0] to a media element
};
```

The application (data channel) m-line is allocated in the SFU but is not used by this library or by viewers. Players may ignore it.

## API

| Resource  | HTTP Method | Description |
| --------  | ------ | ----------- |
| `/api/docs` | GET | Online API docs |
| `/api/channel/:channelId` | POST | Create a new channel |
| `/api/channel/:channelId` | DELETE | Delete a channel |

## Local Development

To develop locally a `docker-compose` config exists that spins up a WHIP-endpoint and origin + egress SFU.

```
docker-compose up
```

Then run the egress endpoint in developer mode:

```
npm run dev
```

If you don't have a WHIP stream you can go to https://web.whip.eyevinn.technology and enter this endpoint URL: [http://localhost:8200/api/v2/whip/sfu-broadcaster?channelId=test](https://web.whip.eyevinn.technology/?endpoint=http%3A%2F%2Flocalhost%3A8200%2Fapi%2Fv2%2Fwhip%2Fsfu-broadcaster%3FchannelId%3Dtest)

To try playback with for example WHEP you can open a browser at https://webrtc.player.eyevinn.technology and enter `http://localhost:8001/whep/channel/test` as WHEP url.

Or for WHEP in a similar way https://webrtc.player.eyevinn.technology/?type=whep and enter `http://localhost:8001/whep/channel/test` as WHEP url.

## Support

Join our [community on Slack](http://slack.streamingtech.se) where you can post any questions regarding any of our open source projects. Eyevinn's consulting business can also offer you:

- Further development of this component
- Customization and integration of this component into your platform
- Support and maintenance agreement

Contact [sales@eyevinn.se](mailto:sales@eyevinn.se) if you are interested.

## About Eyevinn Technology

[Eyevinn Technology](https://www.eyevinntechnology.se) is an independent consultant firm specialized in video and streaming. Independent in a way that we are not commercially tied to any platform or technology vendor. As our way to innovate and push the industry forward we develop proof-of-concepts and tools. The things we learn and the code we write we share with the industry in [blogs](https://dev.to/video) and by open sourcing the code we have written.

Want to know more about Eyevinn and how it is to work here. Contact us at work@eyevinn.se!
