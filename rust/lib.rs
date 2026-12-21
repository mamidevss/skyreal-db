//! Embedded JSON document database for Rust.

mod db;
mod query;
mod schema;
mod storage;
mod value;

#[cfg(feature = "server")]
pub mod http;

pub use db::{Collection, Database, Transaction};
pub use schema::{Field, FieldType, Schema};
pub use serde_json::{Value, json};
pub use value::{Document, Error, Result};
