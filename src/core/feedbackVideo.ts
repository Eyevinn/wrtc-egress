/**
 * Identifiers used on the first video m-line of every generated offer.
 *
 * That m-line carries the SFU's own video SSRC, which the SFU uses internally
 * (RTCP, bandwidth probing). It never carries decodable media, but it must stay
 * negotiated and cannot be marked "inactive" (draft-ietf-wish-whep §4.2.5).
 * Players can use these values to recognise it and skip rendering its track.
 *
 * The values are part of the public contract: do not change them.
 */

/** msid stream id (and mslabel) of the SFU feedback video track. */
export const FEEDBACK_VIDEO_STREAM_ID = "feedbackvideomslabel";

/** msid track id (and label) of the SFU feedback video track. */
export const FEEDBACK_VIDEO_TRACK_ID = "feedbackvideolabel";

/** RTCP CNAME of the SFU feedback video SSRC. */
export const FEEDBACK_VIDEO_CNAME = "feedbackvideocname";
