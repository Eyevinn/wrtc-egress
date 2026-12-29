import { EventEmitter } from "events";
import http from "http";
import { AddressInfo } from "net";
import { WHEPEndpoint } from "../whep";
import { SfuType } from "../../core/sfu/interface";
import { WhepViewer } from "./viewer";
import { StoreUnavailableError } from "../../core/store/errors";
import {
  ServerSentEventsManager,
  ViewerEventStream,
  WHEP_SSE_LINK_REL,
  formatServerSentEvent,
  parseEventSubscription,
} from "./serverSentEvents";

describe("parseEventSubscription", () => {
  test("accepts supported types and ignores unknown ones", () => {
    expect(parseEventSubscription(["viewercount", "layers", "active"])).toEqual(
      ["viewercount", "active"],
    );
    expect(parseEventSubscription(["inactive", "inactive"])).toEqual([
      "inactive",
    ]);
  });

  test("rejects a malformed or empty body", () => {
    expect(parseEventSubscription(undefined)).toBeUndefined();
    expect(parseEventSubscription("viewercount")).toBeUndefined();
    expect(parseEventSubscription({ events: ["active"] })).toBeUndefined();
    expect(parseEventSubscription([])).toBeUndefined();
    expect(parseEventSubscription(["active", 3])).toBeUndefined();
    expect(parseEventSubscription(["layers"])).toBeUndefined();
  });
});

describe("formatServerSentEvent", () => {
  test("frames event and data on one line each", () => {
    expect(
      formatServerSentEvent("viewercount", { viewercount: 3, note: "a\nb" }),
    ).toEqual('event: viewercount\ndata: {"viewercount":3,"note":"a\\nb"}\n\n');
  });
});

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

describe("ViewerEventStream", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("sends a keepalive comment every 15 s", () => {
    const stream = new ViewerEventStream(["active"]);
    const res = new FakeResponse();
    stream.attach(<any>res);
    jest.advanceTimersByTime(14999);
    expect(res.chunks).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(res.chunks).toEqual([": keepalive\n\n"]);
    jest.advanceTimersByTime(15000);
    expect(res.chunks).toHaveLength(2);
    stream.close();
  });

  test("client disconnect releases the interval and listener", () => {
    const stream = new ViewerEventStream(["active"]);
    const res = new FakeResponse();
    stream.attach(<any>res);
    expect(res.listenerCount("close")).toEqual(1);
    expect(jest.getTimerCount()).toEqual(1);

    res.emit("close");
    expect(res.listenerCount("close")).toEqual(0);
    expect(jest.getTimerCount()).toEqual(0);
    expect(stream.isConnected()).toBe(false);
    expect(stream.emitViewerEvent("active", {})).toBe(false);
  });

  test("close() ends the response and releases everything", () => {
    const stream = new ViewerEventStream(["active"]);
    const res = new FakeResponse();
    stream.attach(<any>res);
    stream.close();
    expect(res.writableEnded).toBe(true);
    expect(res.listenerCount("close")).toEqual(0);
    expect(jest.getTimerCount()).toEqual(0);
    expect(stream.isClosed()).toBe(true);
  });

  test("only subscribed types are written", () => {
    const stream = new ViewerEventStream(["viewercount"]);
    const res = new FakeResponse();
    stream.attach(<any>res);
    expect(stream.emitViewerEvent("active", {})).toBe(false);
    expect(stream.emitViewerEvent("viewercount", { viewercount: 1 })).toBe(true);
    expect(res.chunks).toEqual(['event: viewercount\ndata: {"viewercount":1}\n\n']);
    stream.close();
  });
});

describe("ServerSentEventsManager", () => {
  test("emitChannelEvent reaches each subscribed viewer of the channel", () => {
    const sse = new ServerSentEventsManager();
    const a = new FakeResponse();
    const b = new FakeResponse();
    sse.subscribe("ch", "a", ["viewercount"]).attach(<any>a);
    sse.subscribe("ch", "b", ["active"]).attach(<any>b);
    expect(sse.emitChannelEvent("ch", "viewercount", { viewercount: 2 })).toEqual(
      1,
    );
    expect(a.chunks).toHaveLength(1);
    expect(b.chunks).toHaveLength(0);
    sse.closeAll();
    expect(a.writableEnded && b.writableEnded).toBe(true);
    expect(sse.get("ch", "a")).toBeUndefined();
  });
});

type StreamClient = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: () => string;
  waitFor: (text: string) => Promise<void>;
  ended: Promise<void>;
  req: http.ClientRequest;
};

function openStream(port: number, path: string): Promise<StreamClient> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      let data = "";
      const waiters: { text: string; resolve: () => void }[] = [];
      const ended = new Promise<void>((done) => {
        res.on("end", done);
        res.on("close", done);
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
        status: res.statusCode,
        headers: res.headers,
        body: () => data,
        waitFor: (text) =>
          data.includes(text)
            ? Promise.resolve()
            : new Promise((r) => waiters.push({ text, resolve: r })),
        ended,
        req,
      });
    });
    req.on("error", reject);
  });
}

describe("WHEP server-sent events endpoint", () => {
  let endpoint: WHEPEndpoint;
  let app;
  let logSpy;
  let errSpy;
  let warnSpy;
  let port: number;

  const mediaStreams = {
    audio: { ssrcs: [] },
    video: { ssrcs: [], ssrcGroups: [] },
  };

  const create = async (enableServerSentEvents: boolean, instanceId?: string) => {
    endpoint = new WHEPEndpoint({
      sfuAdapter: SfuType.smb,
      sfuOptions: { smbUrl: "http://localhost:1" },
      iceServers: [],
      prefix: "/whep",
      enableServerSentEvents,
      instanceId,
    });
    const sfuProtocol = {
      log: jest.fn(),
      allocateEndpoint: jest.fn(),
      configureEndpoint: jest.fn().mockResolvedValue(undefined),
    };
    // Real WhepViewer with SDP generation skipped, so destroy() ->
    // "disconnect" runs the real teardown path.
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
    await endpoint["channelManager"].createChannel(
      "abc",
      "resource-1",
      mediaStreams,
    );
    app = endpoint["server"];
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (<AddressInfo>app.server.address()).port;
  };

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await app.close();
    await endpoint["channelManager"].close();
    logSpy.mockRestore();
    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  const createSession = async () => {
    const post = await app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: {
        "content-type": "application/sdp",
        origin: "https://player.example",
      },
      payload: "",
    });
    expect(post.statusCode).toEqual(201);
    return post;
  };

  const subscribe = (session: string, payload: any, contentType = "application/json") =>
    app.inject({
      method: "POST",
      url: session + "/sse",
      headers: { "content-type": contentType },
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });

  describe("option off", () => {
    beforeEach(() => create(false));

    test("POST reply has no Link header and the /sse routes return 404", async () => {
      const post = await createSession();
      expect(post.headers["link"]).toBeUndefined();
      expect(endpoint.getServerSentEvents()).toBeUndefined();
      const session = <string>post.headers["location"];

      expect((await subscribe(session, ["active"])).statusCode).toEqual(404);
      expect(
        (await app.inject({ method: "GET", url: session + "/sse/event-stream" }))
          .statusCode,
      ).toEqual(404);
      expect(
        (await app.inject({ method: "DELETE", url: session + "/sse/event-stream" }))
          .statusCode,
      ).toEqual(404);
    });
  });

  describe("option on", () => {
    let session: string;
    let viewerId: string;

    beforeEach(async () => {
      await create(true);
      const post = await createSession();
      session = <string>post.headers["location"];
      viewerId = session.split("/").pop();
    });

    test("POST reply carries the SSE Link header, exposed through CORS", async () => {
      const post = await createSession();
      const location = <string>post.headers["location"];
      expect(post.headers["link"]).toEqual([
        `<${location}/sse>; rel="urn:ietf:params:whep:ext:core:server-sent-events"`,
      ]);
      expect(WHEP_SSE_LINK_REL).toEqual(
        "urn:ietf:params:whep:ext:core:server-sent-events",
      );
      const exposed = String(post.headers["access-control-expose-headers"])
        .split(",")
        .map((h) => h.trim());
      expect(exposed).toContain("Link");
    });

    test("SSE Link header is added after ICE server Link headers", async () => {
      endpoint["opts"].iceServers.push({ urls: "stun:stun.example.net" });
      const post = await createSession();
      expect(post.headers["link"]).toEqual([
        '<stun:stun.example.net>; rel="ice-server"',
        `<${post.headers["location"]}/sse>; rel="${WHEP_SSE_LINK_REL}"`,
      ]);
    });

    test("subscribe returns 201 with the event-stream Location for a valid body", async () => {
      const response = await subscribe(session, ["viewercount", "layers"]);
      expect(response.statusCode).toEqual(201);
      expect(response.headers["location"]).toEqual(
        session + "/sse/event-stream",
      );
      expect(
        endpoint.getServerSentEvents().get("abc", viewerId).getEventTypes(),
      ).toEqual(["viewercount"]);
    });

    test("subscribe returns 400 for a malformed or empty body", async () => {
      expect((await subscribe(session, "")).statusCode).toEqual(400);
      expect((await subscribe(session, "[not json")).statusCode).toEqual(400);
      expect((await subscribe(session, [])).statusCode).toEqual(400);
      expect((await subscribe(session, { active: true })).statusCode).toEqual(400);
      expect((await subscribe(session, ["active", 1])).statusCode).toEqual(400);
      expect((await subscribe(session, ["layers"])).statusCode).toEqual(400);
      expect(
        (await subscribe(session, "active", "text/plain")).statusCode,
      ).toEqual(400);
      expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeUndefined();
    });

    test("subscribe returns 404 for an unknown viewer", async () => {
      expect(
        (await subscribe("/whep/channel/abc/no-such-viewer", ["active"]))
          .statusCode,
      ).toEqual(404);
      expect(
        (await subscribe("/whep/channel/nope/" + viewerId, ["active"]))
          .statusCode,
      ).toEqual(404);
    });

    test("GET before subscribing returns 404", async () => {
      const response = await app.inject({
        method: "GET",
        url: session + "/sse/event-stream",
      });
      expect(response.statusCode).toEqual(404);
    });

    test("GET streams subscribed events as single-line event/data and skips others", async () => {
      await subscribe(session, ["viewercount", "inactive"]);
      const client = await openStream(port, session + "/sse/event-stream");
      try {
        expect(client.status).toEqual(200);
        expect(client.headers["content-type"]).toMatch(/^text\/event-stream/);
        expect(client.headers["cache-control"]).toEqual("no-cache");

        const sse = endpoint.getServerSentEvents();
        expect(sse.emitViewerEvent("abc", viewerId, "active", { a: 1 })).toBe(
          false,
        );
        expect(
          sse.emitViewerEvent("abc", viewerId, "viewercount", {
            viewercount: 3,
          }),
        ).toBe(true);
        sse.get("abc", viewerId).emitViewerEvent("inactive", {});
        await client.waitFor("event: inactive\ndata: {}\n\n");

        expect(client.body()).toEqual(
          'event: viewercount\ndata: {"viewercount":3}\n\n' +
            "event: inactive\ndata: {}\n\n",
        );
        expect(client.body()).not.toContain('"a":1');
      } finally {
        client.req.destroy();
      }
    });

    test("GET stream keeps CORS headers", async () => {
      await subscribe(session, ["active"]);
      const client = await new Promise<http.IncomingMessage>((resolve) => {
        const req = http.get(
          {
            host: "127.0.0.1",
            port,
            path: session + "/sse/event-stream",
            headers: { origin: "https://player.example" },
          },
          (res) => {
            resolve(res);
            req.destroy();
          },
        );
      });
      expect(client.headers["access-control-allow-origin"]).toBeDefined();
    });

    test("client disconnect releases the connection but keeps the subscription", async () => {
      await subscribe(session, ["active"]);
      const client = await openStream(port, session + "/sse/event-stream");
      const stream = endpoint.getServerSentEvents().get("abc", viewerId);
      expect(stream.isConnected()).toBe(true);
      client.req.destroy();
      for (let i = 0; i < 50 && stream.isConnected(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(stream.isConnected()).toBe(false);
      expect(stream.isClosed()).toBe(false);
    });

    const expectStreamClosedBy = async (close: () => Promise<void>) => {
      await subscribe(session, ["active"]);
      const client = await openStream(port, session + "/sse/event-stream");
      await close();
      await client.ended;
      expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeUndefined();
      const get = await app.inject({
        method: "GET",
        url: session + "/sse/event-stream",
      });
      expect(get.statusCode).toEqual(404);
    };

    test("DELETE on the stream closes it, then GET returns 404", async () => {
      await expectStreamClosedBy(async () => {
        const del = await app.inject({
          method: "DELETE",
          url: session + "/sse/event-stream",
        });
        expect(del.statusCode).toEqual(200);
      });
      expect(
        (await app.inject({ method: "DELETE", url: session + "/sse/event-stream" }))
          .statusCode,
      ).toEqual(404);
    });

    test("DELETE on the viewer session closes the stream", async () => {
      await expectStreamClosedBy(async () => {
        const del = await app.inject({ method: "DELETE", url: session });
        expect(del.statusCode).toEqual(200);
      });
    });

    test("removing the channel closes the stream", async () => {
      await expectStreamClosedBy(async () => {
        const del = await app.inject({
          method: "DELETE",
          url: "/api/channel/abc",
        });
        expect(del.statusCode).toEqual(204);
      });
    });

    test("a channel removed through another instance closes the stream on the local sweep", async () => {
      await expectStreamClosedBy(async () => {
        // Deleted in the shared store, not through this instance's manager.
        await endpoint["channelManager"].getStore().delete("abc");
        await endpoint["channelManager"].sweepLocalViewers();
      });
    });

    test("store unavailable: subscribe and GET return 503 and the stream is kept", async () => {
      expect((await subscribe(session, ["active"])).statusCode).toEqual(201);
      const store = endpoint["channelManager"].getStore();
      const getSpy = jest
        .spyOn(store, "get")
        .mockRejectedValue(new StoreUnavailableError());
      try {
        expect((await subscribe(session, ["active"])).statusCode).toEqual(503);
        const get = await app.inject({
          method: "GET",
          url: session + "/sse/event-stream",
        });
        expect(get.statusCode).toEqual(503);
        expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeDefined();
      } finally {
        getSpy.mockRestore();
      }
    });
  });
  describe("option on, with a configured instance id", () => {
    let session: string;
    let viewerId: string;

    beforeEach(async () => {
      await create(true, "edge-1");
      const post = await createSession();
      session = <string>post.headers["location"];
      viewerId = session.split("/").pop();
    });

    test("Link and subscribe Location carry the instance id", async () => {
      expect(session).toEqual("/whep/channel/abc/edge-1/" + viewerId);
      const post = await createSession();
      expect(post.headers["link"]).toEqual([
        `<${post.headers["location"]}/sse>; rel="${WHEP_SSE_LINK_REL}"`,
      ]);
      const response = await subscribe(session, ["active"]);
      expect(response.statusCode).toEqual(201);
      expect(response.headers["location"]).toEqual(
        session + "/sse/event-stream",
      );
    });

    test("GET streams events and DELETE closes the stream on the instance-id path", async () => {
      await subscribe(session, ["active"]);
      const client = await openStream(port, session + "/sse/event-stream");
      expect(client.status).toEqual(200);
      endpoint.getServerSentEvents().emitViewerEvent("abc", viewerId, "active", {});
      await client.waitFor("event: active\ndata: {}\n\n");
      const del = await app.inject({
        method: "DELETE",
        url: session + "/sse/event-stream",
      });
      expect(del.statusCode).toEqual(200);
      await client.ended;
      expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeUndefined();
    });

    test("DELETE on the instance-id session closes the stream", async () => {
      await subscribe(session, ["active"]);
      const client = await openStream(port, session + "/sse/event-stream");
      const del = await app.inject({ method: "DELETE", url: session });
      expect(del.statusCode).toEqual(200);
      await client.ended;
      expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeUndefined();
    });

    test("/sse routes naming another instance return 404 and keep the stream", async () => {
      await subscribe(session, ["active"]);
      const other = "/whep/channel/abc/edge-2/" + viewerId;
      expect((await subscribe(other, ["active"])).statusCode).toEqual(404);
      expect(
        (await app.inject({ method: "GET", url: other + "/sse/event-stream" }))
          .statusCode,
      ).toEqual(404);
      expect(
        (await app.inject({ method: "DELETE", url: other + "/sse/event-stream" }))
          .statusCode,
      ).toEqual(404);
      expect(endpoint.getServerSentEvents().get("abc", viewerId)).toBeDefined();
    });
  });
});
