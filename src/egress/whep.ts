import { BaseAdapter } from "./base";
import { EgressEndpointOptions } from "./interface";
import api from "./whep/fastify";
import { WhepViewer } from "./whep/viewer";
import SfuProtocolFactory from "../core/sfu/protocolFactory";
import { SfuProtocol } from "../core/sfu/interface";
import { MediaStreamsInfo } from "../core/mediaStreamsInfo";
import { ServerSentEventsManager } from "./whep/serverSentEvents";

export class WHEPEndpoint extends BaseAdapter {
  private sfuProtocol: SfuProtocol;
  private serverSentEvents?: ServerSentEventsManager;

  constructor(opts: EgressEndpointOptions ) {
    super(opts);

    if (this.opts.enableServerSentEvents) {
      this.serverSentEvents = new ServerSentEventsManager();
      this.server.addHook("onClose", (_instance, done) => {
        this.serverSentEvents?.closeAll();
        done();
      });
      // draft-murillo-whep-02 sec. 4.6.1: tell subscribed players the
      // publication ended before the viewers and their streams are torn down.
      this.channelManager.onChannelGone((channelId) =>
        this.serverSentEvents?.endChannel(channelId),
      );
    }

    this.server.register(api, {
      prefix: this.opts.prefix,
      adapter: this,
      routing: this.viewerRouting,
    });
    this.sfuProtocol = SfuProtocolFactory(this.opts.sfuAdapter, this.opts.sfuOptions);
  }

  /**
   * Registry of the viewers' server-sent event streams, or undefined when
   * enableServerSentEvents is off. Event producers emit through it.
   */
  getServerSentEvents(): ServerSentEventsManager | undefined {
    return this.serverSentEvents;
  }

  /**
   * Queues a `viewercount` event (draft-murillo-whep-02 sec. 4.6.1) with the
   * channel's new count for every subscribed event stream of that channel,
   * coalesced to at most one event per stream per second.
   */
  protected onViewerCountChanged(channelId: string): void {
    this.serverSentEvents?.emitCoalescedChannelEvent(channelId, "viewercount", {
      viewercount: this.getViewerCount(channelId),
    });
  }

  createViewer(channelId: string, resourceId: string, mediaStreams: MediaStreamsInfo): WhepViewer {
    const viewer = new WhepViewer(channelId, resourceId, this.sfuProtocol, mediaStreams);

    return viewer;
  }
}
