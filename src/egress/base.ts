import { EgressEndpoint, EgressEndpointOptions, ICEServer } from "./interface";
import fastify, { FastifyInstance } from "fastify";
import api from "../core/api";
import healthcheck from "../core/healthcheck";
import { ChannelManager } from "../core/channelManager";
import { Viewer } from "../core/interface";
import { MediaStreamsInfo } from "../core/mediaStreamsInfo";
import { ViewerRouting } from "./viewerRouting";
import { v4 as uuidv4 } from "uuid";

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
      : { instanceId: uuidv4(), inPath: false };

    this.channelManager = new ChannelManager();
    this.channelManager.startReaper(
      parseInt(process.env.CHANNEL_IDLE_TTL_MS || "900000"),
    );

    this.server = fastify({
      ignoreTrailingSlash: true,
      logger: { level: "warn" },
    });
    this.server.register(require("fastify-cors"), {
      exposedHeaders: [
        "Location",
        "Accept",
        "Allow",
        "Accept-POST",
        "Link",
      ],
      methods: ["POST", "GET", "OPTIONS", "PATCH", "PUT", "DELETE"],
      preflightContinue: true,
      strictPreflight: false,
    });
    this.server.register(api, {
      prefix: "/api",
      channelManager: this.channelManager,
    });
    this.server.register(healthcheck);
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

  getResourceIdForChannel(channelId: string): string | undefined {
    const channel = this.channelManager.getChannel(channelId);
    if (channel) {
      return channel.getResourceId();
    }
    return undefined;
  }

  getViewerForChannel(channelId: string, viewerId: string): Viewer | undefined {
    const channel = this.channelManager.getChannel(channelId);
    if (channel) {
      return channel.getViewer(viewerId);
    }
    return undefined;
  }

  getMediaStreamsForChannel(channelId: string): MediaStreamsInfo {
    const channel = this.channelManager.getChannel(channelId);
    if (!channel) {
      throw new Error("Channel not found");
    }

    return channel.getMediaStreams();
  }

  getChannelList(): string[] {
    return this.channelManager.getChannelIds();
  }

  touchChannel(channelId: string): void {
    this.channelManager.getChannel(channelId)?.touch();
  }
}
