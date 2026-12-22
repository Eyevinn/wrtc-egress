import fastify from "fastify";
import api from "./fastify";

describe("WHPP viewer routing by instance id", () => {
  let app;
  let adapter;
  let viewer;
  let warnSpy;

  const makeApp = (routing?) => {
    app = fastify({ ignoreTrailingSlash: true });
    app.register(api, { prefix: "/whpp", adapter, routing });
  };

  const post = () =>
    app.inject({
      method: "POST",
      url: "/whpp/channel/abc",
      headers: { "content-type": "application/whpp+json" },
      payload: "{}",
    });

  const answer = (method: string, url: string) =>
    app.inject({
      method,
      url,
      headers: { "content-type": "application/whpp+json" },
      payload: JSON.stringify({ answer: "answer-sdp" }),
    });

  const loggedEvents = () =>
    warnSpy.mock.calls
      .map((args) => {
        try {
          return JSON.parse(args[0]);
        } catch {
          return undefined;
        }
      })
      .filter((entry) => entry && entry.event === "viewer_not_local");

  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    viewer = {
      on: jest.fn(),
      getId: () => "viewer-uuid",
      generateOfferResponse: jest
        .fn()
        .mockResolvedValue({ offer: "v=0\r\n", mediaStreams: [] }),
      handleAnswerRequest: jest.fn().mockResolvedValue(undefined),
      supportIceTrickle: () => false,
    };
    adapter = {
      getBaseUrl: () => "http://edge.example:8001/whpp",
      getResourceIdForChannel: () => "resource-1",
      getMediaStreamsForChannel: () => ({}),
      createViewer: jest.fn(() => viewer),
      addViewerToChannel: jest.fn(),
      removeViewerFromChannel: jest.fn(),
      getViewerForChannel: jest.fn((channelId, viewerId) =>
        channelId === "abc" && viewerId === "viewer-uuid" ? viewer : undefined,
      ),
      touchChannel: jest.fn(),
    };
  });

  afterEach(() => {
    app.close();
    jest.restoreAllMocks();
  });

  test("without a configured instance id the Location keeps the single-instance shape", async () => {
    makeApp({ instanceId: "random-startup-id", inPath: false });
    const response = await post();
    expect(response.statusCode).toEqual(201);
    expect(response.headers["location"]).toEqual(
      "http://edge.example:8001/whpp/channel/abc/viewer-uuid",
    );

    const put = await answer("PUT", "/whpp/channel/abc/viewer-uuid");
    expect(put.statusCode).toEqual(204);
    expect(viewer.handleAnswerRequest).toHaveBeenCalledWith({
      answer: "answer-sdp",
    });
  });

  test("with a configured instance id the Location contains it and PUT reaches the viewer", async () => {
    makeApp({ instanceId: "edge-1", inPath: true });
    const response = await post();
    expect(response.statusCode).toEqual(201);
    const location = new URL(<string>response.headers["location"]);
    expect(location.pathname).toEqual("/whpp/channel/abc/edge-1/viewer-uuid");

    const put = await answer("PUT", location.pathname);
    expect(put.statusCode).toEqual(204);
    expect(viewer.handleAnswerRequest).toHaveBeenCalled();
    expect(loggedEvents()).toEqual([]);
  });

  test.each(["PUT", "PATCH", "OPTIONS"])(
    "%s naming another instance returns 404 and logs viewer_not_local",
    async (method) => {
      makeApp({ instanceId: "edge-1", inPath: true });
      const response = await answer(
        method,
        "/whpp/channel/abc/edge-2/viewer-uuid",
      );
      expect(response.statusCode).toEqual(404);
      expect(viewer.handleAnswerRequest).not.toHaveBeenCalled();
      expect(loggedEvents()).toEqual([
        expect.objectContaining({
          event: "viewer_not_local",
          method,
          channelId: "abc",
          viewerId: "viewer-uuid",
          instanceId: "edge-1",
          requestedInstanceId: "edge-2",
        }),
      ]);
    },
  );

  test.each(["PUT", "PATCH", "OPTIONS"])(
    "%s for an unknown viewer returns 404 (not 500)",
    async (method) => {
      makeApp({ instanceId: "random-startup-id", inPath: false });
      const response = await answer(method, "/whpp/channel/abc/unknown-viewer");
      expect(response.statusCode).toEqual(404);
      expect(loggedEvents()).toEqual([
        expect.objectContaining({
          event: "viewer_not_local",
          channelId: "abc",
          viewerId: "unknown-viewer",
          instanceId: "random-startup-id",
        }),
      ]);
    },
  );
});
