import { EventEmitter } from "events";
import { WHEPEndpoint } from "./whep";
import { WHPPEndpoint } from "./whpp";
import { SfuType } from "../core/sfu/interface";
import { SharedChannelStore } from "../core/store/sharedChannelStore";
import { FakeStoreServer } from "../core/store/__fixtures__/fakeStoreServer";

/**
 * Two egress instances sharing one channel store (an in-process fake that
 * speaks the store's wire protocol).
 */

let viewerSeq = 0;
const stubViewer = () => {
  const v: any = new EventEmitter();
  const id = `viewer-${++viewerSeq}`;
  v.getId = () => id;
  v.getResourceId = () => "res";
  v.generateOfferResponse = jest.fn().mockResolvedValue("v=0\r\n");
  v.handleAnswerRequest = jest.fn().mockResolvedValue(undefined);
  v.supportIceTrickle = () => false;
  v.destroy = jest.fn();
  return v;
};

const channelBody = {
  resourceId: "conf-1",
  mediaStreams: { audio: { ssrcs: [] }, video: { ssrcs: [], ssrcGroups: [] } },
};

const flush = () => new Promise((r) => setImmediate(r));

describe("multi-instance deployment with a shared channel store", () => {
  let server: FakeStoreServer;
  let a: any;
  let b: any;
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  let dirSpy: jest.SpyInstance;

  const newInstance = async (Endpoint: any = WHEPEndpoint, prefix = "/whep") => {
    const store = new SharedChannelStore({
      url: server.url(),
      idleTtlMs: 60_000,
      client: { minBackoffMs: 10, maxBackoffMs: 50 },
    });
    await store.waitUntilReady();
    const endpoint = new Endpoint({
      prefix,
      sfuAdapter: SfuType.smb,
      sfuOptions: { smbUrl: "http://sfu.invalid:8080" },
      iceServers: [],
      channelStore: store,
    });
    jest.spyOn(endpoint, "createViewer").mockImplementation(() => stubViewer());
    return endpoint;
  };

  const inject = (endpoint: any, opts: any) => endpoint.server.inject(opts);
  const createChannel = (endpoint: any, id: string) =>
    inject(endpoint, {
      method: "POST",
      url: `/api/channel/${id}`,
      payload: channelBody,
    });

  beforeEach(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    dirSpy = jest.spyOn(console, "dir").mockImplementation(() => undefined);
    server = new FakeStoreServer();
    await server.start();
    a = await newInstance();
    b = await newInstance();
  });

  afterEach(async () => {
    for (const e of [a, b]) {
      await e.server.close();
      await e.channelManager.close();
    }
    await server.stop();
    logSpy.mockRestore();
    errSpy.mockRestore();
    dirSpy.mockRestore();
  });

  it("a channel created on A is listed by B and B can create WHEP viewers for it", async () => {
    expect((await createChannel(a, "ch1")).statusCode).toBe(200);

    const apiList = JSON.parse((await inject(b, { method: "GET", url: "/api/channels" })).body);
    expect(apiList.map((c) => c.channelId)).toEqual(["ch1"]);

    const whepList = JSON.parse((await inject(b, { method: "GET", url: "/whep/channel" })).body);
    expect(whepList.map((c) => c.channelId)).toEqual(["ch1"]);

    const res = await inject(b, {
      method: "POST",
      url: "/whep/channel/ch1",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    expect(res.statusCode).toBe(201);
    expect(b.createViewer).toHaveBeenCalledWith("ch1", "conf-1", channelBody.mediaStreams);
  });

  it("B can create WHPP viewers for a channel created on A", async () => {
    const whpp = await newInstance(WHPPEndpoint, "/whpp");
    try {
      await createChannel(a, "ch1");
      const res = await inject(whpp, {
        method: "POST",
        url: "/whpp/channel/ch1",
        headers: { "content-type": "application/whpp+json" },
        payload: "{}",
      });
      expect(res.statusCode).toBe(201);
      expect(whpp.createViewer).toHaveBeenCalledWith("ch1", "conf-1", channelBody.mediaStreams);
    } finally {
      await whpp.server.close();
      await whpp.channelManager.close();
    }
  });

  it("concurrent create of the same channelId on two instances: exactly one succeeds", async () => {
    const [ra, rb] = await Promise.all([createChannel(a, "dup"), createChannel(b, "dup")]);
    expect([ra.statusCode, rb.statusCode].sort()).toEqual([200, 500]);
    const list = JSON.parse((await inject(a, { method: "GET", url: "/api/channels" })).body);
    expect(list).toHaveLength(1);
  });

  const connectViewerOnB = async (channelId: string) => {
    await inject(b, {
      method: "POST",
      url: `/whep/channel/${channelId}`,
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    const viewer = b.createViewer.mock.results[b.createViewer.mock.results.length - 1].value;
    viewer.emit("connect");
    // addViewer awaits a store round trip
    for (let i = 0; i < 20 && b.channelManager.getLocalViewers(channelId).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(b.channelManager.getLocalViewers(channelId)).toHaveLength(1);
    return viewer;
  };

  it("DELETE on A removes the channel for both; B destroys its viewers on next access", async () => {
    await createChannel(a, "ch1");
    const viewer = await connectViewerOnB("ch1");

    expect((await inject(a, { method: "DELETE", url: "/api/channel/ch1" })).statusCode).toBe(204);
    const list = JSON.parse((await inject(b, { method: "GET", url: "/api/channels" })).body);
    expect(list).toEqual([]);

    const patch = await inject(b, {
      method: "PATCH",
      url: `/whep/channel/ch1/${viewer.getId()}`,
      headers: { "content-type": "application/sdp" },
      payload: "v=0\r\n",
    });
    expect(patch.statusCode).toBe(404);
    expect(viewer.destroy).toHaveBeenCalledTimes(1);
    expect(b.channelManager.getLocalViewers("ch1")).toEqual([]);
  });

  it("B's periodic local sweep destroys viewers of a channel deleted on A", async () => {
    await createChannel(a, "ch1");
    const viewer = await connectViewerOnB("ch1");
    await inject(a, { method: "DELETE", url: "/api/channel/ch1" });

    await b.channelManager.sweepLocalViewers();
    expect(viewer.destroy).toHaveBeenCalledTimes(1);
  });

  it("idle expiry goes through the key TTL and is refreshed by viewer activity", async () => {
    await createChannel(a, "ch1");
    const viewer = await connectViewerOnB("ch1");

    server.advance(40_000);
    const patch = await inject(b, {
      method: "PATCH",
      url: `/whep/channel/ch1/${viewer.getId()}`,
      headers: { "content-type": "application/sdp" },
      payload: "v=0\r\n",
    });
    expect(patch.statusCode).toBe(204); // touchChannel refreshed the TTL
    server.advance(40_000);
    expect(JSON.parse((await inject(a, { method: "GET", url: "/api/channels" })).body)).toHaveLength(1);

    server.advance(60_001);
    expect(JSON.parse((await inject(a, { method: "GET", url: "/api/channels" })).body)).toEqual([]);
    await b.channelManager.sweepLocalViewers();
    expect(viewer.destroy).toHaveBeenCalledTimes(1);
  });

  it("returns 503 and an unhealthy /healthcheck while the store is unreachable, keeping local viewers", async () => {
    await createChannel(a, "ch1");
    const viewer = await connectViewerOnB("ch1");
    expect((await inject(b, { method: "GET", url: "/" })).statusCode).toBe(200);

    await server.stop();
    for (let i = 0; i < 200 && b.channelManager.isStoreHealthy(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect((await inject(b, { method: "GET", url: "/" })).statusCode).toBe(503);
    const health = await inject(b, { method: "GET", url: "/healthcheck" });
    expect(health.statusCode).toBe(503);
    expect(JSON.parse(health.body).status).toBe("UNHEALTHY");
    expect((await createChannel(b, "ch2")).statusCode).toBe(503);
    expect((await inject(b, { method: "GET", url: "/api/channels" })).statusCode).toBe(503);
    expect((await inject(b, { method: "DELETE", url: "/api/channel/ch1" })).statusCode).toBe(503);
    expect((await inject(b, { method: "GET", url: "/whep/channel" })).statusCode).toBe(503);
    expect(
      (
        await inject(b, {
          method: "POST",
          url: "/whep/channel/ch1",
          headers: { "content-type": "application/sdp" },
          payload: "",
        })
      ).statusCode,
    ).toBe(503);
    expect(
      (
        await inject(b, {
          method: "DELETE",
          url: `/whep/channel/ch1/${viewer.getId()}`,
        })
      ).statusCode,
    ).toBe(503);
    // Same for the instance-aware viewer resource path.
    expect(
      (
        await inject(b, {
          method: "DELETE",
          url: `/whep/channel/ch1/${b.getInstanceId()}/${viewer.getId()}`,
        })
      ).statusCode,
    ).toBe(503);

    await b.channelManager.sweepLocalViewers();
    expect(viewer.destroy).not.toHaveBeenCalled();

    await server.restart();
    await b.channelManager.getStore().waitUntilReady(2000);
    await flush();
    expect((await inject(b, { method: "GET", url: "/healthcheck" })).statusCode).toBe(200);
    expect((await inject(b, { method: "GET", url: "/api/channels" })).statusCode).toBe(200);
  });
});
