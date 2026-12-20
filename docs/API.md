# Skyreal DB API reference

This reference covers the embedded database, collection methods, and optional HTTP server. Skyreal DB requires Node.js 20 or later.

## Connect a database

Use an application-owned directory on a local filesystem. Open the connection before issuing queries and close it when the application shuts down.

~~~js
import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data" });
await db.connect();

try {
  const users = db.collection("users");
  const user = await users.create({ name: "Ada", active: true });
  console.log(await users.findById(user._id));
} finally {
  await db.disconnect();
}
~~~

- `db.collection(name)` gets a collection with no schema unless a schema is already registered for that name.
- `db.model(name, definition)` registers a schema on the current connection. Register schemas when your application starts.
- `db.listCollections()` lists stored collections. `db.sync()` writes a checkpoint while keeping the database open.

## Schemas and documents

Documents accept finite numbers, strings, booleans, null, arrays, plain objects, and Date values. Skyreal DB generates a UUID for `_id` unless you supply a non-empty string. An existing document's ID is immutable. Unknown schema fields are preserved.

~~~js
import { Mixed, Schema } from "skyreal-db";

const account = new Schema({
  email: { type: String, required: true, minLength: 3 },
  score: { type: Number, min: 0, max: 100, validate: Number.isInteger },
  roles: { type: [String], default: () => ["member"] },
  profile: { country: { type: String, required: true } },
  settings: Mixed
});

const users = db.model("users", account);
~~~

- Supported schema types include String, Number, Boolean, Array, Object, Date, nested Schema, and Mixed. A one-element array descriptor such as `[String]` validates each element.
- Field options include `required`, `default`, `enum`, `min`, `max`, `minLength`, `maxLength`, `match`, and `validate`.
- Defaults are applied on insert. A custom validator is synchronous and must return true to accept a value.

## Read and filter

`find`, `findOne`, and `findById` are awaitable queries. Chain `sort`, `skip`, `limit`, and `select` or pass them as query options. Every execution reads the current state.

~~~js
const activeAdults = await users.find({
  active: true,
  age: { $gte: 18 },
  "profile.country": "TR"
}).sort({ age: -1 }).limit(20).select({ name: 1, age: 1, _id: 0 });
~~~

- Comparison operators are `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, and `$lte`. Range operators compare compatible scalar types or Date values.
- Use `$in`, `$nin`, `$exists`, `$regex`, `$all`, and `$elemMatch` for membership, presence, text, and array conditions. `$regex` uses RE2 syntax with supported flags i, m, s, and u.
- Logical filters include `$or`, `$and`, and `$nor`. Dot paths address nested fields.
- `countDocuments(filter)` returns a count and `exists(filter)` returns a boolean.
- `distinct(field, filter)` returns unique values, including individual entries from array fields.
- `paginate(filter, options)` returns items, page, pageSize, total, and totalPages from one read. Sort with `1` or `-1`. Select fields with `1` and omit fields with `0`.

## Write and aggregate

~~~js
await users.updateOne({ _id: "ada" }, {
  $set: { active: true },
  $inc: { score: 1 },
  $addToSet: { roles: "reader" }
});

const summary = await users.aggregate([
  { $match: { active: true } },
  { $group: { _id: "$profile.country", total: { $sum: 1 } } },
  { $sort: { total: -1 } }
]);
~~~

- `create(document)` and `insertMany(documents)` return the stored documents.
- `updateOne` and `updateMany` return matchedCount and modifiedCount. Operators include `$set`, `$unset`, `$inc`, `$mul`, `$push`, `$pull`, `$addToSet`, `$pop`, `$min`, and `$max`.
- `findOneAndUpdate` returns the updated document by default. Pass `{ returnDocument: "before" }` for the prior version. `deleteOne` and `deleteMany` return deletedCount. `findOneAndDelete` returns the removed document.
- `bulkWrite` applies ordered operations atomically. For example, use `{ updateOne: { filter: { _id: "a" }, update: { $inc: { score: 1 } } } }`. Uniqueness is checked against the final batch state.
- Aggregate stages include `$match`, `$sort`, `$skip`, `$limit`, `$project`, `$group`, and `$count`. Accumulators include `$sum`, `$avg`, `$min`, `$max`, `$first`, `$last`, `$push`, and `$addToSet`.

## Create an index

~~~js
await users.createIndex("email", { unique: true });
const indexes = await users.listIndexes();
const user = await users.findOne({ email: "ada@example.com" });
~~~

A field index accelerates equality lookups. A unique index rejects duplicate indexed values. Documents missing the field are skipped. Every collection has an automatic primary index on `_id`. Use `dropIndex(field)` for other indexes. Index definitions persist and are rebuilt in memory when the database opens.

## Transactions and recovery

~~~js
await db.transaction(async tx => {
  const accounts = tx.collection("accounts");
  const balance = await accounts.updateOne(
    { _id: "ada", credits: { $gte: 1 } },
    { $inc: { credits: -1 } }
  );
  if (balance.matchedCount !== 1) throw new Error("No credits available");

  await tx.collection("usage").create({ account: "ada", credits: 1 });
});
~~~

- Use `tx.collection()` or `tx.model()` inside the callback and await its operations. If the callback throws, none of its changes are committed.
- The process lock allows one active connection per directory. Clients in other processes can connect through the HTTP server. Use a local filesystem.
- Reads use in-memory data. Mutations are serialized and publish a checksummed full-state WAL. Checkpoints and WAL replay support process crash recovery.
- File data is synchronized before publication. On Windows, directory metadata persistence after a power loss depends on the filesystem. Batch related writes to avoid publishing a full WAL for each item.

## Back up and restore

~~~js
await db.backup("./backup.sky");
await db.restore("./backup.sky");
~~~

The backup path must be outside the active data directory, and the parent directory must already exist. An existing destination is preserved. Restore validates the backup and replaces the current collections atomically. Treat both the data directory and backup files as readable application data and protect them with OS-level permissions.

## Use the HTTP API

Bind the server to loopback for local development or provide TLS options for other interfaces. Create a scoped bearer token in the server options and pass it to the client.

~~~js
import { SkyrealClient, SkyrealServer } from "skyreal-db";

const token = process.env.SKYREAL_TOKEN;
const server = new SkyrealServer(db, {
  port: 4000,
  tokens: [{ token, permissions: ["read"], collections: ["users"] }]
});
await server.start();

try {
  const client = new SkyrealClient({ url: "http://127.0.0.1:4000", token });
  console.log(await client.collection("users").find().limit(10));
} finally {
  await server.stop();
}
~~~

- `GET /health` returns 200 for an open database or 503 while it is unavailable.
- `POST /v1/collections/<collection>/<method>` calls a collection method. Send `Authorization: Bearer <token>` and an `application/json` body.
- Put positional method arguments in `args`. Successful responses wrap the result in `data`.
- Token permissions are read, write, or admin. Index management requires admin. The rate limiter uses the connecting IP address.
- The JavaScript client handles Date and RegExp through its versioned wire encoding. Direct JSON callers can send regular expressions as strings with `$regex`.

~~~json
{"args":[{"age":{"$gte":18}},{"limit":10}]}
~~~
