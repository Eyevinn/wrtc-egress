import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WHPPEndpoint } from "../whpp";
import { WhppAnswerRequest } from "./requests";
import { WhppViewer } from "./viewer";
import { httpStatusForError } from "../../core/store/errors";
import {
  ViewerParams,
  ViewerRouting,
  findLocalViewer,
  getPathInstanceId,
  getViewerResourceSuffix,
} from "../viewerRouting";

type Request = FastifyRequest<{
  Params: {
    channelId: string;
  };
}>;

type PutRequest = FastifyRequest<{
  Params: ViewerParams;
  Body: WhppAnswerRequest;
}>;

type PatchRequest = FastifyRequest<{
  Params: ViewerParams;
  Body: WhppAnswerRequest;
}>;

type PostRequest = FastifyRequest<{
  Params: {
    channelId: string;
  };
  Body: {};
}>;

export default function (fastify: FastifyInstance, opts: any, done) {
  const adapter: WHPPEndpoint = opts.adapter;
  const routing: ViewerRouting | undefined = opts.routing;

  fastify.addContentTypeParser(
    "application/whpp+json",
    { parseAs: "string" },
    (req, body: string, done) => {
      try {
        const json = JSON.parse(body);
        done(null, json);
      } catch (err) {
        err.statusCode = 400;
        done(err, undefined);
      }
    },
  );

  fastify.options(
    "/channel/:channelId",
    {},
    async (request: PostRequest, reply: FastifyReply) => {
      try {
        reply.headers({
          Accept: ["application/json", "application/whpp+json"],
        });
        reply.code(204).send();
      } catch (e) {
        console.error(e);
        const err = new Error(
          "Options request failed, see server logs for more details",
        );
        reply.code(httpStatusForError(e)).send(err.message);
      }
    },
  );

  fastify.post(
    "/channel/:channelId",
    {},
    async (request: PostRequest, reply: FastifyReply) => {
      try {
        const channelId = request.params.channelId;

        const resourceId = await adapter.getResourceIdForChannel(channelId);
        const mediaStreams = await adapter.getMediaStreamsForChannel(channelId);
        const viewer = adapter.createViewer(
          channelId,
          resourceId,
          mediaStreams,
        );

        viewer.on("connect", () => {
          adapter
            .addViewerToChannel(channelId, viewer)
            .catch((err) => console.error(err));
        });
        viewer.on("disconnect", () => {
          adapter
            .removeViewerFromChannel(channelId, viewer)
            .catch((err) => console.error(err));
        });

        const responseBody = await viewer.generateOfferResponse();

        reply
          .code(201)
          .headers({
            "Content-type": "application/whpp+json",
            Location:
              adapter.getBaseUrl() +
              getViewerResourceSuffix(
                channelId,
                viewer.getId(),
                getPathInstanceId(routing),
              ),
          })
          .send(responseBody);
      } catch (e) {
        console.error(e);
        const err = new Error(
          "Exception thrown when handling a new WHPP client connection, see server logs for more details",
        );
        reply.code(httpStatusForError(e)).send(err.message);
      }
    },
  );

  // Viewer resources. Both path shapes are always served: the single-instance
  // shape, and the shape carrying the id of the instance that holds the viewer
  // (see ../viewerRouting.ts).
  const viewerPaths = [
    "/channel/:channelId/:viewerId",
    "/channel/:channelId/:instanceId/:viewerId",
  ];

  const handleOptions = async (request: PatchRequest, reply: FastifyReply) => {
    const channelId = request.params.channelId;
    const viewerId = request.params.viewerId;

    console.log(`channelId ${channelId}, viewerId ${viewerId}`);

    try {
      const viewer = await findLocalViewer(
        adapter,
        routing,
        request.params,
        "OPTIONS",
      );
      if (!viewer) {
        reply.code(404).send();
        return;
      }

      let allowedMethods = ["PUT"];
      if (viewer.supportIceTrickle()) {
        allowedMethods.push("PATCH");
      }

      reply.headers({
        Accept: ["application/json", "application/whpp+json"],
        Allow: allowedMethods,
      });
      reply.code(204).send();
    } catch (e) {
      console.error(e);
      const err = new Error(
        "Exception thrown see server logs for more details",
      );
      reply.code(httpStatusForError(e)).send(err.message);
    }
  };

  const handlePut = async (request: PutRequest, reply: FastifyReply) => {
    try {
      const channelId = request.params.channelId;
      const viewerId = request.params.viewerId;

      console.log(`channelId ${channelId}, viewerId ${viewerId}`);

      const viewer = await findLocalViewer(
        adapter,
        routing,
        request.params,
        "PUT",
      );
      if (!viewer) {
        reply.code(404).send();
        return;
      }

      await adapter.touchChannel(channelId);
      await viewer.handleAnswerRequest(request.body);
      reply.code(204).send();
    } catch (e) {
      console.error(e);
      const err = new Error(
        "Exception thrown when handling answer from WHPP client",
      );
      reply.code(httpStatusForError(e)).send(err.message);
    }
  };

  const handlePatch = async (request: PatchRequest, reply: FastifyReply) => {
    try {
      const channelId = request.params.channelId;
      const viewerId = request.params.viewerId;

      console.log(`channelId ${channelId}, viewerId ${viewerId}`);

      const viewer = await findLocalViewer(
        adapter,
        routing,
        request.params,
        "PATCH",
      );
      if (!viewer) {
        reply.code(404).send();
        return;
      }

      if (viewer.supportIceTrickle()) {
        await adapter.touchChannel(channelId);
        await viewer.handleIceCandidateRequest(request.body);
        reply.code(204).send();
      } else {
        reply.code(405).send();
      }
    } catch (e) {
      console.error(e);
      const err = new Error("Exception thrown when handling ICE candidate");
      reply.code(httpStatusForError(e)).send(err.message);
    }
  };

  for (const path of viewerPaths) {
    fastify.options(path, {}, handleOptions);
    fastify.put(path, {}, handlePut);
    fastify.patch(path, {}, handlePatch);
  }

  fastify.get(
    "/channel",
    {},
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const channels = await adapter.getChannelList();
        reply.code(200).send(
          channels.map((channelId) => {
            return {
              channelId: channelId,
              resource: adapter.getBaseUrl() + "/channel/" + channelId,
            };
          }),
        );
      } catch (e) {
        console.error(e);
        const err = new Error("Exception thrown when listing channels");
        reply.code(httpStatusForError(e)).send(err.message);
      }
    },
  );
  done();
}
