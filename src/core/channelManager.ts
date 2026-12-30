import { ChannelMeta, ChannelStore, InMemoryChannelStore } from "./channelStore";
import { Viewer } from "./interface";
import { MediaStreamsInfo } from "./mediaStreamsInfo";

/**
 * Keeps serializable channel metadata in a ChannelStore and the live viewers
 * of this instance in a local map. Local viewers of a channel are destroyed
 * when the channel is deleted or expired by the store.
 */
export interface ChannelManagerOptions {
  /**
   * Interval of the local sweep that destroys this instance's viewers of
   * channels that disappeared from the store (deleted or expired through
   * another instance). Only runs for stores without onExpired. Default
   * 30000 ms, 0 disables it.
   */
  localSweepIntervalMs?: number;
}

const DEFAULT_LOCAL_SWEEP_INTERVAL_MS = 30_000;

export class ChannelManager {
  private store: ChannelStore;
  private viewers: Map<string, Map<string, Viewer>> = new Map();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private sweepInProgress = false;
  private channelGoneListeners: ((channelId: string) => void)[] = [];

  constructor(store?: ChannelStore, opts: ChannelManagerOptions = {}) {
    this.store = store || new InMemoryChannelStore();
    if (this.store.onExpired) {
      this.store.onExpired((channelId) => this.destroyLocalViewers(channelId));
    } else {
      const interval =
        opts.localSweepIntervalMs ?? DEFAULT_LOCAL_SWEEP_INTERVAL_MS;
      if (interval > 0) {
        this.sweepTimer = setInterval(() => {
          this.sweepLocalViewers().catch((e) => console.error(e));
        }, interval);
        this.sweepTimer.unref?.();
      }
    }
  }

  /**
   * Destroys local viewers of channels that no longer exist in the store.
   * A store error skips the sweep: viewers are never destroyed because the
   * store is unreachable. A sweep that starts while the previous one is still
   * running is skipped, so a slow store cannot make sweeps pile up. Uses the
   * store's batched getMany() when available.
   */
  async sweepLocalViewers(): Promise<void> {
    if (this.sweepInProgress) {
      return;
    }
    this.sweepInProgress = true;
    try {
      const channelIds = Array.from(this.viewers.keys());
      if (channelIds.length === 0) {
        return;
      }
      let metas: (ChannelMeta | undefined)[];
      try {
        metas = this.store.getMany
          ? await this.store.getMany(channelIds)
          : await this.getSequentially(channelIds);
      } catch (e) {
        return;
      }
      channelIds.forEach((channelId, idx) => {
        if (!metas[idx]) {
          console.log(
            JSON.stringify({ event: "channel_gone_local_cleanup", channelId }),
          );
          this.destroyLocalViewers(channelId);
        }
      });
    } finally {
      this.sweepInProgress = false;
    }
  }

  private async getSequentially(
    channelIds: string[],
  ): Promise<(ChannelMeta | undefined)[]> {
    const metas: (ChannelMeta | undefined)[] = [];
    for (const channelId of channelIds) {
      metas.push(await this.store.get(channelId));
    }
    return metas;
  }

  getStore(): ChannelStore {
    return this.store;
  }

  async createChannel(
    channelId: string,
    resourceId: string,
    mediaStreams: MediaStreamsInfo,
  ): Promise<ChannelMeta> {
    const now = Date.now();
    const meta: ChannelMeta = {
      channelId,
      resourceId,
      mediaStreams,
      createdAt: now,
      lastActivityAt: now,
    };
    const created = await this.store.create(meta);
    if (!created) {
      throw new Error(`Channel with Id ${channelId} already exists`);
    }
    return meta;
  }

  async getChannel(channelId: string): Promise<ChannelMeta | undefined> {
    const meta = await this.store.get(channelId);
    if (!meta) {
      // The store may have expired the channel without notifying us
      this.destroyLocalViewers(channelId);
    }
    return meta;
  }

  async getChannelIds(): Promise<string[]> {
    return (await this.store.list()).map((meta) => meta.channelId);
  }

  async getAllChannels(): Promise<ChannelMeta[]> {
    return this.store.list();
  }

  async touchChannel(channelId: string): Promise<void> {
    await this.store.touch(channelId);
  }

  async removeChannel(channelId: string): Promise<void> {
    await this.store.delete(channelId);
    this.destroyLocalViewers(channelId);
  }

  /**
   * Adds a viewer to the local viewer map of a channel. Resolves to false if
   * the channel does not exist.
   */
  async addViewer(channelId: string, viewer: Viewer): Promise<boolean> {
    const meta = await this.getChannel(channelId);
    if (!meta) {
      return false;
    }
    let channelViewers = this.viewers.get(channelId);
    if (!channelViewers) {
      channelViewers = new Map();
      this.viewers.set(channelId, channelViewers);
    }
    channelViewers.set(viewer.getId(), viewer);
    console.log(
      `[${channelId}]`,
      `Add viewer ${viewer.getId()} to ${channelId}, size ${channelViewers.size}`,
    );
    return true;
  }

  removeViewer(channelId: string, viewer: Viewer): boolean {
    const channelViewers = this.viewers.get(channelId);
    if (!channelViewers) {
      return false;
    }
    const removed = channelViewers.delete(viewer.getId());
    if (channelViewers.size === 0) {
      this.viewers.delete(channelId);
    }
    return removed;
  }

  async getViewer(
    channelId: string,
    viewerId: string,
  ): Promise<Viewer | undefined> {
    const meta = await this.getChannel(channelId);
    if (!meta) {
      return undefined;
    }
    return this.viewers.get(channelId)?.get(viewerId);
  }

  /** Viewers of a channel that are connected to this instance. */
  getLocalViewers(channelId: string): Viewer[] {
    return Array.from(this.viewers.get(channelId)?.values() || []);
  }

  /**
   * Registers a listener called when a channel is gone (removed through this
   * manager, expired by the store's reaper, or found missing from the store)
   * and this instance has viewers of it, right before those viewers are
   * destroyed.
   */
  onChannelGone(listener: (channelId: string) => void): void {
    this.channelGoneListeners.push(listener);
  }

  /** False while the channel store reports itself unreachable. */
  isStoreHealthy(): boolean {
    return this.store.isHealthy ? this.store.isHealthy() : true;
  }

  async close(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.store.close) {
      await this.store.close();
    }
  }

  private destroyLocalViewers(channelId: string): void {
    const channelViewers = this.viewers.get(channelId);
    if (!channelViewers) {
      return;
    }
    this.viewers.delete(channelId);
    for (const listener of this.channelGoneListeners) {
      try {
        listener(channelId);
      } catch (e) {
        console.error(e);
      }
    }
    for (const viewer of channelViewers.values()) {
      try {
        viewer.destroy();
      } catch (e) {
        console.error(e);
      }
    }
  }
}
