import { SfuType } from "../core/sfu/interface";
import { ChannelStore } from "../core/channelStore";

export interface ICEServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface EgressEndpointOptions {
  port?: number;
  extPort?: number;
  interfaceIp?: string;
  useHttps?: boolean;
  hostname?: string;
  sfuAdapter: SfuType;
  sfuOptions: any;
  iceServers: ICEServer[];
  prefix: string;
  /**
   * Storage for channel metadata. When unset: a SharedChannelStore if
   * CHANNEL_STORE_URL is set, otherwise an in-memory store. Both expire idle
   * channels after CHANNEL_IDLE_TTL_MS (default 900000 ms).
   */
  channelStore?: ChannelStore;
}

export interface EgressEndpoint {
  listen(): Promise<void>;
}