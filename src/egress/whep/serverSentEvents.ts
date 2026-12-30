import { ServerResponse } from "http";

/**
 * `rel` of the Link header that advertises the server-sent event stream in the
 * 201 reply to the WHEP POST.
 *
 * This is the value from draft-murillo-whep-02 sec. 4.6.1, Figure 5, which is
 * what existing WHEP players look for. The extension is NOT part of
 * draft-ietf-wish-whep-05 (sec. 4.10 only shows server-sent events as a
 * non-normative example) and this URN is NOT registered at IANA. Kept in one
 * place so it can be changed if a registered URN ever appears.
 */
export const WHEP_SSE_LINK_REL =
  "urn:ietf:params:whep:ext:core:server-sent-events";

/** Event types a player may subscribe to. */
export const WHEP_SSE_EVENT_TYPES = ["viewercount", "active", "inactive"] as const;

export type WhepEventType = (typeof WHEP_SSE_EVENT_TYPES)[number];

/** Interval between `: keepalive` comment lines on an open event stream. */
export const SSE_KEEPALIVE_INTERVAL_MS = 15000;

export function isWhepEventType(type: unknown): type is WhepEventType {
  return (
    typeof type === "string" &&
    (WHEP_SSE_EVENT_TYPES as readonly string[]).includes(type)
  );
}

/**
 * Validates the body of a subscribe POST. The body must be a JSON array of
 * strings. Unknown event types are ignored. Returns the accepted types, or
 * undefined when the body is malformed or no supported type remains.
 */
export function parseEventSubscription(
  body: unknown,
): WhepEventType[] | undefined {
  if (!Array.isArray(body) || body.length === 0) {
    return undefined;
  }
  if (!body.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  const types = Array.from(new Set(body.filter(isWhepEventType)));
  return types.length > 0 ? types : undefined;
}

/**
 * Frames one server-sent event. JSON.stringify without indentation never
 * produces a line break, so the data stays on a single `data:` line as
 * draft-murillo-whep-02 sec. 4.6.1 requires.
 */
export function formatServerSentEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * The event stream of one viewer session. Holds the subscribed event types
 * and, while the player has a GET open, the HTTP response it writes to.
 */
export class ViewerEventStream {
  private readonly types: Set<WhepEventType>;
  private readonly keepaliveMs: number;
  private res?: ServerResponse;
  private keepalive?: ReturnType<typeof setInterval>;
  private onResClose?: () => void;
  private closed = false;
  // Events written on the current connection; keepalives do not count.
  private eventsWritten = 0;

  constructor(types: WhepEventType[], keepaliveMs = SSE_KEEPALIVE_INTERVAL_MS) {
    this.types = new Set(types);
    this.keepaliveMs = keepaliveMs;
  }

  getEventTypes(): WhepEventType[] {
    return Array.from(this.types);
  }

  isSubscribed(type: string): boolean {
    return this.types.has(type as WhepEventType);
  }

  isClosed(): boolean {
    return this.closed;
  }

  isConnected(): boolean {
    return !!this.res;
  }

  /**
   * Starts writing to an HTTP response whose `text/event-stream` headers are
   * already sent. A previous connection of this stream is ended first. When
   * the client goes away, the interval and listeners are released; the
   * subscription itself stays so that the player can reconnect.
   */
  attach(res: ServerResponse): void {
    if (this.closed) {
      res.end();
      return;
    }
    this.detach(true);
    this.res = res;
    this.eventsWritten = 0;
    this.onResClose = () => this.detach(false);
    res.on("close", this.onResClose);
    this.keepalive = setInterval(() => {
      this.write(": keepalive\n\n");
    }, this.keepaliveMs);
  }

  /**
   * Hook for event producers. Writes the event if the player subscribed to
   * its type and has the stream open. Returns true if it was written.
   * `inactive` is never written as the first event of a connection
   * (draft-murillo-whep-02 sec. 4.6.1: no initial `inactive`).
   */
  emitViewerEvent(type: WhepEventType, data: unknown): boolean {
    if (this.closed || !this.isSubscribed(type)) {
      return false;
    }
    if (type === "inactive" && this.eventsWritten === 0) {
      return false;
    }
    if (!this.write(formatServerSentEvent(type, data))) {
      return false;
    }
    this.eventsWritten++;
    return true;
  }

  /** Ends any open connection and makes the stream unusable. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.detach(true);
  }

  private write(chunk: string): boolean {
    if (!this.res || this.res.writableEnded || this.res.destroyed) {
      return false;
    }
    this.res.write(chunk);
    return true;
  }

  private detach(end: boolean): void {
    if (this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = undefined;
    }
    const res = this.res;
    if (!res) {
      return;
    }
    this.res = undefined;
    if (this.onResClose) {
      res.removeListener("close", this.onResClose);
      this.onResClose = undefined;
    }
    if (end && !res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Registry of the event streams of all viewer sessions on this instance,
 * keyed by channel and viewer. Event producers use emitViewerEvent() for one
 * viewer or emitChannelEvent() for every viewer of a channel.
 */
export class ServerSentEventsManager {
  private streams: Map<string, Map<string, ViewerEventStream>> = new Map();
  private readonly keepaliveMs: number;

  constructor(opts?: { keepaliveMs?: number }) {
    this.keepaliveMs = opts?.keepaliveMs ?? SSE_KEEPALIVE_INTERVAL_MS;
  }

  /** Creates the event stream of a viewer, replacing any previous one. */
  subscribe(
    channelId: string,
    viewerId: string,
    types: WhepEventType[],
  ): ViewerEventStream {
    this.close(channelId, viewerId);
    const stream = new ViewerEventStream(types, this.keepaliveMs);
    let channelStreams = this.streams.get(channelId);
    if (!channelStreams) {
      channelStreams = new Map();
      this.streams.set(channelId, channelStreams);
    }
    channelStreams.set(viewerId, stream);
    return stream;
  }

  get(channelId: string, viewerId: string): ViewerEventStream | undefined {
    return this.streams.get(channelId)?.get(viewerId);
  }

  /** Closes and discards the event stream of a viewer. */
  close(channelId: string, viewerId: string): boolean {
    const channelStreams = this.streams.get(channelId);
    const stream = channelStreams?.get(viewerId);
    if (!channelStreams || !stream) {
      return false;
    }
    channelStreams.delete(viewerId);
    if (channelStreams.size === 0) {
      this.streams.delete(channelId);
    }
    stream.close();
    return true;
  }

  /** Closes and discards the event streams of every viewer of a channel. */
  closeChannel(channelId: string): void {
    const channelStreams = this.streams.get(channelId);
    if (!channelStreams) {
      return;
    }
    this.streams.delete(channelId);
    for (const stream of channelStreams.values()) {
      stream.close();
    }
  }

  emitViewerEvent(
    channelId: string,
    viewerId: string,
    type: WhepEventType,
    data: unknown,
  ): boolean {
    return !!this.get(channelId, viewerId)?.emitViewerEvent(type, data);
  }

  /** Sends an event to every viewer of a channel. Returns how many got it. */
  emitChannelEvent(channelId: string, type: WhepEventType, data: unknown): number {
    let sent = 0;
    for (const stream of this.streams.get(channelId)?.values() || []) {
      if (stream.emitViewerEvent(type, data)) {
        sent++;
      }
    }
    return sent;
  }

  /**
   * The publication of a channel ended: sends `inactive` (payload `{}`, the
   * draft leaves it TBD) to the subscribed viewers, then closes all event
   * streams of the channel.
   */
  endChannel(channelId: string): void {
    this.emitChannelEvent(channelId, "inactive", {});
    this.closeChannel(channelId);
  }

  /** Closes all event streams. */
  closeAll(): void {
    for (const channelId of Array.from(this.streams.keys())) {
      this.closeChannel(channelId);
    }
  }
}
