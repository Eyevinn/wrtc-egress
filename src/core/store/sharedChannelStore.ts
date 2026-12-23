import { ChannelMeta, ChannelStore } from "../channelStore";
import { KvClient, KvClientOptions, parseStoreUrl } from "./client";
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
    return reply === "OK";
  }

  async get(channelId: string): Promise<ChannelMeta | undefined> {
    const key = this.key(channelId);
    const [raw, pttl] = await Promise.all([
      this.cmd(["GET", key]),
      this.idleTtlMs ? this.cmd(["PTTL", key]) : Promise.resolve(null),
    ]);
    return this.decode(raw, pttl);
  }

  async touch(channelId: string): Promise<void> {
    const key = this.key(channelId);
    if (this.idleTtlMs) {
      await this.cmd(["PEXPIRE", key, this.idleTtlMs]);
      return;
    }
    // No TTL: keep lastActivityAt in the record. XX never resurrects a
    // channel deleted in between.
    const meta = this.decode(await this.cmd(["GET", key]), null);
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
        throw new Error("Unexpected SCAN reply from channel store");
      }
      cursor = reply[0];
      for (const k of reply[1]) {
        if (typeof k === "string") {
          keys.add(k);
        }
      }
    } while (cursor !== "0");

    const all = Array.from(keys);
    const result: ChannelMeta[] = [];
    for (let i = 0; i < all.length; i += MGET_BATCH) {
      const batch = all.slice(i, i + MGET_BATCH);
      const [values, ...pttls] = await Promise.all([
        this.cmd(["MGET", ...batch]),
        ...(this.idleTtlMs ? batch.map((k) => this.cmd(["PTTL", k])) : []),
      ]);
      if (!Array.isArray(values) || values.length !== batch.length) {
        throw new Error("Unexpected MGET reply from channel store");
      }
      values.forEach((raw, idx) => {
        const meta = this.decode(raw, this.idleTtlMs ? pttls[idx] : null);
        if (meta) {
          result.push(meta);
        }
      });
    }
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private key(channelId: string): string {
    return this.prefix + "channel:" + channelId;
  }

  private async cmd(args: (string | number)[]): Promise<RespValue> {
    const reply = await this.client.command(args);
    if (reply instanceof RespError) {
      throw new Error(`Channel store error: ${reply.message}`);
    }
    return reply;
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
