use sha2::{Digest, Sha256};
use skyreal_db::{Database, Error, Field, FieldType, Result, Schema, Value, json};
use std::fs;
use tempfile::tempdir;

#[test]
fn query_update_aggregate_and_indexes() -> Result<()> {
    let dir = tempdir()?;
    let db = Database::open(dir.path())?;
    let users = db.model(
        "users",
        Schema::new([
            (
                "email",
                Field::new(FieldType::String)
                    .required()
                    .matching(r"^[^@]+@[^@]+$")?,
            ),
            (
                "age",
                Field::new(FieldType::Number).default_value(json!(18)),
            ),
        ])?,
    )?;
    users.call("createIndex", &[json!("email"), json!({"unique": true})])?;
    users.call(
        "insertMany",
        &[json!([
            {"_id": "a", "email": "a@example.org", "tags": ["new", "paid"]},
            {"_id": "b", "email": "b@example.org", "age": 27, "tags": ["paid"]},
            {"_id": "c", "email": "c@example.org", "age": 12, "tags": ["new"]}
        ])],
    )?;
    assert!(matches!(
        users.insert(json!({"email": "a@example.org"})),
        Err(Error::Duplicate(_))
    ));
    assert!(matches!(
        users.insert(json!({"email": "bad"})),
        Err(Error::Validation(_))
    ));
    let updated = users.call(
        "findOneAndUpdate",
        &[
            json!({"_id": "a"}),
            json!({"$inc": {"age": 2}, "$addToSet": {"tags": "active"}}),
        ],
    )?;
    assert_eq!(updated["age"].as_f64(), Some(20.0));
    let filtered = users.find(
        json!({"age": {"$gte": 18}, "tags": {"$in": ["paid"]}}),
        json!({"sort": {"age": -1}, "select": {"email": 1, "_id": 0}}),
    )?;
    assert_eq!(filtered[0]["email"], "b@example.org");
    assert_eq!(filtered.len(), 2);
    assert_eq!(
        users.call("findOne", &[json!({"email": "a@example.org"})])?["_id"],
        "a"
    );
    let page = users.call("paginate", &[json!({}), json!({"page": 2, "pageSize": 2})])?;
    assert_eq!(page["total"], 3);
    assert_eq!(page["items"][0]["_id"], "c");
    let result = users.call(
        "aggregate",
        &[json!([
            {"$match": {"age": {"$gte": 18}}},
            {"$group": {"_id": null, "average": {"$avg": "$age"}, "count": {"$sum": 1}}}
        ])],
    )?;
    assert_eq!(result[0]["count"].as_f64(), Some(2.0));
    assert_eq!(result[0]["average"].as_f64(), Some(23.5));
    let bulk = users.call("bulkWrite", &[json!([
        {"updateOne": {"filter": {"email": "a@example.org"}, "update": {"$set": {"email": "b@example.org"}}}},
        {"updateOne": {"filter": {"_id": "b"}, "update": {"$set": {"email": "new@example.org"}}}},
        {"deleteOne": {"filter": {"_id": "c"}}}
    ])])?;
    assert_eq!(bulk["modifiedCount"], 2);
    assert_eq!(bulk["deletedCount"], 1);
    assert_eq!(
        users.call("findOne", &[json!({"email": "b@example.org"})])?["_id"],
        "a"
    );
    Ok(())
}

#[test]
fn process_lock_recovery_rollback_and_restore() -> Result<()> {
    let parent = tempdir()?;
    let dir = parent.path().join("data");
    let backup = parent.path().join("backup.sky");
    let db = Database::open(&dir)?;
    assert!(matches!(Database::open(&dir), Err(Error::Locked)));
    let transaction: Result<()> = db.transaction(|tx| {
        tx.call("users", "create", &[json!({"_id": "roll-back"})])?;
        assert!(matches!(db.list_collections(), Err(Error::Reentrant)));
        Err(Error::Invalid("rollback".into()))
    });
    assert!(transaction.is_err());
    assert!(db.list_collections()?.is_empty());
    db.transaction(|tx| {
        tx.call("users", "create", &[json!({"_id": "kept"})])?;
        tx.call("audit", "create", &[json!({"_id": "log"})])?;
        Ok(())
    })?;
    db.backup(&backup)?;
    assert!(db.backup(&backup).is_err());
    drop(db);
    assert!(dir.join("wal.rust.sky").is_file());
    let db = Database::open(&dir)?;
    assert!(!dir.join("wal.rust.sky").exists());
    assert_eq!(
        db.collection("users")?.call("findById", &[json!("kept")])?["_id"],
        "kept"
    );
    assert_eq!(db.collection("audit")?.call("countDocuments", &[])?, 1);
    db.collection("users")?.call("deleteMany", &[json!({})])?;
    db.restore(&backup)?;
    assert_eq!(db.collection("users")?.call("countDocuments", &[])?, 1);
    db.sync()?;
    drop(db);
    fs::write(dir.join("state.rust.sky"), "corrupt")?;
    assert!(matches!(Database::open(&dir), Err(Error::Corrupt(_))));
    Ok(())
}

#[test]
fn imports_legacy_backup_without_touching_legacy_directory() -> Result<()> {
    let parent = tempdir()?;
    let legacy = parent.path().join("js");
    fs::create_dir(&legacy)?;
    let legacy_file = legacy.join("state.sky");
    let payload = json!([
        "c374210c-7f7a-4fd9-997e-3ecf48a75454", 3,
        [["users", [["name", {"unique":true}]], [
            ["object", [["_id", "old"], ["name", "Ada"], ["date", ["date", "2026-01-01T00:00:00.000Z"]]]]
        ]]]
    ]).to_string();
    let checksum = format!("{:x}", Sha256::digest(payload.as_bytes()));
    let original =
        json!({"format":"skyreal-db/1", "checksum":checksum, "payload":payload}).to_string();
    fs::write(&legacy_file, &original)?;
    assert!(matches!(Database::open(&legacy), Err(Error::Invalid(_))));
    let db = Database::open(parent.path().join("rust"))?;
    db.restore(&legacy_file)?;
    let result = db.collection("users")?.call("findById", &[json!("old")])?;
    assert_eq!(result["date"]["$date"], "2026-01-01T00:00:00.000Z");
    assert_eq!(fs::read_to_string(&legacy_file)?, original);
    assert!(matches!(
        db.collection("users")?.insert(json!({"name": "Ada"})),
        Err(Error::Duplicate(_))
    ));
    assert_eq!(
        db.collection("users")?
            .call("findOne", &[json!({"_id": "missing"})])?,
        Value::Null
    );
    Ok(())
}

#[cfg(feature = "cli")]
#[test]
fn abrupt_process_exit_leaves_atomic_wal() -> std::result::Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpStream;
    use std::process::{Command, Stdio};

    let dir = tempdir()?;
    let mut server = Command::new(env!("CARGO_BIN_EXE_skyreal-db"))
        .arg("--path")
        .arg(dir.path())
        .args(["serve", "--bind", "127.0.0.1:0", "--allow-anonymous"])
        .stderr(Stdio::piped())
        .spawn()?;
    let mut banner = String::new();
    let mut stderr = BufReader::new(server.stderr.take().unwrap());
    let results = (|| -> std::result::Result<(), Box<dyn std::error::Error>> {
        stderr.read_line(&mut banner)?;
        let address = banner
            .trim()
            .strip_prefix("Skyreal DB listening on http://")
            .ok_or(banner.clone())?;
        let mut socket = TcpStream::connect(address)?;
        socket.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
        let body = r#"{"args":[{"_id":"after-kill","ok":true}]}"#;
        write!(
            socket,
            "POST /v1/collections/users/create HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        )?;
        let mut response = String::new();
        socket.read_to_string(&mut response)?;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(matches!(Database::open(dir.path()), Err(Error::Locked)));
        Ok(())
    })();
    let _ = server.kill();
    server.wait()?;
    results?;
    let db = Database::open(dir.path())?;
    assert_eq!(
        db.collection("users")?
            .call("findById", &[json!("after-kill")])?["ok"],
        true
    );
    Ok(())
}
