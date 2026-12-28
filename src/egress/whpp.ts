import { BaseAdapter } from "./base";
import { EgressEndpointOptions } from "./interface";
import api from "./whpp/fastify";
import { WhppViewer } from "./whpp/viewer";
import SfuProtocolFactory from "../core/sfu/protocolFactory";
import { SfuProtocol } from "../core/sfu/interface";
import { MediaStreamsInfo } from "../core/mediaStreamsInfo";

export class WHPPEndpoint extends BaseAdapter {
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

  createViewer(channelId: string, resourceId: string, mediaStreams: MediaStreamsInfo): WhppViewer {
    const viewer = new WhppViewer(channelId, resourceId, this.sfuProtocol, mediaStreams);

    return viewer;
  }
}
