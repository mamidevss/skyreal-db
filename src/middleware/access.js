import { createHash, timingSafeEqual } from "node:crypto";
import { check, integer, list, object } from "../utils/value.js";
import { collectionName } from "../storage/frame.js";

const digest = token => createHash("sha256").update(token).digest();
const tokenPattern = /^[A-Za-z0-9._~+\/=-]{32,256}$/;
const permissionModes = new Set(["read", "write", "admin"]);

export function authorization(tokens) {
  const known = new Set();
  const credentials = list(tokens).map(entry => {
    object(entry);
    const { token, permissions, collections = ["*"] } = entry;
    check(typeof token === "string" && tokenPattern.test(token) && !known.has(token), "Invalid or duplicate API token");
    known.add(token);
    const allowed = list(permissions);
    check(allowed.length > 0 && allowed.every(mode => permissionModes.has(mode)), "Invalid token permissions");
    const scope = new Set(list(collections).map(name => name === "*" ? "*" : collectionName(name)));
    return { hash: digest(token), permissions: new Set(allowed), scope };
  });
  return (header, mode, name) => {
    const match = typeof header === "string" && /^Bearer (.+)$/i.exec(header);
    if (!match || !tokenPattern.test(match[1])) return 401;
    const hash = digest(match[1]);
    let credential;
    for (const entry of credentials) if (timingSafeEqual(hash, entry.hash)) credential = entry;
    if (!credential) return 401;
    if ((!credential.scope.has("*") && !credential.scope.has(name)) ||
      (!credential.permissions.has("admin") && !credential.permissions.has(mode))) return 403;
    return 200;
  };
}

export function rateLimiter({ windowMs = 60000, max = 120, peers = 4096 } = {}) {
  integer(windowMs, 100, 3600000);
  integer(max, 1);
  integer(peers, 1, 100000);
  const clients = new Map();
  return address => {
    const now = performance.now();
    let client = clients.get(address);
    if (!client || now >= client.until) {
      if (!client && clients.size >= peers) {
        for (const [key, value] of clients) if (now >= value.until) clients.delete(key);
        if (clients.size >= peers) return Math.ceil(windowMs / 1000);
      }
      client = { count: 0, until: now + windowMs };
      clients.set(address, client);
    }
    client.count++;
    return client.count <= max ? 0 : Math.max(1, Math.ceil((client.until - now) / 1000));
  };
}
