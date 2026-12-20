import { collectionName } from "../storage/frame.js";
import { Query } from "../query/options.js";
import { operations, protocol } from "../server/protocol.js";
import { check, copy, integer, object, pack, SkyrealError, unpack } from "../utils/value.js";

export class SkyrealClient {
  #base;
  #token;
  #timeout;

  constructor(options) {
    object(options);
    const { url, token, timeoutMs = 10000 } = options;
    try { this.#base = new URL(url); }
    catch { throw new SkyrealError("INVALID_ARGUMENT", "Invalid server URL"); }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.#base.hostname);
    check((this.#base.protocol === "https:" || (this.#base.protocol === "http:" && loopback)) &&
      !this.#base.username && !this.#base.password && !this.#base.search && !this.#base.hash &&
      this.#base.pathname === "/", "Use an HTTPS origin or a loopback HTTP origin");
    check(token === undefined || (typeof token === "string" && /^[A-Za-z0-9._~+\/=-]{32,256}$/.test(token)), "Invalid API token");
    this.#token = token;
    this.#timeout = integer(timeoutMs, 1, 600000);
  }

  async #request(path, args) {
    const headers = { Accept: "application/json" };
    if (this.#token) headers.Authorization = "Bearer " + this.#token;
    const options = { headers, redirect: "error", signal: AbortSignal.timeout(this.#timeout) };
    if (args) {
      headers["Content-Type"] = "application/json";
      options.method = "POST";
      options.body = JSON.stringify({ encoding: protocol, args: pack(args, { regex: true }) });
    }
    let response;
    let payload;
    try {
      response = await fetch(new URL(path, this.#base), options);
      payload = await response.json();
    } catch (cause) {
      throw new SkyrealError("NETWORK", "Could not read the server response", { cause });
    }
    if (path === "/health" && [200, 503].includes(response.status) && ["ok", "unavailable"].includes(payload?.status)) return payload;
    if (!response.ok) {
      throw new SkyrealError(payload?.error?.code ?? "HTTP_ERROR", payload?.error?.message ?? "HTTP " + response.status);
    }
    return unpack(payload?.data);
  }

  async health() { return this.#request("/health"); }

  collection(name) {
    const root = "/v1/collections/" + collectionName(name) + "/";
    const remote = { name };
    for (const operation of Object.keys(operations)) {
      if (operation === "find" || operation === "findOne" || operation === "findById") {
        remote[operation] = (input = {}, options = {}) => {
          const frozen = copy(input, { regex: true });
          return new Query(settings => this.#request(root + operation, [frozen, settings]), copy(options));
        };
      } else {
        remote[operation] = (...args) => this.#request(root + operation, args);
      }
    }
    return Object.freeze(remote);
  }

  model(name) { return this.collection(name); }
}
