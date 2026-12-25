import { ChannelMeta, ChannelStore } from "../channelStore";
import {
  isLoopbackHost,
  KvClient,
  KvClientOptions,
  ParsedStoreUrl,
  parseStoreUrl,
} from "./client";
import { StoreUnavailableError } from "./errors";
import { RespError, RespValue } from "./resp";

export const DEFAULT_KEY_PREFIX = "wrtc-egress:";

export interface SharedChannelStoreOptions {
  /** `<scheme>://[[username]:password@]host[:port][/db]` */
  url: string;
  /** Namespace for every key. Default `wrtc-egress:`. */
  keyPrefix?: string;
  /**
   * Idle TTL in milliseconds, enforced with the store's key expiry. Must be
   * the same on every instance sharing the store. Unset or 0: never expire.
   */
  idleTtlMs?: number;
  /** Connection tuning, passed to the wire client. */
  client?: Omit<
    KvClientOptions,
    "host" | "port" | "tls" | "username" | "password" | "db"
  >;
}

const SCAN_COUNT = 200;
const MGET_BATCH = 500;

/**
 * Error reply codes meaning the store cannot serve requests on this
 * connection right now (still loading its data set, a read-only replica after
 * a failover, lost authentication, no reachable primary, busy running a
 * script). They fail the request with StoreUnavailableError and drop the
 * connection, so the healthcheck reports unhealthy and the client reconnects
 * (and re-authenticates) with backoff.
 */
const CONNECTION_UNAVAILABLE_CODES = new Set([
  "LOADING",
  "READONLY",
  "NOAUTH",
  "MASTERDOWN",
  "BUSY",
  "TRYAGAIN",
  "CLUSTERDOWN",
]);
/**
 * Error reply codes meaning the store refuses writes (out of memory, failed
 * persistence). The request fails with StoreUnavailableError, but the
 * connection is kept because reads still work.
 */
const WRITE_UNAVAILABLE_CODES = new Set(["OOM", "MISCONF"]);

/**
 * ChannelStore backed by an external RESP-compatible key-value store, so
 * several egress instances share channel metadata.
 *
 * Key layout (prefix `P`, default `wrtc-egress:`):
 *   `P` + `channel:` + channelId  ->  JSON ChannelMeta, key expiry = idle TTL
 *
 * - create: `SET key json NX PX ttl` (atomic create-if-absent across instances)
 * - touch:  `PEXPIRE key ttl` (lastActivityAt is derived from the remaining TTL)
 * - list:   `SCAN 0 MATCH P channel:* ...` + `MGET` / `PTTL`
 *
 * The store expires idle channels itself, so no instance runs a reaper and
 * onExpired is not implemented: ChannelManager notices missing channels on
 * access or with its periodic local sweep.
 */
export class SharedChannelStore implements ChannelStore {
  private client: KvClient;
  private prefix: string;
  private idleTtlMs?: number;

  constructor(opts: SharedChannelStoreOptions) {
    const target = parseStoreUrl(opts.url);
    this.prefix = opts.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.idleTtlMs =
      opts.idleTtlMs !== undefined && opts.idleTtlMs > 0
        ? Math.floor(opts.idleTtlMs)
        : undefined;
    logStoreConfig(target);
    this.client = new KvClient({ ...opts.client, ...target });
    this.client.connect();
  }

  /** Resolves once connected; rejects with StoreUnavailableError on timeout. */
  waitUntilReady(timeoutMs?: number): Promise<void> {
    return this.client.waitUntilReady(timeoutMs);
  }

  isHealthy(): boolean {
    return this.client.isReady();
  }

  async create(meta: ChannelMeta): Promise<boolean> {
    const args: (string | number)[] = [
      "SET",
      this.key(meta.channelId),
      JSON.stringify(meta),
      "NX",
    ];
    if (this.idleTtlMs) {
      args.push("PX", this.idleTtlMs);
    }
    const reply = await this.cmd(args);
    if (reply === "OK") {
      return true;
    }
    if (reply === null) {
      return false;
    }
    throw this.protocolViolation("SET");
  }

  async get(channelId: string): Promise<ChannelMeta | undefined> {
    const key = this.key(channelId);
    const [raw, pttl] = await Promise.all([
      this.cmd(["GET", key]),
      this.idleTtlMs ? this.cmd(["PTTL", key]) : Promise.resolve(null),
    ]);
    this.expectValue(raw, "GET");
    this.expectTtl(pttl, "PTTL");
    return this.decode(raw, pttl);
  }

  /** Looks up several channels with batched MGET round trips. */
  async getMany(channelIds: string[]): Promise<(ChannelMeta | undefined)[]> {
    return this.fetchMany(channelIds.map((id) => this.key(id)));
  }

  async touch(channelId: string): Promise<void> {
    const key = this.key(channelId);
    if (this.idleTtlMs) {
      await this.cmd(["PEXPIRE", key, this.idleTtlMs]);
      return;
    }
    // No TTL: keep lastActivityAt in the record. XX never resurrects a
    // channel deleted in between.
    const raw = await this.cmd(["GET", key]);
    this.expectValue(raw, "GET");
    const meta = this.decode(raw, null);
    if (meta) {
      meta.lastActivityAt = Date.now();
      await this.cmd(["SET", key, JSON.stringify(meta), "XX"]);
    }
  }

  async delete(channelId: string): Promise<void> {
    await this.cmd(["DEL", this.key(channelId)]);
  }

  async list(): Promise<ChannelMeta[]> {
    const pattern = escapeGlob(this.prefix + "channel:") + "*";
    const keys = new Set<string>();
    let cursor = "0";
    do {
      const reply = await this.cmd([
        "SCAN",
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        SCAN_COUNT,
      ]);
      if (
        !Array.isArray(reply) ||
        reply.length !== 2 ||
        typeof reply[0] !== "string" ||
        !Array.isArray(reply[1])
      ) {
        throw this.protocolViolation("SCAN");
      }
      cursor = reply[0];
      for (const k of reply[1]) {
        if (typeof k === "string") {
          keys.add(k);
        }
      }
    } while (cursor !== "0");

    const result = (await this.fetchMany(Array.from(keys))).filter(
      (meta): meta is ChannelMeta => meta !== undefined,
    );
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private key(channelId: string): string {
    return this.prefix + "channel:" + channelId;
  }

  /** MGET (+ PTTL) in batches; one entry per key, in order. */
  private async fetchMany(keys: string[]): Promise<(ChannelMeta | undefined)[]> {
    const result: (ChannelMeta | undefined)[] = [];
    for (let i = 0; i < keys.length; i += MGET_BATCH) {
      const batch = keys.slice(i, i + MGET_BATCH);
      const [values, ...pttls] = await Promise.all([
        this.cmd(["MGET", ...batch]),
        ...(this.idleTtlMs ? batch.map((k) => this.cmd(["PTTL", k])) : []),
      ]);
      if (!Array.isArray(values) || values.length !== batch.length) {
        throw this.protocolViolation("MGET");
      }
      values.forEach((raw, idx) => {
        this.expectValue(raw, "MGET");
        const pttl = this.idleTtlMs ? pttls[idx] : null;
        this.expectTtl(pttl, "PTTL");
        result.push(this.decode(raw, pttl));
      });
    }
    return result;
  }

  private async cmd(args: (string | number)[]): Promise<RespValue> {
    const reply = await this.client.command(args);
    if (reply instanceof RespError) {
      const code = reply.message.split(" ", 1)[0].toUpperCase();
      if (CONNECTION_UNAVAILABLE_CODES.has(code)) {
        this.client.invalidate(`Channel store unavailable: ${code}`);
        throw new StoreUnavailableError(`Channel store unavailable: ${code}`);
      }
      if (WRITE_UNAVAILABLE_CODES.has(code)) {
        throw new StoreUnavailableError(`Channel store unavailable: ${code}`);
      }
      throw new Error(`Channel store error: ${reply.message}`);
    }
    return reply;
  }

  /** A GET / MGET element must be a bulk string or null. */
  private expectValue(raw: RespValue, command: string): void {
    if (raw !== null && typeof raw !== "string") {
      throw this.protocolViolation(command);
    }
  }

  /** A PTTL reply must be an integer (or null when PTTL was not sent). */
  private expectTtl(pttl: RespValue, command: string): void {
    if (pttl !== null && typeof pttl !== "number") {
      throw this.protocolViolation(command);
    }
  }

  /**
   * A reply of the wrong shape means the connection can no longer be
   * trusted to be in sync: drop it, like a parse error.
   */
  private protocolViolation(command: string): StoreUnavailableError {
    const reason = `Unexpected ${command} reply from channel store`;
    this.client.invalidate(reason);
    return new StoreUnavailableError(reason);
  }

  private decode(raw: RespValue, pttl: RespValue): ChannelMeta | undefined {
    if (raw === null) {
      return undefined;
    }
    let meta: ChannelMeta;
    try {
      meta = typeof raw === "string" ? JSON.parse(raw) : undefined;
    } catch (e) {
      meta = undefined;
    }
    if (
      !meta ||
      typeof meta !== "object" ||
      typeof meta.channelId !== "string" ||
      typeof meta.createdAt !== "number" ||
      typeof meta.lastActivityAt !== "number"
    ) {
      console.error(
        JSON.stringify({ event: "channel_store_malformed_record" }),
      );
      return undefined;
    }
    if (this.idleTtlMs && typeof pttl === "number" && pttl >= 0) {
      // Remaining TTL is relative, so this does not depend on clock sync
      // between instances and the store.
      const derived = Date.now() - (this.idleTtlMs - pttl);
      meta.lastActivityAt = Math.max(meta.lastActivityAt, derived);
    }
    return meta;
  }
}

/**
 * Logs the selected transport without credentials, and warns when a password
 * would cross the network in cleartext.
 */
function logStoreConfig(target: ParsedStoreUrl): void {
  console.log(
    JSON.stringify({
      event: "channel_store_config",
      tls: target.tls,
      host: target.host,
      port: target.port,
      db: target.db ?? 0,
      auth: target.password !== undefined,
    }),
  );
  if (!target.tls && target.password !== undefined && !isLoopbackHost(target.host)) {
    console.warn(
      JSON.stringify({
        event: "channel_store_plaintext_credentials",
        host: target.host,
        port: target.port,
        message:
          "The channel store password is sent without TLS to a non-loopback host. " +
          "Use resps:// or ?tls=true unless the network path is trusted.",
      }),
    );
  }
}

function escapeGlob(s: string): string {
  return s.replace(/[*?[\]\\]/g, "\\$&");
}

/**
 * Builds a SharedChannelStore from CHANNEL_STORE_URL, or returns undefined
 * when it is unset.
 */
export function sharedChannelStoreFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SharedChannelStore | undefined {
  if (!env.CHANNEL_STORE_URL) {
    return undefined;
  }
  return new SharedChannelStore({
    url: env.CHANNEL_STORE_URL,
    keyPrefix: env.CHANNEL_STORE_KEY_PREFIX,
    idleTtlMs: parseInt(env.CHANNEL_IDLE_TTL_MS || "900000"),
  });
}
