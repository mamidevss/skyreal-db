# Skyreal DB

Skyreal DB is an embedded document database written in Rust. It provides a Rust library, a command-line interface, and an optional HTTP server. Applications can store structured data on a local filesystem using nested JSON documents, MongoDB-inspired queries, indexes, and transactions.

## Why Skyreal DB exists

Applications such as bots, background jobs, developer tools, and small services often need to keep structured data across restarts. Skyreal DB lets the application open a local directory and query its own data. A collection can start with arbitrary JSON documents and adopt a schema when the application needs validation and defaults.

Use the embedded library when a single process owns the data. Run the HTTP service when several clients need to share that process. The database keeps the active dataset and indexes in memory, so plan for a dataset that fits comfortably in RAM. Batch related writes to reduce full-state WAL rewrites.

## Get started

The Rust edition requires Rust 1.89 or newer. From this repository:

~~~sh
cargo build --locked
cargo test --locked
cargo run --locked --example rust_quickstart
~~~

For a Rust application next to this checkout, add a local dependency:

~~~toml
[dependencies]
skyreal-db = { path = "../skyreal-db", default-features = false }
~~~

~~~rust
use skyreal_db::{Database, Field, FieldType, Result, Schema, json};

fn main() -> Result<()> {
    let db = Database::open("./data-rust")?;
    let users = db.model("users", Schema::new([
        ("username", Field::new(FieldType::String).required()),
        ("age", Field::new(FieldType::Number).default_value(json!(18))),
    ])?)?;

    users.insert(json!({"username": "Skyreal", "age": 20}))?;

    let adults = users.find(
        json!({"age": {"$gte": 18}}),
        json!({"sort": {"age": -1}, "limit": 10}),
    )?;
    println!("{adults:#?}");
    db.sync()?;
    Ok(())
}
~~~

Dates are represented as JSON objects containing an RFC 3339 timestamp in the **$date** field. For example, **{"$date":"2026-01-01T00:00:00Z"}** can be validated as **FieldType::Date**.

## CLI

~~~sh
cargo run --locked -- --help
cargo run --locked -- --path ./data-rust call users listIndexes
cargo run --locked -- --path ./data-rust collections
~~~

The **call** subcommand takes the collection name, method name, and a JSON array of positional arguments. The array can be omitted for methods such as **find**, **countDocuments**, and **listIndexes**. Use the local shell's quoting rules when passing JSON, or send JSON through HTTP from a client library.

Other subcommands include **backup**, **restore**, **sync**, and **serve**.

## Queries and transactions

| Operation | Available methods |
| --- | --- |
| Read | **find**, **findOne**, **findById**, **countDocuments**, **exists**, **distinct**, **paginate** |
| Writes | **create**, **insertMany**, **updateOne**, **updateMany**, **findOneAndUpdate**, **deleteOne**, **deleteMany**, **findOneAndDelete**, **bulkWrite** |
| Indexes | **createIndex**, **listIndexes**, **dropIndex** |
| Aggregation | **aggregate** with **$match**, **$sort**, **$skip**, **$limit**, **$project**, **$group**, and **$count** |

Queries support equality, range filters, dot paths, array matching, logical operators, and regular expressions. Indexes accelerate equality lookups and can enforce uniqueness. Index entries are rebuilt after loading a checkpoint. Every collection has an automatic primary index on **_id**.

~~~rust
use skyreal_db::{Error, json};

db.transaction(|tx| {
    let updated = tx.call("accounts", "updateOne", &[
        json!({"_id": "ada", "credits": {"$gte": 1}}),
        json!({"$inc": {"credits": -1}}),
    ])?;
    if updated["matchedCount"] != 1 {
        return Err(Error::Invalid("No credits available".into()));
    }

    tx.call("usage", "create", &[json!({"account": "ada", "credits": 1})])?;
    Ok(())
})?;
~~~

Use the transaction handle throughout the callback. Returning an error discards the draft state for every affected collection.

## HTTP API

To run a development server on loopback:

~~~sh
cargo run --locked -- serve --allow-anonymous
~~~

Send a request with a JSON client. For example, save this in **request.json**:

~~~json
{"args":[{"username":"Skyreal","age":20}]}
~~~

~~~sh
curl -H "Content-Type: application/json" --data-binary @request.json http://127.0.0.1:4000/v1/collections/users/create
~~~

Use **GET /health** for the service status and **POST /v1/collections/{collection}/{method}** for collection operations. The request contains an **args** array and the response contains **data**. By default, set **SKYREAL_TOKEN** and send it as **Authorization: Bearer <token>**. The library server configuration supports read, write, or admin tokens scoped to specific collections. Terminate TLS in a reverse proxy for remote access and keep the Rust listener on loopback.

## Durability and migration

The engine acquires an operating-system file lock per data directory. Successful writes synchronize a checksummed, full-state WAL before publishing the new in-memory state. Startup verifies and replays the WAL. The **sync** command or **Database::sync()** writes a checkpoint. Use a local filesystem. On Windows, persistence of directory metadata after a power loss depends on the filesystem.

The Rust engine uses separate files and expects a new directory. To migrate, create a backup using the JavaScript edition and restore that backup into the new Rust directory:

~~~sh
cargo run --locked -- --path ./data-rust restore ./legacy-backup.sky
~~~

Restore verifies the backup, converts legacy dates and index definitions, and atomically replaces the destination collections. Keep the original backup and review the restored data before switching clients. Runtime schema definitions must be registered in the Rust application.

The previous Node.js implementation and [its API reference](docs/API.md) are available for migration and for the existing Vercel demo. The Rust engine, CLI, and HTTP server run without Node.js.

[MIT License](LICENSE)
