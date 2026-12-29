import { MediaStreamsInfo } from "./mediaStreamsInfo";

/**
 * Serializable channel metadata. This is the part of a channel that can be
 * shared between several egress instances. Live viewers are not part of it:
 * they stay local to the instance that serves them.
 */
export interface ChannelMeta {
  channelId: string;
  resourceId: string;
  mediaStreams: MediaStreamsInfo;
  /** Epoch milliseconds */
  createdAt: number;
  /** Epoch milliseconds */
  lastActivityAt: number;
}

export type ChannelExpiredListener = (channelId: string) => void;

/**
 * Storage for channel metadata. Implementations own the idle TTL: a channel
 * that has not been created or touched for longer than the TTL is removed by
 * the store itself.
 */
export interface ChannelStore {
  /**
   * Atomic create-if-absent. Resolves to false, and leaves the existing
   * entry untouched, if a channel with the same id already exists.
   */
  create(meta: ChannelMeta): Promise<boolean>;
  get(channelId: string): Promise<ChannelMeta | undefined>;
  /**
   * Optional: looks up several channels at once, one result per id in the
   * same order. Lets remote stores batch round trips; callers fall back to
   * get() per id when it is missing.
   */
  getMany?(channelIds: string[]): Promise<(ChannelMeta | undefined)[]>;
  /** Refreshes lastActivityAt and the idle TTL. No-op for unknown channels. */
  touch(channelId: string): Promise<void>;
  delete(channelId: string): Promise<void>;
  list(): Promise<ChannelMeta[]>;
  /**
   * Optional: register a listener called when the store expires a channel
   * because of the idle TTL. Stores that cannot notify may omit this.
   */
  onExpired?(listener: ChannelExpiredListener): void;
  /**
   * Optional: false while a remote store is unreachable. Used by
   * /healthcheck. Stores without this are always considered healthy.
   */
  isHealthy?(): boolean;
  /** Optional: release timers / connections held by the store. */
  close?(): Promise<void> | void;
}

export interface InMemoryChannelStoreOptions {
  /** Idle TTL in milliseconds. When unset, channels never expire. */
  idleTtlMs?: number;
}

const MAX_SWEEP_INTERVAL_MS = 60_000;

/**
 * Process-local ChannelStore. Default implementation used when no other
 * store is configured.
 */
export class InMemoryChannelStore implements ChannelStore {
  private channels: Map<string, ChannelMeta> = new Map();
  private listeners: ChannelExpiredListener[] = [];
  private sweepTimer?: ReturnType<typeof setInterval>;
  private idleTtlMs?: number;

  constructor(opts: InMemoryChannelStoreOptions = {}) {
    if (opts.idleTtlMs !== undefined && opts.idleTtlMs > 0) {
      this.idleTtlMs = opts.idleTtlMs;
      this.sweepTimer = setInterval(
        () => this.sweep(),
        Math.min(this.idleTtlMs, MAX_SWEEP_INTERVAL_MS),
      );
      this.sweepTimer.unref?.();
    }
  }

  async create(meta: ChannelMeta): Promise<boolean> {
    if (this.channels.has(meta.channelId)) {
      return false;
    }
    this.channels.set(meta.channelId, { ...meta });
    return true;
  }

  async get(channelId: string): Promise<ChannelMeta | undefined> {
    const meta = this.channels.get(channelId);
    return meta ? { ...meta } : undefined;
  }

  async touch(channelId: string): Promise<void> {
    const meta = this.channels.get(channelId);
    if (meta) {
      meta.lastActivityAt = Date.now();
    }
  }

  async delete(channelId: string): Promise<void> {
    this.channels.delete(channelId);
  }

  async list(): Promise<ChannelMeta[]> {
    return Array.from(this.channels.values()).map((meta) => ({ ...meta }));
  }

  onExpired(listener: ChannelExpiredListener): void {
    this.listeners.push(listener);
  }

  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, meta] of this.channels.entries()) {
      const age = now - meta.lastActivityAt;
      if (age > this.idleTtlMs) {
        console.log(
          JSON.stringify({
            event: "channel_reaped",
            channelId: id,
            ageMs: age,
          }),
        );
        this.channels.delete(id);
        for (const listener of this.listeners) {
          try {
            listener(id);
          } catch (e) {
            console.error(e);
          }
        }
      }
    }
  }
}
