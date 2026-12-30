import { EgressEndpoint, EgressEndpointOptions, ICEServer } from "./interface";
import fastify, { FastifyInstance } from "fastify";
import api from "../core/api";
import healthcheck from "../core/healthcheck";
import { ChannelManager } from "../core/channelManager";
import { InMemoryChannelStore } from "../core/channelStore";
import { sharedChannelStoreFromEnv } from "../core/store/sharedChannelStore";
import { Viewer } from "../core/interface";
import { MediaStreamsInfo } from "../core/mediaStreamsInfo";
import { ViewerRouting } from "./viewerRouting";
import { randomUUID } from "node:crypto";

export const CORS_OPTIONS = {
  exposedHeaders: ["Location", "Accept", "Allow", "Accept-POST", "Link"],
  methods: ["POST", "GET", "OPTIONS", "PATCH", "PUT", "DELETE"],
  preflightContinue: true,
  strictPreflight: false,
};

export class BaseAdapter implements EgressEndpoint {
  protected opts: EgressEndpointOptions;
  protected server: FastifyInstance;
  protected channelManager: ChannelManager;
  protected viewerRouting: ViewerRouting;

  constructor(opts: EgressEndpointOptions) {
    this.opts = opts;
    this.opts.port = this.opts.port || 8001;
    this.opts.extPort = this.opts.extPort || this.opts.port;
    this.opts.interfaceIp = this.opts.interfaceIp || "0.0.0.0";
    this.opts.useHttps = !!this.opts.useHttps;
    this.opts.hostname = this.opts.hostname;
    this.opts.iceServers = this.opts.iceServers || [];
    this.viewerRouting = this.opts.instanceId
      ? { instanceId: this.opts.instanceId, inPath: true }
      : { instanceId: randomUUID(), inPath: false };

    this.channelManager = new ChannelManager(
      this.opts.channelStore ||
        sharedChannelStoreFromEnv() ||
        new InMemoryChannelStore({
          idleTtlMs: parseInt(process.env.CHANNEL_IDLE_TTL_MS || "900000"),
        }),
      {
        localSweepIntervalMs: process.env.CHANNEL_LOCAL_SWEEP_INTERVAL_MS
          ? parseInt(process.env.CHANNEL_LOCAL_SWEEP_INTERVAL_MS)
          : undefined,
      },
    );

    this.server = fastify({
      ignoreTrailingSlash: true,
      logger: { level: "warn" },
    });
    this.server.register(require("fastify-cors"), CORS_OPTIONS);
    this.server.register(api, {
      prefix: "/api",
      channelManager: this.channelManager,
    });
    this.server.register(healthcheck, {
      channelManager: this.channelManager,
    });
  }

  protected log(...args: any[]) {
    console.log(`[WebRTC Egress]:`, ...args);
  }

  protected error(...args: any[]) {
    console.error(`Egress Adapter:`, ...args);
  }

  async listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.listen(
        { port: this.opts.port, host: this.opts.interfaceIp },
        (err, address) => {
          if (err) reject(err);
          this.log(`Playback endpoint at ${address + this.opts.prefix}`);
          this.log(`Channel management endpoint at ${address + "/api/docs"}`);
          this.log(`Base URL: ${this.getBaseUrl()}`);
          this.log(
            `Instance id: ${this.viewerRouting.instanceId}` +
              (this.viewerRouting.inPath ? " (in viewer resource paths)" : ""),
          );
          resolve();
        },
      );
    });
  }

  getBaseUrl(): string {
    if (this.opts.hostname) {
      return (
        (this.opts.useHttps ? "https" : "http") +
        "://" +
        this.opts.hostname +
        ":" +
        this.opts.extPort +
        this.opts.prefix
      );
    }
    return this.opts.prefix;
  }

  getInstanceId(): string {
    return this.viewerRouting.instanceId;
  }

  getIceServers(): ICEServer[] {
    return this.opts.iceServers;
  }

  async getResourceIdForChannel(
    channelId: string,
  ): Promise<string | undefined> {
    const channel = await this.channelManager.getChannel(channelId);
    return channel?.resourceId;
  }

  async getViewerForChannel(
    channelId: string,
    viewerId: string,
  ): Promise<Viewer | undefined> {
    return this.channelManager.getViewer(channelId, viewerId);
  }

  async getMediaStreamsForChannel(
    channelId: string,
  ): Promise<MediaStreamsInfo> {
    const channel = await this.channelManager.getChannel(channelId);
    if (!channel) {
      throw new Error("Channel not found");
    }
    return channel.mediaStreams;
  }

  async addViewerToChannel(channelId: string, viewer: Viewer): Promise<void> {
    const added = await this.channelManager.addViewer(channelId, viewer);
    if (!added) {
      this.error(`Channel ${channelId} not found`);
      return;
    }
    this.onViewerCountChanged(channelId);
  }

  async removeViewerFromChannel(
    channelId: string,
    viewer: Viewer,
  ): Promise<void> {
    if (this.channelManager.removeViewer(channelId, viewer)) {
      this.onViewerCountChanged(channelId);
    }
  }

  /** Number of viewers of a channel connected to this instance. */
  getViewerCount(channelId: string): number {
    return this.channelManager.getLocalViewers(channelId).length;
  }

  /**
   * Called after a viewer was added to or removed from a channel on this
   * instance. No-op here; endpoints override it to publish the new count.
   */
  protected onViewerCountChanged(_channelId: string): void {
    // no-op
  }

  async getChannelList(): Promise<string[]> {
    return this.channelManager.getChannelIds();
  }

  async touchChannel(channelId: string): Promise<void> {
    await this.channelManager.touchChannel(channelId);
  }
}
