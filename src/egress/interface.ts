import { SfuType } from "../core/sfu/interface";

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
}

export interface EgressEndpoint {
  listen(): Promise<void>;
}