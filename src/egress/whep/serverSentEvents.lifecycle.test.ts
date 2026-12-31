import { EventEmitter } from "events";
import http from "http";
import { AddressInfo } from "net";
import { WHEPEndpoint } from "../whep";
import { SfuType } from "../../core/sfu/interface";
import { InMemoryChannelStore } from "../../core/channelStore";
import { WhepViewer } from "./viewer";
import {
  ServerSentEventsManager,
  ViewerEventStream,
} from "./serverSentEvents";

// active/inactive producers (draft-murillo-whep-02 sec. 4.6.1, issue #53).

const ACTIVE = "event: active\ndata: {}\n\n";
const INACTIVE = "event: inactive\ndata: {}\n\n";

class FakeResponse extends EventEmitter {
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
  }
}

describe("ViewerEventStream active/inactive", () => {
  test("inactive is never written as the first event of a connection", () => {
    const stream = new ViewerEventStream(["active", "inactive"]);
    const res = new FakeResponse();
    stream.attach(<any>res);
    expect(stream.emitViewerEvent("inactive", {})).toBe(false);
    expect(res.chunks).toEqual([]);
    expect(stream.emitViewerEvent("active", {})).toBe(true);
    expect(stream.emitViewerEvent("inactive", {})).toBe(true);
    expect(res.chunks).toEqual([ACTIVE, INACTIVE]);

    // A reconnect starts a new connection: inactive cannot come first again.
    const res2 = new FakeResponse();
    stream.attach(<any>res2);
    expect(stream.emitViewerEvent("inactive", {})).toBe(false);
    expect(res2.chunks).toEqual([]);
    stream.close();
  });
});

describe("ServerSentEventsManager.endChannel", () => {
  test("sends inactive to subscribed streams of the channel, then closes them", () => {
    const sse = new ServerSentEventsManager();
    const a = new FakeResponse();
    const b = new FakeResponse();
    const other = new FakeResponse();
    sse.subscribe("ch", "a", ["active", "inactive"]).attach(<any>a);
    sse.subscribe("ch", "b", ["viewercount"]).attach(<any>b);
    sse.subscribe("other", "c", ["active", "inactive"]).attach(<any>other);
    sse.emitChannelEvent("ch", "active", {});
    sse.emitChannelEvent("other", "active", {});

    sse.endChannel("ch");

    expect(a.chunks).toEqual([ACTIVE, INACTIVE]);
    expect(a.writableEnded).toBe(true);
    expect(b.chunks).toEqual([]);
    expect(b.writableEnded).toBe(true);
    expect(sse.get("ch", "a")).toBeUndefined();
    expect(other.chunks).toEqual([ACTIVE]);
    expect(other.writableEnded).toBe(false);
    sse.closeAll();
  });
});

type StreamClient = {
  body: () => string;
  waitFor: (text: string) => Promise<void>;
  ended: Promise<void>;
  isEnded: () => boolean;
  req: http.ClientRequest;
};

function openStream(port: number, path: string): Promise<StreamClient> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      let data = "";
      let isEnded = false;
      const waiters: { text: string; resolve: () => void }[] = [];
      const ended = new Promise<void>((done) => {
        const finish = () => {
          isEnded = true;
          done();
        };
        res.on("end", finish);
        res.on("close", finish);
      });
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
        for (const w of waiters.filter((w) => data.includes(w.text))) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      });
      resolve({
        body: () => data,
        waitFor: (text) =>
          data.includes(text)
            ? Promise.resolve()
            : new Promise((r) => waiters.push({ text, resolve: r })),
        ended,
        isEnded: () => isEnded,
        req,
      });
    });
    req.on("error", reject);
  });
}

describe("WHEP active/inactive server-sent events", () => {
  let endpoint: WHEPEndpoint;
  let app;
  let port: number;
  let spies: jest.SpyInstance[];
  const clients: StreamClient[] = [];

  const mediaStreams = {
    audio: { ssrcs: [] },
    video: { ssrcs: [], ssrcGroups: [] },
  };

  const create = async (channelStore?: InMemoryChannelStore) => {
    endpoint = new WHEPEndpoint({
      sfuAdapter: SfuType.smb,
      sfuOptions: { smbUrl: "http://localhost:1" },
      iceServers: [],
      prefix: "/whep",
      enableServerSentEvents: true,
      channelStore,
    });
    const sfuProtocol = {
      log: jest.fn(),
      allocateEndpoint: jest.fn(),
      configureEndpoint: jest.fn().mockResolvedValue(undefined),
    };
    // Real WhepViewer with SDP generation skipped, so channel removal runs
    // the real viewer teardown path.
    endpoint.createViewer = (channelId, resourceId, streams) => {
      const viewer = new WhepViewer(
        channelId,
        resourceId,
        <any>sfuProtocol,
        streams,
      );
      viewer.generateOfferResponse = async () => {
        viewer.emit("connect");
        return "v=0\r\n";
      };
      return viewer;
    };
    for (const channelId of ["abc", "xyz"]) {
      await endpoint["channelManager"].createChannel(
        channelId,
        "resource-1",
        mediaStreams,
      );
    }
    app = endpoint["server"];
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (<AddressInfo>app.server.address()).port;
  };

  /** Creates a viewer session, subscribes it and opens its event stream. */
  const open = async (channelId: string, types: string[]) => {
    const post = await app.inject({
      method: "POST",
      url: `/whep/channel/${channelId}`,
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    expect(post.statusCode).toEqual(201);
    const session = <string>post.headers["location"];
    const sub = await app.inject({
      method: "POST",
      url: session + "/sse",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify(types),
    });
    expect(sub.statusCode).toEqual(201);
    const client = await openStream(port, session + "/sse/event-stream");
    clients.push(client);
    return { client, viewerId: session.split("/").pop() };
  };

  // Pushes a marker event so the test knows everything written before it
  // has arrived.
  const sync = async (channelId: string, viewerId: string, client: StreamClient) => {
    endpoint
      .getServerSentEvents()
      .emitViewerEvent(channelId, viewerId, "viewercount", { marker: 1 });
    await client.waitFor('"marker":1');
  };

  beforeEach(() => {
    spies = ["log", "error", "warn"].map((m) =>
      jest.spyOn(console, <any>m).mockImplementation(() => undefined),
    );
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.req.destroy();
    }
    await app.close();
    await endpoint["channelManager"].close();
    spies.forEach((s) => s.mockRestore());
    jest.useRealTimers();
  });

  describe("in-memory store without reaper", () => {
    beforeEach(() => create());

    test("a stream subscribed to active receives active {} as soon as it opens", async () => {
      const { client } = await open("abc", ["active"]);
      await client.waitFor(ACTIVE);
      expect(client.body()).toEqual(ACTIVE);
    });

    test("a stream not subscribed to active receives nothing on open", async () => {
      const { client, viewerId } = await open("abc", ["viewercount"]);
      await sync("abc", viewerId, client);
      // Only the initial viewercount (#52) and the marker; no active.
      expect(client.body()).toEqual(
        'event: viewercount\ndata: {"viewercount":1}\n\n' +
          'event: viewercount\ndata: {"marker":1}\n\n',
      );
    });

    test("DELETE /api/channel delivers inactive {} before close; others unaffected", async () => {
      const subscribed = await open("abc", ["active", "inactive"]);
      const notSubscribed = await open("abc", ["viewercount"]);
      const otherChannel = await open("xyz", [
        "active",
        "inactive",
        "viewercount",
      ]);
      await subscribed.client.waitFor(ACTIVE);
      await otherChannel.client.waitFor(ACTIVE);
      await sync("abc", notSubscribed.viewerId, notSubscribed.client);

      const del = await app.inject({ method: "DELETE", url: "/api/channel/abc" });
      expect(del.statusCode).toEqual(204);

      await subscribed.client.ended;
      expect(subscribed.client.body()).toEqual(ACTIVE + INACTIVE);

      await notSubscribed.client.ended;
      expect(notSubscribed.client.body()).not.toContain("inactive");
      expect(notSubscribed.client.body()).not.toContain("active");

      await sync("xyz", otherChannel.viewerId, otherChannel.client);
      expect(otherChannel.client.body()).not.toContain("inactive");
      expect(otherChannel.client.isEnded()).toBe(false);
      expect(
        endpoint.getServerSentEvents().get("xyz", otherChannel.viewerId),
      ).toBeDefined();
    });

    test("inactive is not sent as the first event to an inactive-only stream", async () => {
      const { client, viewerId } = await open("abc", ["inactive"]);
      // Pushed by an application: refused, nothing was sent before it.
      expect(
        endpoint
          .getServerSentEvents()
          .emitViewerEvent("abc", viewerId, "inactive", {}),
      ).toBe(false);
      const del = await app.inject({ method: "DELETE", url: "/api/channel/abc" });
      expect(del.statusCode).toEqual(204);
      await client.ended;
      expect(client.body()).toEqual("");
    });

    test("deleting a viewer session does not send inactive", async () => {
      const post = await app.inject({
        method: "POST",
        url: "/whep/channel/abc",
        headers: { "content-type": "application/sdp" },
        payload: "",
      });
      const session = <string>post.headers["location"];
      await app.inject({
        method: "POST",
        url: session + "/sse",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify(["active", "inactive"]),
      });
      const client = await openStream(port, session + "/sse/event-stream");
      clients.push(client);
      await client.waitFor(ACTIVE);
      await app.inject({ method: "DELETE", url: session });
      await client.ended;
      expect(client.body()).toEqual(ACTIVE);
    });
  });

  describe("idle reaper", () => {
    test("channel removal by the reaper delivers inactive {} before close", async () => {
      jest.useFakeTimers({
        doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
      });
      await create(new InMemoryChannelStore({ idleTtlMs: 1000 }));
      const subscribed = await open("abc", ["active", "inactive"]);
      const notSubscribed = await open("abc", ["viewercount"]);
      await subscribed.client.waitFor(ACTIVE);
      // The first sweep (t=1000) keeps both channels (age not over the TTL).
      // Touch the other channel at t=1500 so only abc is idle at t=2000.
      jest.advanceTimersByTime(1500);
      await endpoint["channelManager"].touchChannel("xyz");
      const otherChannel = await open("xyz", [
        "active",
        "inactive",
        "viewercount",
      ]);
      await otherChannel.client.waitFor(ACTIVE);

      jest.advanceTimersByTime(500);

      await subscribed.client.ended;
      expect(subscribed.client.body()).toEqual(ACTIVE + INACTIVE);
      await notSubscribed.client.ended;
      // It may carry viewercount events (#52), but never active/inactive.
      expect(notSubscribed.client.body()).not.toContain("inactive");
      expect(notSubscribed.client.body()).not.toContain("active");
      expect(await endpoint["channelManager"].getChannel("abc")).toBeUndefined();

      await sync("xyz", otherChannel.viewerId, otherChannel.client);
      expect(otherChannel.client.body()).not.toContain("inactive");
      expect(otherChannel.client.isEnded()).toBe(false);
    });
  });
});
