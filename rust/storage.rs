use crate::value::{
    Document, Error, Result, field, get, id, invalid, name, sort_key, validate_value,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;
use uuid::Uuid;

const FORMAT: &str = "skyreal-db/rust-1";
const LEGACY: &str = "skyreal-db/1";

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct CollectionState {
    pub documents: Vec<Document>,
    pub indexes: Vec<Index>,
    #[serde(skip)]
    buckets: HashMap<String, HashMap<String, Vec<usize>>>,
    #[serde(skip)]
    primary: Option<HashMap<String, usize>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Index {
    pub field: String,
    #[serde(default)]
    pub unique: bool,
}

impl CollectionState {
    pub fn rebuild(&mut self) -> Result<()> {
        let mut ids = HashMap::new();
        self.buckets.clear();
        for index in &self.indexes {
            field(&index.field)?;
            if index.field == "_id"
                || self
                    .buckets
                    .insert(index.field.clone(), HashMap::new())
                    .is_some()
            {
                return Err(invalid("invalid or duplicate index definition"));
            }
        }
        for (position, doc) in self.documents.iter().enumerate() {
            validate_value(&Value::Object(doc.clone()), 0)?;
            let identifier = id(doc
                .get("_id")
                .ok_or_else(|| invalid("missing document ID"))?)?;
            if ids.insert(identifier.to_owned(), position).is_some() {
                return Err(Error::Duplicate("_id".into()));
            }
            for index in &self.indexes {
                if let Some(value) = get(doc, &index.field) {
                    let positions = self
                        .buckets
                        .get_mut(&index.field)
                        .unwrap()
                        .entry(sort_key(value))
                        .or_default();
                    if index.unique && !positions.is_empty() {
                        return Err(Error::Duplicate(index.field.clone()));
                    }
                    positions.push(position);
                }
            }
        }
        self.primary = Some(ids);
        Ok(())
    }

    pub fn invalidate_indexes(&mut self) {
        self.buckets.clear();
        self.primary = None;
    }

    pub fn lookup(&self, field: &str, value: &Value) -> Option<&[usize]> {
        if field == "_id" {
            return self.primary.as_ref().map(|index| {
                value
                    .as_str()
                    .and_then(|id| index.get(id))
                    .map_or(&[] as &[usize], std::slice::from_ref)
            });
        }
        self.buckets.get(field).map(|keys| {
            keys.get(&sort_key(value))
                .map_or(&[] as &[usize], Vec::as_slice)
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct State {
    pub id: Uuid,
    pub revision: u64,
    pub collections: std::collections::BTreeMap<String, CollectionState>,
}

impl State {
    fn new() -> Self {
        Self {
            id: Uuid::new_v4(),
            revision: 0,
            collections: Default::default(),
        }
    }

    fn rebuild(&mut self) -> Result<()> {
        for (key, collection) in &mut self.collections {
            name(key)?;
            collection.rebuild()?;
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Frame {
    format: String,
    checksum: String,
    payload: String,
}

fn checksum(payload: &str) -> String {
    format!("{:x}", Sha256::digest(payload.as_bytes()))
}

fn encode(state: &State) -> Result<Vec<u8>> {
    let payload = serde_json::to_string(state)?;
    Ok(serde_json::to_vec(&Frame {
        format: FORMAT.into(),
        checksum: checksum(&payload),
        payload,
    })?)
}

fn decode(bytes: &[u8], allow_legacy: bool) -> Result<State> {
    let read = || -> Result<State> {
        let frame: Frame = serde_json::from_slice(bytes)?;
        if checksum(&frame.payload) != frame.checksum {
            return Err(invalid("checksum mismatch"));
        }
        let mut state = match frame.format.as_str() {
            FORMAT => serde_json::from_str(&frame.payload)?,
            LEGACY if allow_legacy => import_legacy(&frame.payload)?,
            _ => return Err(invalid("unknown database format")),
        };
        state.rebuild()?;
        Ok(state)
    };
    read().map_err(|error| Error::Corrupt(error.to_string()))
}

fn import_legacy(payload: &str) -> Result<State> {
    type LegacyIndex = (String, LegacyIndexOptions);
    type Legacy = (Uuid, u64, Vec<(String, Vec<LegacyIndex>, Vec<Value>)>);
    #[derive(Deserialize)]
    struct LegacyIndexOptions {
        unique: bool,
    }

    let (id, revision, collections): Legacy = serde_json::from_str(payload)?;
    let mut state = State {
        id,
        revision,
        collections: Default::default(),
    };
    for (name, indexes, documents) in collections {
        let documents = documents
            .into_iter()
            .map(|value| match unpack(value, 0)? {
                Value::Object(doc) => Ok(doc),
                _ => Err(invalid("legacy document must be an object")),
            })
            .collect::<Result<Vec<_>>>()?;
        let indexes = indexes
            .into_iter()
            .map(|(field, options)| Index {
                field,
                unique: options.unique,
            })
            .collect();
        if state
            .collections
            .insert(
                name,
                CollectionState {
                    documents,
                    indexes,
                    ..Default::default()
                },
            )
            .is_some()
        {
            return Err(invalid("duplicate legacy collection"));
        }
    }
    Ok(state)
}

fn unpack(value: Value, depth: usize) -> Result<Value> {
    if depth >= 64 {
        return Err(invalid("legacy document nesting limit exceeded"));
    }
    let Value::Array(mut container) = value else {
        return if value.is_object() {
            Err(invalid("invalid legacy value"))
        } else {
            Ok(value)
        };
    };
    if container.len() != 2 {
        return Err(invalid("invalid legacy container"));
    }
    let data = container.pop().unwrap();
    match container[0].as_str() {
        Some("date")
            if data
                .as_str()
                .is_some_and(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok()) =>
        {
            Ok(serde_json::json!({ "$date": data }))
        }
        Some("array") => {
            let Value::Array(items) = data else {
                return Err(invalid("invalid legacy array"));
            };
            Ok(Value::Array(
                items
                    .into_iter()
                    .map(|item| unpack(item, depth + 1))
                    .collect::<Result<_>>()?,
            ))
        }
        Some("object") => {
            let pairs: Vec<(String, Value)> = serde_json::from_value(data)?;
            let mut result = Document::new();
            for (key, value) in pairs {
                if result.insert(key, unpack(value, depth + 1)?).is_some() {
                    return Err(invalid("duplicate legacy key"));
                }
            }
            Ok(Value::Object(result))
        }
        _ => Err(invalid("invalid legacy tag")),
    }
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(data) => Ok(Some(data)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn write_atomic(path: &Path, contents: &[u8], replace: bool) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid("expected a parent directory"))?;
    let mut temporary = NamedTempFile::new_in(parent)?;
    temporary.write_all(contents)?;
    temporary.as_file().sync_all()?;
    if replace {
        temporary.persist(path).map_err(|error| error.error)?;
    } else {
        temporary
            .persist_noclobber(path)
            .map_err(|error| error.error)?;
    }
    sync_directory(parent)
}

pub struct Store {
    root: PathBuf,
    _owner: File,
    pub state: State,
    dirty: bool,
    failed: bool,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut missing = Vec::new();
        for entry in path
            .ancestors()
            .filter(|entry| !entry.as_os_str().is_empty())
        {
            if entry.try_exists()? {
                break;
            }
            missing.push(entry);
        }
        fs::create_dir_all(path)?;
        for entry in missing.into_iter().rev() {
            let parent = entry
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            sync_directory(parent)?;
        }
        let root = fs::canonicalize(path)?;
        if root.join("state.sky").try_exists()? || root.join("wal.sky").try_exists()? {
            return Err(invalid(
                "use a new data directory and restore a backup from the JavaScript engine",
            ));
        }
        let owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join(".skyreal-rust.lock"))?;
        owner.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => Error::Locked,
            TryLockError::Error(error) => Error::Io(error),
        })?;
        let checkpoint = read_optional(&root.join("state.rust.sky"))?;
        let wal = read_optional(&root.join("wal.rust.sky"))?;
        let mut state = match &checkpoint {
            Some(contents) => decode(contents, false)?,
            None if wal.is_some() => return Err(Error::Corrupt("checkpoint is missing".into())),
            None => State::new(),
        };
        if let Some(contents) = &wal {
            let pending = decode(contents, false)?;
            if pending.id != state.id
                || pending.revision < state.revision
                || (pending.revision == state.revision && checkpoint.as_ref() != Some(contents))
            {
                return Err(Error::Corrupt("WAL does not match checkpoint".into()));
            }
            state = pending;
        }
        let mut store = Self {
            root,
            _owner: owner,
            state,
            dirty: wal.is_some() || checkpoint.is_none(),
            failed: false,
        };
        store.sync()?;
        Ok(store)
    }

    pub fn ready(&self) -> Result<()> {
        if self.failed {
            Err(Error::Unavailable)
        } else {
            Ok(())
        }
    }

    pub fn commit(&mut self, mut state: State) -> Result<()> {
        self.ready()?;
        state.id = self.state.id;
        state.revision = self
            .state
            .revision
            .checked_add(1)
            .ok_or_else(|| invalid("revision limit reached"))?;
        let contents = encode(&state)?;
        if let Err(error) = write_atomic(&self.root.join("wal.rust.sky"), &contents, true) {
            self.failed = true;
            return Err(error);
        }
        self.state = state;
        self.dirty = true;
        Ok(())
    }

    pub fn sync(&mut self) -> Result<()> {
        self.ready()?;
        if !self.dirty {
            return Ok(());
        }
        write_atomic(
            &self.root.join("state.rust.sky"),
            &encode(&self.state)?,
            true,
        )?;
        let wal = self.root.join("wal.rust.sky");
        match fs::remove_file(wal) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        sync_directory(&self.root)?;
        self.dirty = false;
        Ok(())
    }

    pub fn backup(&self, path: &Path) -> Result<()> {
        self.ready()?;
        let parent = fs::canonicalize(
            path.parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        if parent.starts_with(&self.root) {
            return Err(invalid("backup must be outside the active data directory"));
        }
        let filename = path
            .file_name()
            .ok_or_else(|| invalid("expected a backup filename"))?;
        write_atomic(&parent.join(filename), &encode(&self.state)?, false)
    }

    pub fn read_backup(path: &Path) -> Result<State> {
        decode(&fs::read(path)?, true)
    }
}
