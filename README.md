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
With an `instanceId` configured (see [Running multiple instances](#running-multiple-instances)),
the `Link` and the event-stream `Location` carry the instance id segment like the session
`Location` does (`/whep/channel/:channelId/:instanceId/:viewerId/sse`). The `/sse` routes accept
both path shapes. A load balancer routing on the instance id must also route these URLs, where the
instance id is the segment before the viewer id.

| Resource | Method | Description |
| -------- | ------ | ----------- |
| `.../:viewerId/sse` | POST | Body: JSON array of event types (`Content-Type: application/json`). Unknown types are ignored. Replies `201` with `Location: .../:viewerId/sse/event-stream`, `400` if the body is malformed or has no supported type, `404` for an unknown viewer. |
| `.../:viewerId/sse/event-stream` | GET | Opens the stream (`200`, `Content-Type: text/event-stream`). Each message is `event: <type>` and `data: <JSON>` on one line each. A `: keepalive` comment is sent every 15 s. |
| `.../:viewerId/sse/event-stream` | DELETE | Closes the stream (`200`). Later GETs reply `404`. |

Supported event types: `viewercount`, `active`, `inactive`. Only the types a player subscribed to
are sent to it. The stream is also closed when the viewer session is deleted or its channel is
removed. With a [shared channel store](#multi-instance-deployments-shared-channel-store), a channel
removed through another instance closes the stream when this instance destroys its local viewers
of that channel. While the store is unreachable the `/sse` subscribe and GET routes return `503`
and the stream is kept.

Events produced by the endpoint:

| Event | Data | When |
| ----- | ---- | ---- |
| `viewercount` | `{"viewercount": <Number>}` | Once right after the stream is opened (GET), with the current count. Then whenever a viewer joins or leaves the channel, coalesced so a stream gets at most one `viewercount` event per second, carrying the latest count. |
| `active` | `{}` | Once right after the stream is opened (GET), before `viewercount`. |
| `inactive` | `{}` | When the channel is removed, just before the stream is closed. Never the first event on a connection. |

The count is the number of viewers of the channel connected to this instance. With several instances
sharing a channel store, each instance reports only its own viewers (the draft allows an approximate
count).
Applications can push events through `endpoint.getServerSentEvents()`
(`emitViewerEvent(channelId, viewerId, type, data)` or `emitChannelEvent(channelId, type, data)`).

The endpoint produces `active` and `inactive` itself, both with the payload `{}` (an empty JSON
object; draft-murillo-whep-02 leaves the payload TBD). A channel is the publication: `active` is sent
as soon as a stream subscribed to it is opened (GET), since a viewer can only exist on an existing
channel. When the channel is removed (`DELETE /api/channel/:channelId`, the idle reaper, or a removal
seen through a shared channel store), `inactive` is sent to subscribed streams of that channel and
then the streams are closed. `inactive` is never the first event on a connection, so subscribe to
`active` together with `inactive`. A re-created channel does not send `active` on old streams;
players start a new WHEP session.

With the option off, no `Link` header is added and the `/sse` routes reply `404`.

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

## Running multiple instances

Several egress instances can serve the same channels behind a load balancer, but two things
have to be in place.

**Channel metadata.** Each instance keeps its channels in its own channel store (by default the
in-memory store; see the `channelStore` endpoint option), and channels are created through the management API (`POST /api/channel/:channelId`) of one
instance. Today every instance therefore has to be given the channel itself, for example by
having the ingest side register the channel with each instance. A shared channel store is
tracked in #47 and is not part of this release.

**Viewer sessions stay on the instance that created them.** A viewer (a WHEP session or a WHPP
viewer resource) is a live object in the process that answered the `POST`. The SFU endpoint and
the m-line allocation it holds cannot be moved to another instance. Every later request on the
viewer resource URL (WHEP `PATCH`/`DELETE`, WHPP `PUT`/`PATCH`) must reach that same instance.

To make that routable, give each instance its own id with the `instanceId` option (the bundled
server reads it from the `INSTANCE_ID` environment variable):

```javascript
const endpoint = new WHEPEndpoint({
  // ...
  prefix: "/whep",
  instanceId: "edge-1",
});
```

The id is then put into the viewer resource URL returned in `Location`:

| Configuration | Viewer resource path |
| ------------- | -------------------- |
| no `instanceId` (default, single instance) | `/whep/channel/:channelId/:viewerId` |
| `instanceId: "edge-1"` | `/whep/channel/:channelId/edge-1/:viewerId` |

WHPP uses the same shapes under its own prefix. Configure the load balancer to send requests
whose path has the instance id segment (the second-to-last segment of a viewer resource path) to
the instance with that id, and to send `POST /whep/channel/:channelId` to any instance. Without
a configured id the instance still has a random id generated at startup, used only in log lines,
and the paths keep the single-instance shape, so existing clients are not affected. Both path
shapes are always accepted.

A request on a viewer resource that this instance does not hold, either because the path names
another instance or because the viewer is unknown here, gets `404 Not Found` and one structured
log line:

```json
{"event":"viewer_not_local","method":"PATCH","channelId":"abc","viewerId":"<viewerId>","instanceId":"edge-1","requestedInstanceId":"edge-2","reason":"other_instance"}
```

`instanceId` is the id of the instance that received the request, `requestedInstanceId` the id
from the path (absent for the single-instance shape), and `reason` is `other_instance` or
`unknown_viewer`. Repeated `other_instance` lines mean the load balancer is not routing on the
instance id segment.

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
