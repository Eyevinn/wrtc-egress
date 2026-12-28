# Video layer selection per WHEP viewer: feasibility study

Spike for issue #54, which gates issue #18 ("Add support for video layer selection").

**Recommendation: (b).** Close #18 (or park it) as not feasible with the current SFU backend
and not specified by the current WHEP draft. Details and conditions for reopening are at the end.

All findings below were checked on 2026-12-28 against:

- this repository at `main` (`aa1f538`)
- the SFU backend's open-source repository (the upstream project that `src/core/sfu/` talks to)
  at commit `a914a35a0212bfe419e0d0994fbd38bb6e420a9e` (2026-09-24). Paths marked *(upstream)*
  are relative to that repository's root.
- the IETF datatracker API and the archived WHEP draft texts
  (`https://www.ietf.org/archive/id/draft-ietf-wish-whep-0{2,3,4,5}.txt`,
  `https://www.ietf.org/archive/id/draft-murillo-whep-02.txt`)

## Summary

| Question | Answer |
|---|---|
| 1. Can the SFU backend force or cap the video layer for one receiving endpoint? | **No.** It can only *filter* inbound SSRCs per receiver, which cannot force a lower layer. There is no SVC support at all. See [1](#1-sfu-backend-capability). |
| 2. Does `wrtc-egress` get simulcast information on the ingest side? | **Partially.** It gets SSRCs plus `ssrc-group` entries (e.g. `SIM`), passed through unvalidated. It gets no `rid`, resolution or bitrate per layer. See [2](#2-layer-information-available-to-wrtc-egress). |
| 3. Is there an active WISH draft that defines a layer-selection extension URN? | **No.** The extension was removed after `draft-ietf-wish-whep-02`. The current `-05` has only the generic extension mechanism, and no WHEP IANA registry exists yet. See [3](#3-specification-status). |

## 1. SFU backend capability

### 1.1 Control API surface

Endpoint requests go to `POST` / `PUT /conferences/{conferenceId}/{endpointId}` with a JSON body
whose `action` field picks the operation.

- `POST`: `allocate` or `expire`. Any other action falls through to the `PUT` handler.
  *(upstream)* `bridge/endpointActions/ConferenceActions.cpp:1061-1088`
- `PUT`: `configure`, `reconfigure` or `record`.
  *(upstream)* `bridge/endpointActions/ConferenceActions.cpp:1027-1059`, routed from
  `bridge/ApiRequestHandler.cpp:79,83`

`wrtc-egress` uses only `allocate` (with `"video": { "relay-type": "forwarder" }`) and
`configure`: `src/core/sfu/smb.ts:54-71` and `:93-112`. `SfuProtocol` exposes only those two
calls: `src/core/sfu/interface.ts:79-86`.

The video options in `allocate` are only `relay-type` (`forwarder` or `ssrc-rewrite`) and an
optional transport: *(upstream)* `api/AllocateEndpoint.h:46-59`.

The `video` object accepted by `configure` and `reconfigure` is parsed in *(upstream)*
`api/Parser.cpp:392-440` into `api::Video` (`api/RtcDescriptors.h:116-138`):

```json
{
  "action": "configure" | "reconfigure",
  "video": {
    "payload-types": [ ... ],
    "rtp-hdrexts": [ { "id": 3, "uri": "..." } ],
    "streams": [
      { "sources": [ { "main": 1234, "feedback": 4321 } ], "id": "...", "content": "video|slides|local" }
    ],
    "ssrc-whitelist": [ 1111, 2222 ]
  }
}
```

`streams[].sources[]` describes the simulcast levels that **this endpoint sends**: up to 3
levels (`bridge/engine/SimulcastStream.h:19`) and up to 2 streams
(`bridge/endpointActions/ApiHelpers.cpp:320-351`). Index 0 is treated as low, 1 as mid and 2 as
high (`bridge/engine/EngineStreamDirector.h:30-36,132-136`). There is no field in this object
for a receiving endpoint's wanted `rid`, level, spatial/temporal layer, maximum resolution or
maximum bitrate.

The only receive-side field is `ssrc-whitelist`. The public API document
*(upstream)* `doc/api/READMEapi.md` does not mention it. Its "Reconfigure endpoint" section
(lines 429-459) describes only `audio.ssrcs` and `video.streams`. The field is still parsed and
applied:

- At most 2 SSRCs are kept, and extra entries are silently dropped:
  `bridge/endpointActions/ApiHelpers.cpp:353-368`, `bridge/engine/SsrcWhitelist.h:9-16`.
- It can be changed at runtime with `reconfigure`:
  `bridge/endpointActions/ConferenceActions.cpp:921-949`. This also re-applies `streams`, so
  a caller has to resend the endpoint's own `streams` with every whitelist change.

### 1.2 How the backend picks a layer for a receiver

For each receiver and each sender, the stream director forwards **one** simulcast level.
`shouldForwardSsrc` (`bridge/engine/EngineStreamDirector.h:495-572`) forwards an SSRC only if:

- its level equals the receiver's assigned level, or
- it is the highest level still active below the assigned level.

The assigned level (`pinQualityLevel` or `unpinQualityLevel`) comes from the receiver's bandwidth
estimate and a fixed bitrate ladder: `setUplinkEstimateKbps` (`:312-377`) and
`getVideoQualityLimits` (`:994-1044`). The process-wide setting `maxDefaultLevelBandwidthKbps`
(`config/Config.h:29`, default 3000) is used only until an estimate exists (`:1022-1024`). It is
not a per-receiver cap.

The whitelist check runs **after** the director's check, and both must pass. In
`forwardVideoRtpPacket`, `shouldForwardSsrc` runs at `bridge/engine/EngineMixerVideo.cpp:562` and
`shouldSkipBecauseOfWhitelist` at `:583` (defined at `:26-44`). So the whitelist can only remove
a level that the director already chose. Two cases:

- Whitelist only the low-level SSRC while the director assigns high: the low level is still not
  forwarded, and the viewer gets **no video**.
- Whitelist low+mid as a "cap": it works only while the estimate keeps the assignment at mid or
  below. Above that, video stops instead of falling back to mid.

The whitelist was not designed to force a layer and cannot be used as one.

### 1.3 Data-channel messages

Inbound data-channel string messages are handled in *(upstream)*
`bridge/MixerManager.cpp:517-561`, with parsers in `api/DataChannelMessageParser.cpp:16-87`:

- `{"type":"PinnedEndpointsChanged","pinnedEndpoints":["<endpointId>"]}` pins **a sending
  endpoint** for the receiver that sent the message. Only the first entry is used
  (`MixerManager.cpp:524-542`). A pinned sender gets `pinQualityLevel` instead of
  `unpinQualityLevel` (`EngineStreamDirector.h:524-529`). Both levels are still driven by the
  bandwidth estimate. The message selects *which sender*, not *which layer*. With a single
  ingest per channel, as in `wrtc-egress`, it changes nothing useful.
- `{"type":"EndpointMessage","to":...,"payload":...}` relays opaque messages between endpoints
  (`MixerManager.cpp:544-557`).
- `user-media-map` and `min-uplink-bitrate` are handled only on inter-SFU barbell links
  (`bridge/engine/EngineMixerBarbell.cpp:547-554`), not on client endpoints.

None of these messages carries an `rid`, level, spatial/temporal layer, resolution or bitrate
override for a receiver. Also, the data channel ends at the viewer, not at `wrtc-egress`: the
library allocates it but does not use it (README, "application (data channel) m-line"). A
server-side feature could not send these messages anyway.

### 1.4 SVC

A search of the upstream sources outside `external/` and `test/` found nothing for
`spatial`, `temporal`, `dependency descriptor`, `VP9` or `AV1`. The `codec/` directory has
depacketisers only for VP8 and H.264 (`codec/Vp8.h`, `codec/Vp8Header.h`, `codec/H264Header.h`).
Layering exists only as SSRC-based simulcast. The `rtp-stream-id` header extension is advertised
in allocate responses (`bridge/endpointActions/ApiHelpers.cpp:110`). No `rid`-based handling was
found in `rtp/`, `bridge/engine/` or `transport/`, so a layer can be addressed only by SSRC.

### 1.5 Verdict

| Capability | Status |
|---|---|
| Force a receiver to a specific simulcast encoding (by SSRC or `rid`) | **No.** The whitelist filters but cannot override the director (1.2). |
| Force or cap an SVC spatial/temporal layer | **No.** There is no SVC support (1.4). |
| Cap a receiver by resolution or bitrate | **No.** There is no per-receiver field. The only bitrate setting is process-wide and applies just until the first estimate (1.2). |
| Change which sender a receiver favours | Yes, by pinning over the viewer's own data channel. This is not layer selection (1.3). |

Overall: **not supported.** Per-viewer layer selection would need a change in the SFU backend
itself, for example a per-receiver maximum or forced level that the director honours. That is
outside this repository.

## 2. Layer information available to `wrtc-egress`

- The ingest side registers a channel with `POST /channel/:channelId`, carrying a
  `MediaStreamsInfo` body (`src/core/api.ts:28-37,53-66`). Its video part has `ssrcs[]` and
  `ssrcGroups[]` of `{ semantics, ssrcs[] }` (`src/core/mediaStreamsInfo.ts:8-11,23-27`). An
  ingest that sends simulcast can therefore pass `{ "semantics": "SIM", "ssrcs": [...] }`
  (plus `FID` groups for RTX).
- The JSON schema names the property `ssrcsGroups` (`src/core/mediaStreamsInfo.ts:57`), while
  the TypeScript interface and all consumers use `ssrcGroups`. The real field is therefore not
  validated. It is still kept, because Fastify 3.29.2's ajv setup uses `removeAdditional: true`
  (`node_modules/@fastify/ajv-compiler/index.js:32`), which strips only where
  `additionalProperties: false` is set, and this schema does not set it. This was checked by
  registering `MediaStreamsSchema` on a Fastify 3.29.2 instance and posting
  `video.ssrcGroups: [{ semantics: "SIM", ssrcs: ["1","2","3"] }]`. The body arrived unchanged.
  This is a small pre-existing bug and is out of scope here (no code changes in this spike).
- `BaseViewer.addIngestMids` (`src/core/baseViewer.ts:224-278`) writes one video m-line per
  `mslabel`, with every SSRC for that label (`:264-269`). It copies **all** `ssrcGroups`
  unchanged, whatever their semantics, onto **every** video m-line (`:271-276`), as
  `a=ssrc-group:<semantics> <ssrcs>`. The SIM grouping therefore reaches the viewer's offer, but
  nothing in `wrtc-egress` reads it.
- `MediaStreamsInfo` has no `rid`, no `a=simulcast`/`a=rid` data, and no resolution, frame rate
  or bitrate per layer. The only per-layer information is the SSRC and its position in the SIM
  group. The SFU uses the same position as its low/mid/high index (1.1).

So `wrtc-egress` could list the layers as opaque SSRCs, which would be enough to fill a
`layers` event with SSRC-based identifiers. It could not describe them by `rid` or dimensions
without extending the ingest-to-egress channel API.

## 3. Specification status

| Document | Status (datatracker, 2026-12-28) | Layer selection |
|---|---|---|
| `draft-murillo-whep-02` | Individual draft. `draft-murillo-whep` is "Replaced" (latest -03, expired 2024-05-13). | §4.6.2 "Video Layer Selection extension" |
| `draft-ietf-wish-whep-02` | WG draft (expired 21 April 2025) | §4.9.2: Link `rel="urn:ietf:params:whep:ext:core:layer"`; requires the server-sent-events extension with a `layers` event; `POST` JSON `{mediaId, rid, spatialLayerId, temporalLayerId, maxSpatialLayerId, maxTemporalLayerId, maxWidth, maxHeight}` → `200 OK` |
| `draft-ietf-wish-whep-03` | WG draft (expired 19 February 2026) | **Removed**: no "Video Layer Selection", `core:layer` or "simulcast" text |
| `draft-ietf-wish-whep-04` | WG draft (expired 24 December 2026) | Absent |
| `draft-ietf-wish-whep-05` | Current. Draft state "Active", IESG state "AD Evaluation", stream state "Submitted to IESG for Publication", expires 2027-04-15 | Absent. §4.10 "Protocol Extensions" only |

What `-05` says about extensions:

- **§4.10.** Extensions MUST be advertised with one `Link` header per extension in the
  `201 Created` response to the initial POST. Players MUST ignore unknown `rel` values, and
  endpoints MUST NOT require any extension. "Each protocol extension MUST register a unique
  'rel' attribute value at IANA starting with the prefix: 'urn:ietf:params:whep:ext'."
- **§6.1.2 and §6.3.** The registration procedure is "Specification Required", with designated
  expert review on `wish@ietf.org`. A Standards Track RFC is needed to modify extensions already
  documented in an RFC.
- **No WHEP registry exists yet.** `https://www.iana.org/assignments/whep/whep.xhtml` returns
  404, as expected while the draft is not an RFC. For comparison, the WHIP registry
  (RFC 9725) exists and lists only the base `urn:ietf:params:whip:ext` entry.

Successor drafts: datatracker searches for drafts in the `wish` group, drafts with "whep" in
the name or title, and drafts with "layer selection" in the title returned only
`draft-ietf-wish-whep` and `draft-murillo-whep`. A title search for "simulcast" returned only
older AVTCORE/MMUSIC simulcast drafts, none of which define a WHEP extension. **No active draft
defines a WHEP layer-selection extension URN.**

Implementing #18 as written would mean either:

- using `urn:ietf:params:whep:ext:core:layer`, a URN that was never registered and has been
  dropped from the draft. §4.10 forbids this, or
- using a non-IETF, vendor-namespaced `rel` (for example an HTTP(S) URI under a domain we
  control, as RFC 8288 allows for extension relation types). This would be non-standard and
  ignored by every other player.

## Recommendation: (b), close or park #18

Reasons:

1. **The backend can't do it.** The SFU backend has no per-receiver forced or capped layer
   (1.5). Any `wrtc-egress` API would have to fail every request or misuse `ssrc-whitelist`,
   which blacks out video when the bandwidth estimate picks a level that isn't whitelisted
   (1.2).
2. **No spec owns it.** The only defined extension was removed from the WG draft after -02, and
   -05, now in IESG processing, keeps only the generic mechanism (3). Shipping it would need a
   vendor-namespaced `rel` that no other player knows.
3. **Viewers can't connect yet.** The more urgent interop gap is that WHEP POSTs carrying a
   client SDP offer are still rejected with 400 (README, WHEP section). That is tracked under
   #40's sub-issues and should land before any extension work.

Conditions for reopening #18 (all would be needed):

- The SFU backend gains a per-receiver control the director honours, e.g. a forced or maximum
  simulcast level per receiving endpoint, set through `configure`/`reconfigure`. This would be
  an upstream feature request; this repository must not patch the backend.
- A WHEP layer-selection extension is published and registered under `urn:ietf:params:whep:ext`,
  or the project deliberately accepts a vendor-namespaced `rel`.
- The ingest-to-egress channel API carries per-layer descriptors (`rid`, dimensions). Today it
  carries only SSRCs and SIM grouping (2).

If those were met, the change would add a `SfuProtocol` method along the lines of
`setReceiverVideoLayer(conferenceId, endpointId, { ssrc?: number; maxLevel?: number }): Promise<void>`.
That shape is deliberately not specified here, because the backend has no matching request to
map it to.

## What could not be verified

- No test was run against a live SFU backend. Section 1 comes from reading the source at the
  commit above. In particular, the "whitelist cannot force a level" result in 1.2 follows from
  the order of the checks in the code and was not observed on the wire.
- Whether a Fastify version other than 3.29.2 (the one in `package-lock.json`) would treat the
  `ssrcsGroups` schema typo differently was not checked.
- Unpublished or mailing-list-only WISH proposals were not reviewed. Only datatracker documents
  were checked.
