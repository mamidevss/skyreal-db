use chrono::{DateTime, FixedOffset};
use serde_json::{Map, Value};
use std::cmp::Ordering;

pub type Document = Map<String, Value>;
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Invalid(String),
    #[error("validation failed: {0}")]
    Validation(String),
    #[error("duplicate value for {0}")]
    Duplicate(String),
    #[error("database is locked by another connection")]
    Locked,
    #[error("transaction callback must use its transaction handle")]
    Reentrant,
    #[error("database must be reopened after a failed write")]
    Unavailable,
    #[error("corrupt store: {0}")]
    Corrupt(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}

pub fn object(value: &Value) -> Result<&Document> {
    value
        .as_object()
        .ok_or_else(|| invalid("expected an object"))
}

pub fn array(value: &Value) -> Result<&Vec<Value>> {
    value.as_array().ok_or_else(|| invalid("expected an array"))
}

pub fn text(value: &Value) -> Result<&str> {
    value.as_str().ok_or_else(|| invalid("expected a string"))
}

pub fn name(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(invalid("invalid collection name"));
    }
    Ok(())
}

pub fn id(value: &Value) -> Result<&str> {
    let id = text(value)?;
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return Err(invalid("invalid document ID"));
    }
    Ok(id)
}

pub fn safe_key(key: &str) -> bool {
    !key.is_empty()
        && !key.contains('\0')
        && !matches!(key, "__proto__" | "prototype" | "constructor")
}

pub fn field(path: &str) -> Result<()> {
    if path.len() > 512 || !path.split('.').all(safe_key) {
        return Err(invalid(format!("invalid field: {path}")));
    }
    Ok(())
}

pub fn date(value: &Value) -> Option<DateTime<FixedOffset>> {
    let map = value.as_object()?;
    if map.len() != 1 {
        return None;
    }
    DateTime::parse_from_rfc3339(map.get("$date")?.as_str()?).ok()
}

pub fn validate_value(value: &Value, depth: usize) -> Result<()> {
    if depth >= 64 {
        return Err(invalid("document nesting limit exceeded"));
    }
    match value {
        Value::Object(fields) => {
            for (key, child) in fields {
                if !safe_key(key) {
                    return Err(invalid(format!("invalid key: {key}")));
                }
                validate_value(child, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for child in items {
                validate_value(child, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn get<'a>(object: &'a Document, path: &str) -> Option<&'a Value> {
    let mut parts = path.split('.');
    let mut value = object.get(parts.next()?)?;
    for part in parts {
        value = match value {
            Value::Object(object) => object.get(part)?,
            Value::Array(items) => items.get(part.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(value)
}

pub fn set(doc: &mut Document, path: &str, value: Option<Value>) -> Result<()> {
    let (head, tail) = path
        .split_once('.')
        .map_or((path, None), |(a, b)| (a, Some(b)));
    if let Some(tail) = tail {
        if value.is_none() && !doc.contains_key(head) {
            return Ok(());
        }
        let child = doc
            .entry(head.to_owned())
            .or_insert_with(|| Value::Object(Document::new()));
        if let Some(child) = child.as_object_mut() {
            return set(child, tail, value);
        }
        if value.is_some() {
            return Err(invalid(format!("cannot write through {head}")));
        }
    } else if let Some(value) = value {
        doc.insert(head.to_owned(), value);
    } else {
        doc.shift_remove(head);
    }
    Ok(())
}

fn integer(number: &serde_json::Number) -> Option<i128> {
    if let Some(value) = number.as_i64() {
        return Some(i128::from(value));
    }
    if let Some(value) = number.as_u64() {
        return Some(i128::from(value));
    }
    let value = number.as_f64()?;
    if value.fract() == 0.0
        && (-9_223_372_036_854_775_808.0..18_446_744_073_709_551_616.0).contains(&value)
    {
        return Some(value as i128);
    }
    None
}

fn compare_numbers(a: &serde_json::Number, b: &serde_json::Number) -> Option<Ordering> {
    fn compare_integer_float(integer: i128, float: f64) -> Ordering {
        if float < -9_223_372_036_854_775_808.0 {
            return Ordering::Greater;
        }
        if float >= 18_446_744_073_709_551_616.0 {
            return Ordering::Less;
        }
        integer.cmp(&(float.floor() as i128)).then_with(|| {
            if float.fract() == 0.0 {
                Ordering::Equal
            } else {
                Ordering::Less
            }
        })
    }
    match (integer(a), integer(b)) {
        (Some(a), Some(b)) => Some(a.cmp(&b)),
        (Some(a), None) => Some(compare_integer_float(a, b.as_f64()?)),
        (None, Some(b)) => Some(compare_integer_float(b, a.as_f64()?).reverse()),
        _ => a.as_f64()?.partial_cmp(&b.as_f64()?),
    }
}

pub(crate) fn integral(value: &Value) -> Option<i128> {
    value.as_number().and_then(integer)
}

pub fn equal(a: &Value, b: &Value) -> bool {
    if let (Some(a), Some(b)) = (date(a), date(b)) {
        return a == b;
    }
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => match (integer(a), integer(b)) {
            (Some(a), Some(b)) => a == b,
            (None, None) => a.as_f64() == b.as_f64(),
            _ => false,
        },
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| equal(value, other)))
        }
        _ => a == b,
    }
}

pub fn compare(a: &Value, b: &Value) -> Option<Ordering> {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => compare_numbers(a, b),
        (Value::String(a), Value::String(b)) => Some(a.cmp(b)),
        (Value::Bool(a), Value::Bool(b)) => Some(a.cmp(b)),
        (Value::Object(_), Value::Object(_)) => Some(date(a)?.cmp(&date(b)?)),
        _ => None,
    }
}

pub fn sort_key(value: &Value) -> String {
    fn ordered(value: &Value) -> Value {
        if let Some(date) = date(value) {
            return serde_json::json!({ "$date": date.to_utc().to_rfc3339() });
        }
        match value {
            Value::Object(fields) => {
                let mut keys = fields.keys().collect::<Vec<_>>();
                keys.sort_unstable();
                Value::Object(
                    keys.into_iter()
                        .map(|key| (key.clone(), ordered(&fields[key])))
                        .collect(),
                )
            }
            Value::Array(values) => Value::Array(values.iter().map(ordered).collect()),
            Value::Number(number) => match integer(number) {
                Some(value) if value < 0 => serde_json::json!(value as i64),
                Some(value) => serde_json::json!(value as u64),
                None => value.clone(),
            },
            value => value.clone(),
        }
    }
    ordered(value).to_string()
}
