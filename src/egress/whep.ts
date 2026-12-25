import { BaseAdapter } from "./base";
import { EgressEndpointOptions } from "./interface";
import api from "./whep/fastify";
import { WhepViewer } from "./whep/viewer";
import SfuProtocolFactory from "../core/sfu/protocolFactory";
import { SfuProtocol } from "../core/sfu/interface";
import { MediaStreamsInfo } from "../core/mediaStreamsInfo";

export class WHEPEndpoint extends BaseAdapter {
  private sfuProtocol: SfuProtocol;

  constructor(opts: EgressEndpointOptions ) {
    super(opts);

    this.server.register(api, {
      prefix: this.opts.prefix,
      adapter: this,
      routing: this.viewerRouting,
    });
    this.sfuProtocol = SfuProtocolFactory(this.opts.sfuAdapter, this.opts.sfuOptions);
  }

  createViewer(channelId: string, resourceId: string, mediaStreams: MediaStreamsInfo): WhepViewer {
    const viewer = new WhepViewer(channelId, resourceId, this.sfuProtocol, mediaStreams);

    return viewer;
  }
}
