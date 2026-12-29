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
   * Id of this instance, put into viewer resource paths
   * (`/channel/:channelId/:instanceId/:viewerId`) so a load balancer can route
   * PATCH/DELETE to the instance that holds the viewer. Leave unset for a single
   * instance: the path then keeps the `/channel/:channelId/:viewerId` shape.
   */
  instanceId?: string;
  /**
   * Storage for channel metadata. When unset: a SharedChannelStore if
   * CHANNEL_STORE_URL is set, otherwise an in-memory store. Both expire idle
   * channels after CHANNEL_IDLE_TTL_MS (default 900000 ms).
   */
  channelStore?: ChannelStore;
  /**
   * WHEP only. Advertise and serve a server-sent event stream per viewer
   * session (draft-murillo-whep-02 sec. 4.6.1; not part of
   * draft-ietf-wish-whep-05). Default false.
   */
  enableServerSentEvents?: boolean;
}

export interface EgressEndpoint {
  listen(): Promise<void>;
}