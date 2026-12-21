use crate::query::{self, Updates};
use crate::schema::Schema;
use crate::storage::{CollectionState, Index, State, Store};
use crate::value::{Document, Error, Result, array, equal, field, id, invalid, name, object, text};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Clone)]
pub struct Database(Arc<Connection>);

struct Connection {
    store: Mutex<Store>,
    schemas: Mutex<HashMap<String, Schema>>,
}

thread_local! {
    static RUNNING: RefCell<HashSet<usize>> = RefCell::new(HashSet::new());
}

struct ScopedTransaction(usize);
impl Drop for ScopedTransaction {
    fn drop(&mut self) {
        RUNNING.with(|current| current.borrow_mut().remove(&self.0));
    }
}

static EMPTY: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| Value::Object(Document::new()));

impl Database {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let store = Store::open(path.as_ref())?;
        Ok(Self(Arc::new(Connection {
            store: Mutex::new(store),
            schemas: Mutex::new(HashMap::new()),
        })))
    }

    fn key(&self) -> usize {
        Arc::as_ptr(&self.0) as usize
    }

    fn store(&self) -> Result<std::sync::MutexGuard<'_, Store>> {
        if RUNNING.with(|current| current.borrow().contains(&self.key())) {
            return Err(Error::Reentrant);
        }
        let store = self.0.store.lock().map_err(|_| Error::Unavailable)?;
        store.ready()?;
        Ok(store)
    }

    pub fn collection(&self, name: impl Into<String>) -> Result<Collection> {
        let name = name.into();
        crate::value::name(&name)?;
        Ok(Collection {
            database: self.clone(),
            name,
        })
    }

    pub fn model(&self, name: impl Into<String>, schema: Schema) -> Result<Collection> {
        let collection = self.collection(name)?;
        let _guard = self.store()?;
        let mut schemas = self.0.schemas.lock().map_err(|_| Error::Unavailable)?;
        if schemas.contains_key(&collection.name) {
            return Err(invalid("a schema is already registered"));
        }
        schemas.insert(collection.name.clone(), schema);
        Ok(collection)
    }

    pub fn list_collections(&self) -> Result<Vec<String>> {
        Ok(self.store()?.state.collections.keys().cloned().collect())
    }

    pub fn sync(&self) -> Result<()> {
        self.store()?.sync()
    }

    pub fn backup(&self, path: impl AsRef<Path>) -> Result<()> {
        self.store()?.backup(path.as_ref())
    }

    pub fn restore(&self, path: impl AsRef<Path>) -> Result<()> {
        let mut state = Store::read_backup(path.as_ref())?;
        let mut store = self.store()?;
        let schemas = self.0.schemas.lock().map_err(|_| Error::Unavailable)?;
        for (name, collection) in &mut state.collections {
            if let Some(schema) = schemas.get(name) {
                for document in &mut collection.documents {
                    schema.apply(document, false, "")?;
                }
            }
        }
        store.commit(state)
    }

    /// Changes are committed together if the callback returns Ok.
    pub fn transaction<T>(
        &self,
        action: impl FnOnce(&mut Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let mut store = self.store()?;
        let schemas = self
            .0
            .schemas
            .lock()
            .map_err(|_| Error::Unavailable)?
            .clone();
        let mut state = store.state.clone();
        RUNNING.with(|current| current.borrow_mut().insert(self.key()));
        let _active = ScopedTransaction(self.key());
        let mut tx = Transaction {
            state: &mut state,
            schemas: &schemas,
            dirty: false,
        };
        let result = action(&mut tx)?;
        if tx.dirty {
            store.commit(state)?;
        }
        Ok(result)
    }
}

pub struct Transaction<'a> {
    state: &'a mut State,
    schemas: &'a HashMap<String, Schema>,
    dirty: bool,
}

impl Transaction<'_> {
    pub fn call(&mut self, collection: &str, method: &str, args: &[Value]) -> Result<Value> {
        name(collection)?;
        let op = Operation::parse(method, args)?;
        if !op.writes() {
            return read(self.state.collections.get(collection), op, args);
        }
        let mut next = self
            .state
            .collections
            .get(collection)
            .cloned()
            .unwrap_or_default();
        let result = write(&mut next, self.schemas.get(collection), op, args)?;
        next.rebuild()?;
        self.state.collections.insert(collection.to_owned(), next);
        self.dirty = true;
        Ok(result)
    }
}

#[derive(Clone)]
pub struct Collection {
    database: Database,
    name: String,
}

impl Collection {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn find(&self, filter: Value, options: Value) -> Result<Vec<Document>> {
        Ok(serde_json::from_value(
            self.call("find", &[filter, options])?,
        )?)
    }

    pub fn insert(&self, document: Value) -> Result<Document> {
        Ok(serde_json::from_value(self.call("create", &[document])?)?)
    }

    /// Calls a collection method with the same positional arguments used by the HTTP API.
    pub fn call(&self, method: &str, args: &[Value]) -> Result<Value> {
        let op = Operation::parse(method, args)?;
        if op.writes() {
            self.database
                .transaction(|tx| tx.call(&self.name, method, args))
        } else {
            let store = self.database.store()?;
            read(store.state.collections.get(&self.name), op, args)
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Find,
    FindOne,
    FindById,
    Count,
    Exists,
    Distinct,
    Paginate,
    Aggregate,
    ListIndexes,
    Insert,
    InsertMany,
    UpdateOne,
    UpdateMany,
    FindAndUpdate,
    DeleteOne,
    DeleteMany,
    FindAndDelete,
    Bulk,
    CreateIndex,
    DropIndex,
}

#[derive(PartialEq, Eq, Clone, Copy)]
pub(crate) enum Access {
    Read,
    Write,
    Admin,
}

impl Operation {
    fn parse(method: &str, args: &[Value]) -> Result<Self> {
        let (op, min, max) = match method {
            "find" => (Self::Find, 0, 2),
            "findOne" => (Self::FindOne, 0, 2),
            "findById" => (Self::FindById, 1, 2),
            "countDocuments" => (Self::Count, 0, 1),
            "exists" => (Self::Exists, 0, 1),
            "distinct" => (Self::Distinct, 1, 2),
            "paginate" => (Self::Paginate, 0, 2),
            "aggregate" => (Self::Aggregate, 1, 1),
            "listIndexes" => (Self::ListIndexes, 0, 0),
            "create" | "insertOne" => (Self::Insert, 1, 1),
            "insertMany" => (Self::InsertMany, 1, 1),
            "updateOne" => (Self::UpdateOne, 2, 2),
            "updateMany" => (Self::UpdateMany, 2, 2),
            "findOneAndUpdate" => (Self::FindAndUpdate, 2, 3),
            "deleteOne" => (Self::DeleteOne, 1, 1),
            "deleteMany" => (Self::DeleteMany, 1, 1),
            "findOneAndDelete" => (Self::FindAndDelete, 1, 1),
            "bulkWrite" => (Self::Bulk, 1, 1),
            "createIndex" => (Self::CreateIndex, 1, 2),
            "dropIndex" => (Self::DropIndex, 1, 1),
            _ => return Err(invalid(format!("unknown collection method: {method}"))),
        };
        if !(min..=max).contains(&args.len()) {
            return Err(invalid("incorrect argument count"));
        }
        Ok(op)
    }

    fn access(self) -> Access {
        match self {
            Self::CreateIndex | Self::DropIndex => Access::Admin,
            Self::Insert
            | Self::InsertMany
            | Self::UpdateOne
            | Self::UpdateMany
            | Self::FindAndUpdate
            | Self::DeleteOne
            | Self::DeleteMany
            | Self::FindAndDelete
            | Self::Bulk => Access::Write,
            _ => Access::Read,
        }
    }

    fn writes(self) -> bool {
        self.access() != Access::Read
    }
}

#[cfg(feature = "server")]
pub(crate) fn access(method: &str, args: &[Value]) -> Result<Access> {
    Ok(Operation::parse(method, args)?.access())
}

fn find_rows(collection: &CollectionState, filter: &Value) -> Result<Vec<Document>> {
    Ok(query::matches(collection, filter)?
        .into_iter()
        .map(|index| collection.documents[index].clone())
        .collect())
}

fn read(collection: Option<&CollectionState>, op: Operation, args: &[Value]) -> Result<Value> {
    use Operation::*;
    let empty = CollectionState::default();
    let collection = collection.unwrap_or(&empty);
    let filter = args.first().unwrap_or(&EMPTY);
    let options = args.get(1).unwrap_or(&EMPTY);
    Ok(match op {
        Find => json!(query::select(find_rows(collection, filter)?, options)?),
        FindOne | FindById => {
            let filter = if op == FindById {
                json!({ "_id": id(filter)? })
            } else {
                filter.clone()
            };
            query::select(find_rows(collection, &filter)?, options)?
                .into_iter()
                .next()
                .map_or(Value::Null, Value::Object)
        }
        Count => json!(query::matches(collection, filter)?.len()),
        Exists => json!(!query::matches(collection, filter)?.is_empty()),
        Distinct => query::distinct(find_rows(collection, options)?, text(filter)?)?,
        Paginate => query::paginate(find_rows(collection, filter)?, options)?,
        Aggregate => json!(query::aggregate(collection.documents.clone(), filter)?),
        ListIndexes => {
            let mut indexes = vec![Index {
                field: "_id".into(),
                unique: true,
            }];
            indexes.extend(collection.indexes.iter().cloned());
            json!(indexes)
        }
        _ => unreachable!("write operation in read dispatcher"),
    })
}

fn insert(
    collection: &mut CollectionState,
    schema: Option<&Schema>,
    values: &[Value],
) -> Result<Vec<Document>> {
    let mut ids: HashSet<String> = collection
        .documents
        .iter()
        .map(|doc| doc["_id"].as_str().unwrap().to_owned())
        .collect();
    let mut added = Vec::with_capacity(values.len());
    for value in values {
        let mut doc = object(value)?.clone();
        doc.entry("_id")
            .or_insert_with(|| json!(Uuid::new_v4().to_string()));
        let id = id(&doc["_id"])?;
        if !ids.insert(id.to_owned()) {
            return Err(Error::Duplicate("_id".into()));
        }
        if let Some(schema) = schema {
            schema.apply(&mut doc, true, "")?;
        }
        collection.documents.push(doc.clone());
        added.push(doc);
    }
    Ok(added)
}

fn write(
    collection: &mut CollectionState,
    schema: Option<&Schema>,
    op: Operation,
    args: &[Value],
) -> Result<Value> {
    use Operation::*;
    Ok(match op {
        Insert => Value::Object(insert(collection, schema, args)?.pop().unwrap()),
        InsertMany => json!(insert(collection, schema, array(&args[0])?)?),
        UpdateOne | UpdateMany | FindAndUpdate => {
            let updater = Updates::new(&args[1])?;
            let mut positions = query::matches(collection, &args[0])?;
            if op != UpdateMany {
                positions.truncate(1);
            }
            let before = match args.get(2) {
                Some(options) => match object(options)?
                    .get("returnDocument")
                    .map(text)
                    .transpose()?
                    .unwrap_or("after")
                {
                    "before" => true,
                    "after" => false,
                    _ => return Err(invalid("invalid returnDocument")),
                },
                None => false,
            };
            let mut modified = 0;
            let mut result = Value::Null;
            for position in &positions {
                let row = &mut collection.documents[*position];
                let previous = row.clone();
                updater.apply(row)?;
                if let Some(schema) = schema {
                    schema.apply(row, false, "")?;
                }
                if !equal(
                    &Value::Object(previous.clone()),
                    &Value::Object(row.clone()),
                ) {
                    modified += 1;
                }
                if op == FindAndUpdate {
                    result = Value::Object(if before { previous } else { row.clone() });
                }
            }
            if op == FindAndUpdate {
                result
            } else {
                json!({ "matchedCount": positions.len(), "modifiedCount": modified })
            }
        }
        DeleteOne | DeleteMany | FindAndDelete => {
            let mut positions = query::matches(collection, &args[0])?;
            if op != DeleteMany {
                positions.truncate(1);
            }
            if op == FindAndDelete {
                positions.first().map_or(Value::Null, |&pos| {
                    Value::Object(collection.documents.remove(pos))
                })
            } else {
                let total = positions.len();
                for position in positions.into_iter().rev() {
                    collection.documents.remove(position);
                }
                json!({ "deletedCount": total })
            }
        }
        CreateIndex => {
            let path = text(&args[0])?;
            field(path)?;
            if path == "_id" {
                return Err(invalid("primary index already exists"));
            }
            let options = object(args.get(1).unwrap_or(&EMPTY))?;
            let unique = options
                .get("unique")
                .map(|value| {
                    value
                        .as_bool()
                        .ok_or_else(|| invalid("unique must be boolean"))
                })
                .transpose()?
                .unwrap_or(false);
            let index = Index {
                field: path.into(),
                unique,
            };
            match collection
                .indexes
                .iter()
                .find(|existing| existing.field == path)
            {
                Some(existing) if existing != &index => {
                    return Err(invalid("index already exists with different options"));
                }
                None => collection.indexes.push(index.clone()),
                _ => {}
            }
            json!(index)
        }
        DropIndex => {
            let path = text(&args[0])?;
            field(path)?;
            if path == "_id" {
                return Err(invalid("cannot drop the primary index"));
            }
            let length = collection.indexes.len();
            collection.indexes.retain(|index| index.field != path);
            json!(length != collection.indexes.len())
        }
        Bulk => bulk(collection, schema, array(&args[0])?)?,
        _ => unreachable!("read operation in write dispatcher"),
    })
}

fn bulk(
    collection: &mut CollectionState,
    schema: Option<&Schema>,
    operations: &[Value],
) -> Result<Value> {
    let mut results = Vec::new();
    let (mut inserted, mut matched, mut modified, mut deleted) = (0, 0, 0, 0);
    collection.invalidate_indexes();
    for operation in operations {
        let spec = object(operation)?;
        if spec.len() != 1 {
            return Err(invalid("one method is required per bulk operation"));
        }
        let (method, options) = spec.iter().next().unwrap();
        let options = object(options)?;
        let get = |key: &str| {
            options
                .get(key)
                .cloned()
                .ok_or_else(|| invalid(format!("bulk operation requires {key}")))
        };
        let (op, args) = match method.as_str() {
            "insertOne" | "create" => (Operation::Insert, vec![get("document")?]),
            "insertMany" => (Operation::InsertMany, vec![get("documents")?]),
            "updateOne" => (Operation::UpdateOne, vec![get("filter")?, get("update")?]),
            "updateMany" => (Operation::UpdateMany, vec![get("filter")?, get("update")?]),
            "deleteOne" => (Operation::DeleteOne, vec![get("filter")?]),
            "deleteMany" => (Operation::DeleteMany, vec![get("filter")?]),
            _ => return Err(invalid("unknown bulk operation")),
        };
        let result = write(collection, schema, op, &args)?;
        match op {
            Operation::Insert => {
                inserted += 1;
                results.push(json!([result]));
            }
            Operation::InsertMany => {
                inserted += result.as_array().unwrap().len();
                results.push(result);
            }
            _ => {
                matched += result["matchedCount"].as_u64().unwrap_or(0);
                modified += result["modifiedCount"].as_u64().unwrap_or(0);
                deleted += result["deletedCount"].as_u64().unwrap_or(0);
                results.push(result);
            }
        }
    }
    Ok(
        json!({ "insertedCount": inserted, "matchedCount": matched, "modifiedCount": modified, "deletedCount": deleted, "results": results }),
    )
}
