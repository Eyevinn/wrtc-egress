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

## Multi-instance deployments: shared channel store

By default channel metadata lives in process memory, so a channel is only served by the instance it was created on. To run several egress instances behind a load balancer, point them all at the same external RESP-compatible key-value store:

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `CHANNEL_STORE_URL` | unset (in-memory store) | `<scheme>://[[username]:password@]host[:port][/db][?tls=true\|false]`. Port defaults to 6379, db to 0. `resp://` and `tcp://` are plaintext. `resps://`, `tls://` and any scheme ending in a doubled `s` (the store's standard TLS scheme convention) use TLS. Any other scheme is rejected at startup unless the transport is stated with `?tls=true` or `?tls=false`. `?tls=false` on a TLS scheme is rejected. |
| `CHANNEL_STORE_KEY_PREFIX` | `wrtc-egress:` | Namespace for every key. |
| `CHANNEL_IDLE_TTL_MS` | `900000` | Idle TTL. With a shared store it is the key expiry, so it must be the same on every instance. `0` disables expiry. |
| `CHANNEL_LOCAL_SWEEP_INTERVAL_MS` | `30000` | How often an instance checks that the channels of its own viewers still exist. `0` disables the sweep. |

The same store can be passed programmatically:

```javascript
import { WHEPEndpoint, SharedChannelStore, SfuType } from "@eyevinn/wrtc-egress";

const endpoint = new WHEPEndpoint({
  // ...
  channelStore: new SharedChannelStore({
    url: "resp://:secret@store.internal:6379/0",
    keyPrefix: "wrtc-egress:",
    idleTtlMs: 900000,
  }),
});
```

At startup the selected transport is logged as `{"event":"channel_store_config","tls":...,"host":...,"port":...}` (never the credentials). A `channel_store_plaintext_credentials` warning is logged when a password would be sent without TLS to a host that is not loopback.

The client is built in (on `node:net` / `node:tls`). It supports a single store node with optional password or username/password authentication and database selection. Cluster and failover-monitor topologies are not supported.

### Key layout

| Key | Type | Content |
| --- | ---- | ------- |
| `<prefix>channel:<channelId>` | string | JSON `{ channelId, resourceId, mediaStreams, createdAt, lastActivityAt }`, key expiry = idle TTL |

- Create is `SET <key> <json> NX PX <ttl>`: atomic create-if-absent, so when two instances create the same `channelId` at once exactly one succeeds and the other returns 500.
- Viewer activity (`touchChannel`) is `PEXPIRE <key> <ttl>`. `lastActivityAt` is derived from the remaining TTL, so it does not depend on clocks being in sync. No instance runs a reaper: the store expires idle channels.
- Listing uses `SCAN` with `MATCH <prefix>channel:*`, then `MGET` and `PTTL`.
- Live viewers are never stored: each instance keeps its own. When a channel is deleted through any instance or expires, every instance destroys its local viewers of that channel the next time it accesses the channel, or at the latest on its next local sweep.

### Failure behaviour

- The client reconnects with exponential backoff (100 ms doubling up to 10 s) when the connection drops.
- While the store is unreachable, channel API and WHEP/WHPP calls that need channel metadata return `503 Service Unavailable` and `GET /healthcheck` (and `GET /`) returns `503` with `{ "status": "UNHEALTHY" }`. Local viewers are kept, not destroyed, while the store is down.
- A reply timeout (5 s), a protocol error (malformed or oversized reply: bulk strings are capped at 1 MiB, arrays at 10000 elements, nesting at 4 levels, a single reply at 8 MiB) or a reply of the wrong shape for the command closes the connection, fails in-flight calls with 503 and triggers a reconnect. The reply parser is incremental, so its CPU cost is linear in the reply size however the reply is split across packets.
- Server error replies that mean the store cannot serve requests right now (`LOADING`, `READONLY`, `NOAUTH`, `MASTERDOWN`, `BUSY`, `TRYAGAIN`, `CLUSTERDOWN`) return 503 and also close the connection, so `/healthcheck` reports unhealthy until a reconnect (with a fresh handshake) succeeds. `OOM` and `MISCONF` (writes refused) return 503 but keep the connection.

### Local development with a store

`docker-compose.store.yml` adds a dev-only store container. Choose any RESP-compatible server image:

```
CHANNEL_STORE_IMAGE=<image> docker-compose -f docker-compose.yml -f docker-compose.store.yml up
CHANNEL_STORE_URL=resp://localhost:6379 npm run dev
```

An optional integration test runs against it when `CHANNEL_STORE_TEST_URL` is set:

```
CHANNEL_STORE_TEST_URL=resp://localhost:6379 npx jest integration
```

Without it, `npm test` covers the store with an in-process fake server and needs no external service.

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
| `/api/channels` | GET | List channels with metadata |
| `/` or `/healthcheck` | GET | Health check: `200` when healthy, `503` while the shared channel store is unreachable |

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
