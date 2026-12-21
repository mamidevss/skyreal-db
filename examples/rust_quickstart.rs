use skyreal_db::{Database, Field, FieldType, Result, Schema, json};
use tempfile::tempdir;

fn main() -> Result<()> {
    let directory = tempdir()?;
    let database = Database::open(directory.path())?;
    let users = database.model(
        "users",
        Schema::new([
            ("username", Field::new(FieldType::String).required()),
            (
                "age",
                Field::new(FieldType::Number).default_value(json!(18)),
            ),
        ])?,
    )?;

    users.insert(json!({"username": "Skyreal", "age": 20}))?;
    let result = users.find(json!({"age": {"$gte": 18}}), json!({"sort": {"age": -1}}))?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    database.sync()?;
    Ok(())
}
