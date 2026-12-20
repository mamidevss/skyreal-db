import http from "node:http";
import https from "node:https";
import { authorization, rateLimiter } from "../middleware/access.js";
import { check, copy, integer, object, own, pack, SkyrealError, unpack } from "../utils/value.js";
import { operations, protocol } from "./protocol.js";

const loopback = new Set(["127.0.0.1", "::1"]);
const statuses = new Map([
  ["INVALID_ARGUMENT", 400], ["VALIDATION", 422], ["DUPLICATE_KEY", 409],
  ["NOT_CONNECTED", 503], ["IO_ERROR", 503], ["PAYLOAD_TOO_LARGE", 413],
  ["UNSUPPORTED_MEDIA_TYPE", 415], ["RESPONSE_TOO_LARGE", 422]
]);

function send(response, status, body, extra = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra
  });
  response.end(text);
}

function failure(response, status, code, message, headers = {}) {
  send(response, status, { error: { code, message } }, { Connection: "close", ...headers });
}

async function readRequest(request, maximum) {
  const type = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  check(type === "application/json", "Expected application/json", "UNSUPPORTED_MEDIA_TYPE");
  const length = request.headers["content-length"];
  if (length !== undefined) check(Number(length) <= maximum, "Request body is too large", "PAYLOAD_TOO_LARGE");
  const chunks = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    check(size <= maximum, "Request body is too large", "PAYLOAD_TOO_LARGE");
    chunks.push(part);
  }
  let parsed;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new SkyrealError("INVALID_ARGUMENT", "Invalid JSON body"); }
  object(parsed);
  check(Object.keys(parsed).every(key => ["encoding", "args"].includes(key)), "Unexpected request property");
  check(parsed.encoding === undefined || parsed.encoding === protocol, "Invalid request encoding");
  const args = parsed.encoding === protocol ? unpack(parsed.args, { regex: true }) : copy(parsed.args);
  check(Array.isArray(args), "args must be an array");
  return { args, encoded: parsed.encoding === protocol };
}

export class SkyrealServer {
  #server;
  #db;
  #host;
  #port;
  #phase = "stopped";
  #active = 0;

  constructor(db, options = {}) {
    object(options);
    check(db && typeof db.collection === "function", "Database is required");
    const { host = "127.0.0.1", port = 4000, tls, tokens = [], allowAnonymous = false,
      rateLimit, maxBodyBytes = 1024 * 1024, maxResponseBytes = 8 * 1024 * 1024, maxConcurrent = 64 } = options;
    check(typeof host === "string" && host.length > 0, "Invalid host");
    check(typeof allowAnonymous === "boolean" && (!allowAnonymous || loopback.has(host)), "Anonymous mode requires a numeric loopback address");
    check(loopback.has(host) || tls, "TLS is required outside loopback");
    check(Array.isArray(tokens) && (!allowAnonymous || tokens.length === 0), "Use tokens or anonymous mode");
    this.#host = host;
    this.#port = integer(port, 0, 65535);
    this.#db = db;
    integer(maxBodyBytes, 1, 16 * 1024 * 1024);
    integer(maxResponseBytes, 1, 64 * 1024 * 1024);
    integer(maxConcurrent, 1, 1024);
    const authorize = authorization(tokens);
    const rate = rateLimiter(rateLimit);
    const handler = async (request, response) => {
      if (this.#active >= maxConcurrent) {
        failure(response, 503, "BUSY", "Server is busy");
        return;
      }
      this.#active++;
      try {
        const wait = rate(request.socket.remoteAddress ?? "unknown");
        if (wait) {
          failure(response, 429, "RATE_LIMIT", "Too many requests", { "Retry-After": String(wait) });
          return;
        }
        if (request.method === "GET" && request.url === "/health") {
          send(response, db.connected ? 200 : 503, { status: db.connected ? "ok" : "unavailable" });
          return;
        }
        const route = /^\/v1\/collections\/([A-Za-z0-9_-]{1,64})\/([A-Za-z]+)$/.exec(request.url);
        if (!route || !own(operations, route[2])) {
          failure(response, 404, "NOT_FOUND", "Endpoint not found");
          return;
        }
        if (request.method !== "POST") {
          failure(response, 405, "METHOD_NOT_ALLOWED", "Use POST", { Allow: "POST" });
          return;
        }
        const [, name, operation] = route;
        const [permission, minimum, maximum] = operations[operation];
        const access = allowAnonymous ? 200 : authorize(request.headers.authorization, permission, name);
        if (access === 401) {
          failure(response, access, "UNAUTHORIZED", "Valid API token required", { "WWW-Authenticate": "Bearer" });
          return;
        }
        if (access === 403) {
          failure(response, access, "FORBIDDEN", "Permission denied");
          return;
        }
        check(db.connected, "Database unavailable", "NOT_CONNECTED");
        const { args, encoded } = await readRequest(request, maxBodyBytes);
        check(args.length >= minimum && args.length <= maximum, "Invalid argument count");
        const collection = db.collection(name);
        const result = await collection[operation](...args);
        const payload = { data: encoded ? pack(result) : result };
        check(Buffer.byteLength(JSON.stringify(payload)) <= maxResponseBytes, "Response is too large", "RESPONSE_TOO_LARGE");
        send(response, 200, payload);
      } catch (error) {
        if (!response.destroyed && !response.headersSent) {
          const status = error instanceof SkyrealError ? statuses.get(error.code) : undefined;
          if (!status || status >= 500) failure(response, status ?? 500, status ? "UNAVAILABLE" : "INTERNAL", status ? "Database unavailable" : "Internal server error");
          else failure(response, status, error.code, error.message);
        }
      } finally {
        this.#active--;
      }
    };
    const settings = { requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000, maxHeaderSize: 8192 };
    this.#server = tls ? https.createServer({ ...tls, ...settings, minVersion: "TLSv1.2" }, handler) :
      http.createServer(settings, handler);
    this.#server.setTimeout(20000, socket => socket.destroy());
    this.#server.maxConnections = 1024;
  }

  get address() { return this.#server.address(); }

  async start() {
    if (this.#phase === "started") return this.address;
    check(this.#phase === "stopped" && this.#db.connected, "Server needs a connected database and must be stopped");
    this.#phase = "starting";
    try {
      await new Promise((resolve, reject) => {
        const fail = error => reject(error);
        this.#server.once("error", fail);
        this.#server.listen(this.#port, this.#host, () => {
          this.#server.off("error", fail);
          resolve();
        });
      });
      this.#phase = "started";
      return this.address;
    } catch (error) {
      this.#phase = "stopped";
      throw error;
    }
  }

  async stop() {
    if (this.#phase === "stopped") return;
    check(this.#phase === "started", "Server lifecycle operation already in progress");
    this.#phase = "stopping";
    try {
      await new Promise((resolve, reject) => this.#server.close(error => error ? reject(error) : resolve()));
    } finally {
      this.#phase = "stopped";
    }
  }
}
