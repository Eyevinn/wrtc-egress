import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ChannelManager } from "./channelManager";

export default function (fastify: FastifyInstance, opts: any, done) {
  const channelManager: ChannelManager | undefined = opts.channelManager;
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    if (channelManager && !channelManager.isStoreHealthy()) {
      reply
        .code(503)
        .send({ status: "UNHEALTHY", reason: "channel store unreachable" });
      return;
    }
    reply.code(200).send({ status: "OK" });
  };
  fastify.get("/", {}, handler);
  fastify.get("/healthcheck", {}, handler);
  done();
}
