# Skyreal DB

Skyreal DB is an open-source embedded document database for Node.js. It stores JSON-like documents on the local filesystem and offers collections, schemas, MongoDB-inspired queries, indexes, transactions, and an optional HTTP API.

## Why Skyreal DB exists

Small Node.js applications often need to keep structured data across restarts. A Discord bot needs member settings and counters. A background service needs to track jobs. An internal tool needs to store records and filter them by status or date. In each case, the application can use Skyreal DB as a library and open a directory for its data.

Skyreal DB provides a document model for data that naturally fits nested objects and arrays. Applications can start with a schemaless collection, then add validation when the shape of their records becomes important. Queries use a familiar object syntax and support dot paths, projection, sorting, pagination, and aggregation.

The storage design has a specific trade-off. The active dataset and indexes live in memory, and each committed write publishes a full-state write-ahead log record. Batch related writes with transactions or `bulkWrite` and size the dataset so it fits comfortably in memory. A data directory is owned by one connection at a time. Multiple processes can access it through one Skyreal DB server.

## Features

- Persistent collections with generated UUIDs and support for nested documents, arrays, and Date values.
- Optional schemas with required fields, defaults, range and length rules, enums, nested schemas, and custom validation.
- Equality and range filters, logical operators, regular expressions, sorting, projections, pagination, and aggregation.
- Single-field equality indexes, optional uniqueness, and an automatic primary index on `_id`.
- Atomic writes and multi-collection transactions, write-ahead logging, checkpointing, and process crash recovery.
- Consistent backups, atomic restore, and a process lock for each data directory.
- Optional HTTP server and client with bearer tokens, collection-scoped permissions, rate limiting, and TLS configuration.
- ESM and CommonJS exports with TypeScript declarations. Requires Node.js 20 or later.

## Installation

From a clone of this repository:

~~~sh
npm ci
npm run build
npm run example
~~~

To install the built package into another application, run this from that application's directory:

~~~sh
npm install ../skyreal-db
~~~

Use the appropriate path if the clone is elsewhere. To create an npm-compatible package archive from the repository, run `npm pack`.

## Quick start

Save this as `app.mjs` in an application that has installed the package:

~~~js
import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data" });
await db.connect();

try {
  const users = db.model("users", {
    username: { type: String, required: true },
    age: { type: Number, min: 0, default: 18 },
    premium: { type: Boolean, default: false },
    createdAt: { type: Date, default: () => new Date() }
  });

  const user = await users.create({ username: "Skyreal", age: 20 });
  await users.updateOne({ _id: user._id }, { $set: { premium: true } });

  const adults = await users.find({ age: { $gte: 18 } })
    .sort({ age: -1 })
    .limit(10)
    .select({ username: 1, premium: 1, _id: 0 });

  console.log(adults);
} finally {
  await db.disconnect();
}
~~~

CommonJS applications can use `require("skyreal-db")`. In TypeScript, you can pass a document type to `db.model<User>()`. The TypeScript type describes the API at compile time, while the schema enforces the rules when the database writes a document.

## Queries and indexes

~~~js
const products = db.collection("products");

await products.createIndex("sku", { unique: true });
await products.insertMany([
  { sku: "A1", category: "books", price: 15 },
  { sku: "B1", category: "books", price: 22 }
]);

const product = await products.findOne({ sku: "A1" });
const page = await products.paginate(
  { category: "books" },
  { page: 1, pageSize: 10, sort: { price: 1 } }
);
~~~

Indexes support field equality lookups. Definitions persist on disk and their in-memory data structures are rebuilt when the database opens. A unique index rejects duplicate indexed values. Documents that omit the indexed field do not get an index entry.

## Transactions and backups

Use the transaction handle for every database operation within the callback. If the callback throws, the whole transaction rolls back.

~~~js
await db.transaction(async tx => {
  const accounts = tx.collection("accounts");
  const updated = await accounts.updateOne(
    { _id: "alice", balance: { $gte: 30 } },
    { $inc: { balance: -30 } }
  );
  if (updated.matchedCount !== 1) throw new Error("Insufficient balance");

  const credited = await accounts.updateOne(
    { _id: "bob" },
    { $inc: { balance: 30 } }
  );
  if (credited.matchedCount !== 1) throw new Error("Recipient not found");

  await tx.collection("transfers").create({ from: "alice", to: "bob", amount: 30 });
});

await db.backup("./backup.sky");
~~~

The backup destination must be outside the database directory, and its parent directory must already exist. The engine refuses to overwrite an existing backup. `db.restore(file)` verifies the backup and atomically replaces the current collections. `db.sync()` writes a checkpoint without closing the connection.

On startup, the engine verifies its stored checksums and can replay the WAL after a process crash. On Windows, persistence of directory metadata after a sudden power loss depends on the filesystem. Use a local filesystem and restrict access to data directories and backups through OS permissions.

## Remote access

For applications that need to share one database across multiple processes, run a server that owns the database directory. The bundled example listens on `127.0.0.1:4000`.

Generate a token:

~~~sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
~~~

Set `SKYREAL_TOKEN` to the same value in each terminal. In the first, run `node examples/server.js`. In the second, run `node examples/client.js`.

~~~js
import { SkyrealClient } from "skyreal-db";

const client = new SkyrealClient({
  url: "http://127.0.0.1:4000",
  token: process.env.SKYREAL_TOKEN
});

const users = await client.collection("users").find().limit(10);
console.log(users);
~~~

Tokens can grant `read`, `write`, or `admin` access and be scoped to specific collections. The server requires TLS when it binds beyond loopback. The bundled example accepts `SKYREAL_TLS_KEY` and `SKYREAL_TLS_CERT` for the key and certificate paths.

## Development

| Command | What it does |
| --- | --- |
| `npm run build` | Builds ESM and CommonJS bundles. |
| `npm test` | Runs CRUD, index, transaction, recovery, and HTTP tests. |
| `npm run typecheck` | Checks TypeScript usage through both package entry points. |
| `npm run benchmark -- 10000` | Measures batch writes and indexed versus scanned reads. |

See the [English API reference](docs/API.md), the [Turkish API reference](docs/API.tr.md), and the [runnable examples](examples/).

Released under the [MIT License](LICENSE).
