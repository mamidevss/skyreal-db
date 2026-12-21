use crate::storage::CollectionState;
use crate::value::{
    Document, Result, array, compare, date, equal, field, get, integral, invalid, object, safe_key,
    set, sort_key, text,
};
use regex::Regex;
use serde_json::{Value, json};
use std::cmp::Ordering;

type FieldFilter = Box<dyn Fn(Option<&Value>) -> bool>;
type Filter = Box<dyn Fn(&Document) -> bool>;

pub fn number(value: &Value) -> Result<f64> {
    value.as_f64().ok_or_else(|| invalid("expected a number"))
}

fn integer(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| invalid("expected a nonnegative integer"))
}

fn has_operators(fields: &Document) -> bool {
    !(fields.len() == 1 && fields.contains_key("$date"))
        && fields.keys().any(|key| key.starts_with('$'))
}

fn regex(value: &Value) -> Result<Regex> {
    let pattern = text(value)?;
    if pattern.len() > 256 {
        return Err(invalid("regular expression is too long"));
    }
    regex::RegexBuilder::new(pattern)
        .size_limit(256 * 1024)
        .build()
        .map_err(|_| invalid("invalid or too complex regular expression"))
}

fn condition(expression: &Value, depth: usize) -> Result<FieldFilter> {
    if depth >= 32 {
        return Err(invalid("query nesting limit exceeded"));
    }
    let Some(operators) = expression
        .as_object()
        .filter(|fields| has_operators(fields))
    else {
        let expected = expression.clone();
        return Ok(Box::new(move |value| {
            value.is_some_and(|value| equal(value, &expected))
        }));
    };
    let mut predicates: Vec<FieldFilter> = Vec::new();
    for (operator, expected) in operators {
        let expected = expected.clone();
        predicates.push(match operator.as_str() {
            "$eq" => Box::new(move |value| value.is_some_and(|value| equal(value, &expected))),
            "$ne" => Box::new(move |value| !value.is_some_and(|value| equal(value, &expected))),
            "$gt" | "$gte" | "$lt" | "$lte" => {
                let direction = if operator.starts_with("$g") {
                    Ordering::Greater
                } else {
                    Ordering::Less
                };
                let inclusive = operator.ends_with('e');
                Box::new(move |value| {
                    value
                        .and_then(|v| compare(v, &expected))
                        .is_some_and(|order| {
                            order == direction || (inclusive && order == Ordering::Equal)
                        })
                })
            }
            "$exists" => {
                let present = expected
                    .as_bool()
                    .ok_or_else(|| invalid("$exists expects a boolean"))?;
                Box::new(move |value| value.is_some() == present)
            }
            "$in" | "$nin" | "$all" => {
                let choices = array(&expected)?.clone();
                let negate = operator == "$nin";
                let all = operator == "$all";
                Box::new(move |value| {
                    let found = if all {
                        !choices.is_empty()
                            && value.and_then(Value::as_array).is_some_and(|items| {
                                choices.iter().all(|candidate| {
                                    items.iter().any(|item| equal(item, candidate))
                                })
                            })
                    } else {
                        value.is_some_and(|value| {
                            choices.iter().any(|choice| {
                                equal(value, choice)
                                    || value.as_array().is_some_and(|values| {
                                        values.iter().any(|item| equal(item, choice))
                                    })
                            })
                        })
                    };
                    found != negate
                })
            }
            "$regex" => {
                let regex = regex(&expected)?;
                Box::new(move |value| {
                    value.is_some_and(|value| match value {
                        Value::String(value) => regex.is_match(value),
                        Value::Array(items) => items
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|item| regex.is_match(item)),
                        _ => false,
                    })
                })
            }
            "$elemMatch" => {
                let fields = object(&expected)?;
                if fields.keys().any(|key| {
                    !key.starts_with('$') || matches!(key.as_str(), "$or" | "$and" | "$nor")
                }) {
                    let nested = filter_depth(&expected, depth + 1)?;
                    Box::new(move |value| {
                        value.and_then(Value::as_array).is_some_and(|items| {
                            items.iter().filter_map(Value::as_object).any(&nested)
                        })
                    })
                } else {
                    let nested = condition(&expected, depth + 1)?;
                    Box::new(move |value| {
                        value
                            .and_then(Value::as_array)
                            .is_some_and(|items| items.iter().any(|item| nested(Some(item))))
                    })
                }
            }
            _ => return Err(invalid(format!("unknown query operator: {operator}"))),
        });
    }
    Ok(Box::new(move |value| {
        predicates.iter().all(|test| test(value))
    }))
}

fn filter_depth(value: &Value, depth: usize) -> Result<Filter> {
    if depth >= 32 {
        return Err(invalid("query nesting limit exceeded"));
    }
    let mut tests: Vec<Filter> = Vec::new();
    for (key, expression) in object(value)? {
        if key.starts_with('$') {
            let nested = array(expression)?;
            if nested.is_empty() {
                return Err(invalid("logical filters must be nonempty"));
            }
            let nested = nested
                .iter()
                .map(|filter| filter_depth(filter, depth + 1))
                .collect::<Result<Vec<_>>>()?;
            tests.push(match key.as_str() {
                "$and" => Box::new(move |doc| nested.iter().all(|test| test(doc))),
                "$or" => Box::new(move |doc| nested.iter().any(|test| test(doc))),
                "$nor" => Box::new(move |doc| !nested.iter().any(|test| test(doc))),
                _ => return Err(invalid(format!("unknown logical operator: {key}"))),
            });
        } else {
            field(key)?;
            let key = key.clone();
            let test = condition(expression, depth + 1)?;
            tests.push(Box::new(move |doc| test(get(doc, &key))));
        }
    }
    Ok(Box::new(move |doc| tests.iter().all(|test| test(doc))))
}

pub fn matches(collection: &CollectionState, query: &Value) -> Result<Vec<usize>> {
    let test = filter_depth(query, 0)?;
    let mut smallest = None;
    for (key, expression) in object(query)? {
        let equals = match expression.as_object() {
            Some(fields) if has_operators(fields) => fields.get("$eq"),
            _ => Some(expression),
        };
        if let Some(found) = equals.and_then(|value| collection.lookup(key, value)) {
            if smallest.is_none_or(|old: &[usize]| found.len() < old.len()) {
                smallest = Some(found);
            }
        }
    }
    let matched = match smallest {
        Some(positions) => positions
            .iter()
            .copied()
            .filter(|&index| test(&collection.documents[index]))
            .collect(),
        None => collection
            .documents
            .iter()
            .enumerate()
            .filter_map(|(index, row)| test(row).then_some(index))
            .collect(),
    };
    Ok(matched)
}

fn sort_spec(value: &Value) -> Result<Vec<(String, i64)>> {
    object(value)?
        .iter()
        .map(|(path, direction)| {
            field(path)?;
            let direction = direction
                .as_i64()
                .filter(|direction| matches!(direction, -1 | 1))
                .ok_or_else(|| invalid("sort direction must be 1 or -1"))?;
            Ok((path.clone(), direction))
        })
        .collect()
}

fn sort_documents(rows: &mut [Document], fields: &[(String, i64)]) {
    fn rank(value: &Value) -> u8 {
        match value {
            Value::Null => 0,
            Value::Bool(_) => 1,
            Value::Number(_) => 2,
            Value::String(_) => 3,
            Value::Array(_) => 4,
            Value::Object(_) if date(value).is_some() => 5,
            Value::Object(_) => 6,
        }
    }
    rows.sort_by(|a, b| {
        for (path, direction) in fields {
            let order = match (get(a, path), get(b, path)) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Less,
                (Some(_), None) => Ordering::Greater,
                (Some(a), Some(b)) => rank(a)
                    .cmp(&rank(b))
                    .then_with(|| compare(a, b).unwrap_or_else(|| sort_key(a).cmp(&sort_key(b)))),
            };
            if !order.is_eq() {
                return if *direction == 1 {
                    order
                } else {
                    order.reverse()
                };
            }
        }
        Ordering::Equal
    });
}

struct Projection {
    include: Vec<String>,
    exclude: Vec<String>,
}

impl Projection {
    fn new(value: &Value) -> Result<Self> {
        let mut result = Self {
            include: Vec::new(),
            exclude: Vec::new(),
        };
        let fields = object(value)?;
        for (path, option) in fields {
            field(path)?;
            if fields.keys().any(|other| {
                other
                    .strip_prefix(path)
                    .is_some_and(|rest| rest.starts_with('.'))
            }) {
                return Err(invalid("overlapping projection fields"));
            }
            match (option.as_bool(), option.as_u64()) {
                (Some(true), _) | (_, Some(1)) => result.include.push(path.clone()),
                (Some(false), _) | (_, Some(0)) => result.exclude.push(path.clone()),
                _ => return Err(invalid("projection values must be 0, 1 or boolean")),
            }
        }
        if !result.include.is_empty() && result.exclude.iter().any(|key| key != "_id") {
            return Err(invalid("inclusion and exclusion cannot be mixed"));
        }
        Ok(result)
    }

    fn apply(&self, mut original: Document) -> Result<Document> {
        if self.include.is_empty() {
            for path in &self.exclude {
                set(&mut original, path, None)?;
            }
            return Ok(original);
        }
        let mut result = Document::new();
        if !self.exclude.iter().any(|key| key == "_id") {
            if let Some(id) = original.get("_id") {
                result.insert("_id".to_owned(), id.clone());
            }
        }
        for path in &self.include {
            if let Some(value) = get(&original, path) {
                set(&mut result, path, Some(value.clone()))?;
            }
        }
        Ok(result)
    }
}

pub fn select(mut rows: Vec<Document>, options: &Value) -> Result<Vec<Document>> {
    let options = object(options)?;
    if options
        .keys()
        .any(|key| !matches!(key.as_str(), "sort" | "skip" | "limit" | "select"))
    {
        return Err(invalid("unknown query option"));
    }
    let skip = options.get("skip").map(integer).transpose()?.unwrap_or(0);
    let limit = options
        .get("limit")
        .map(integer)
        .transpose()?
        .unwrap_or(usize::MAX);
    if let Some(sort) = options.get("sort") {
        sort_documents(&mut rows, &sort_spec(sort)?);
    }
    let projection = options.get("select").map(Projection::new).transpose()?;
    rows.into_iter()
        .skip(skip)
        .take(limit)
        .map(|row| {
            if let Some(projection) = &projection {
                projection.apply(row)
            } else {
                Ok(row)
            }
        })
        .collect()
}

pub fn paginate(rows: Vec<Document>, options: &Value) -> Result<Value> {
    let mut options = object(options)?.clone();
    let page = options
        .shift_remove("page")
        .as_ref()
        .map(integer)
        .transpose()?
        .unwrap_or(1);
    let page_size = options
        .shift_remove("pageSize")
        .as_ref()
        .map(integer)
        .transpose()?
        .unwrap_or(20);
    if page == 0
        || !(1..=10_000).contains(&page_size)
        || options.contains_key("limit")
        || options.contains_key("skip")
    {
        return Err(invalid("pagination requires valid page and pageSize"));
    }
    let skip = (page - 1)
        .checked_mul(page_size)
        .ok_or_else(|| invalid("page offset is too large"))?;
    options.insert("skip".into(), json!(skip));
    options.insert("limit".into(), json!(page_size));
    let total = rows.len();
    Ok(
        json!({ "items": select(rows, &Value::Object(options))?, "page": page, "pageSize": page_size,
        "total": total, "totalPages": total.div_ceil(page_size) }),
    )
}

type Update = Box<dyn Fn(Option<&Value>) -> Result<Option<Value>>>;

pub struct Updates(Vec<(String, Update)>);

impl Updates {
    pub fn new(specification: &Value) -> Result<Self> {
        let mut operations: Vec<(String, Update)> = Vec::new();
        for (operator, fields) in object(specification)? {
            for (path, value) in object(fields)? {
                field(path)?;
                if path.split('.').next() == Some("_id")
                    || operations.iter().any(|(other, _)| {
                        other == path
                            || other
                                .strip_prefix(path)
                                .is_some_and(|tail| tail.starts_with('.'))
                            || path
                                .strip_prefix(other)
                                .is_some_and(|tail| tail.starts_with('.'))
                    })
                {
                    return Err(invalid("overlapping update paths or immutable _id"));
                }
                operations.push((path.clone(), update(operator, value.clone())?));
            }
            if !matches!(
                operator.as_str(),
                "$set"
                    | "$unset"
                    | "$inc"
                    | "$mul"
                    | "$push"
                    | "$pull"
                    | "$addToSet"
                    | "$pop"
                    | "$min"
                    | "$max"
            ) {
                return Err(invalid(format!("unknown update operator: {operator}")));
            }
        }
        if operations.is_empty() {
            return Err(invalid("update cannot be empty"));
        }
        Ok(Self(operations))
    }

    pub fn apply(&self, document: &mut Document) -> Result<()> {
        for (path, operation) in &self.0 {
            let value = operation(get(document, path))?;
            set(document, path, value)?;
        }
        Ok(())
    }
}

fn update(operator: &str, expected: Value) -> Result<Update> {
    Ok(match operator {
        "$set" => Box::new(move |_| Ok(Some(expected.clone()))),
        "$unset" => Box::new(|_| Ok(None)),
        "$inc" | "$mul" => {
            let amount = number(&expected)?;
            let whole_amount = integral(&expected);
            let add = operator == "$inc";
            Box::new(move |old| {
                let whole_old = old.map_or(Some(0), integral);
                if let (Some(old), Some(amount)) = (whole_old, whole_amount) {
                    let next = if add {
                        old.checked_add(amount)
                    } else {
                        old.checked_mul(amount)
                    }
                    .and_then(|next| {
                        if next < 0 {
                            i64::try_from(next).ok().map(serde_json::Number::from)
                        } else {
                            u64::try_from(next).ok().map(serde_json::Number::from)
                        }
                    })
                    .ok_or_else(|| invalid("integer update overflow"))?;
                    return Ok(Some(Value::Number(next)));
                }
                let old = old.map(number).transpose()?.unwrap_or(0.0);
                let result = if add { old + amount } else { old * amount };
                let number = serde_json::Number::from_f64(result)
                    .ok_or_else(|| invalid("numeric update overflow"))?;
                Ok(Some(Value::Number(number)))
            })
        }
        "$min" | "$max" => {
            if compare(&expected, &expected).is_none() {
                return Err(invalid("expected a comparable value"));
            }
            let min = operator == "$min";
            Box::new(move |value| {
                let Some(value) = value else {
                    return Ok(Some(expected.clone()));
                };
                let order = compare(&expected, value)
                    .ok_or_else(|| invalid("incompatible values in min/max"))?;
                Ok(Some(if (min && order.is_lt()) || (!min && order.is_gt()) {
                    expected.clone()
                } else {
                    value.clone()
                }))
            })
        }
        "$push" | "$addToSet" => {
            let values = match expected.as_object().and_then(|entry| entry.get("$each")) {
                Some(items) => array(items)?.clone(),
                None => vec![expected],
            };
            let unique = operator == "$addToSet";
            Box::new(move |value| {
                let mut items = value.map(array).transpose()?.cloned().unwrap_or_default();
                for value in &values {
                    if !unique || !items.iter().any(|item| equal(value, item)) {
                        items.push(value.clone());
                    }
                }
                Ok(Some(Value::Array(items)))
            })
        }
        "$pop" => {
            let first = match expected.as_i64() {
                Some(-1) => true,
                Some(1) => false,
                _ => return Err(invalid("$pop expects 1 or -1")),
            };
            Box::new(move |value| {
                let Some(value) = value else {
                    return Ok(None);
                };
                let mut values = array(value)?.clone();
                if first && !values.is_empty() {
                    values.remove(0);
                } else {
                    values.pop();
                }
                Ok(Some(Value::Array(values)))
            })
        }
        "$pull" => {
            let test = if expected.as_object().is_some_and(|fields| {
                fields.keys().any(|key| {
                    !key.starts_with('$') || matches!(key.as_str(), "$and" | "$or" | "$nor")
                })
            }) {
                let nested = filter_depth(&expected, 0)?;
                Box::new(move |value: Option<&Value>| {
                    value.and_then(Value::as_object).is_some_and(&nested)
                }) as FieldFilter
            } else {
                condition(&expected, 0)?
            };
            Box::new(move |value| {
                let Some(value) = value else {
                    return Ok(None);
                };
                Ok(Some(Value::Array(
                    array(value)?
                        .iter()
                        .filter(|item| !test(Some(item)))
                        .cloned()
                        .collect(),
                )))
            })
        }
        _ => return Err(invalid(format!("unknown update operator: {operator}"))),
    })
}

pub fn distinct(rows: Vec<Document>, name: &str) -> Result<Value> {
    field(name)?;
    let mut seen = std::collections::HashSet::new();
    let mut distinct = Vec::new();
    for value in rows.iter().filter_map(|doc| get(doc, name)) {
        let values = value
            .as_array()
            .map_or(std::slice::from_ref(value), Vec::as_slice);
        for value in values {
            if seen.insert(sort_key(value)) {
                distinct.push(value.clone());
            }
        }
    }
    Ok(Value::Array(distinct))
}

pub fn aggregate(mut rows: Vec<Document>, stages: &Value) -> Result<Vec<Document>> {
    let stages = array(stages)?;
    if stages.len() > 64 {
        return Err(invalid("too many aggregate stages"));
    }
    for stage in stages {
        let entries = object(stage)?;
        if entries.len() != 1 {
            return Err(invalid("one operator is required per aggregate stage"));
        }
        let (operator, value) = entries.iter().next().unwrap();
        match operator.as_str() {
            "$match" => {
                let test = filter_depth(value, 0)?;
                rows.retain(|doc| test(doc));
            }
            "$sort" => sort_documents(&mut rows, &sort_spec(value)?),
            "$skip" => rows = rows.into_iter().skip(integer(value)?).collect(),
            "$limit" => rows.truncate(integer(value)?),
            "$project" => {
                let projection = Projection::new(value)?;
                rows = rows
                    .into_iter()
                    .map(|row| projection.apply(row))
                    .collect::<Result<_>>()?;
            }
            "$count" => {
                let name = text(value)?;
                if !safe_key(name) || name.contains('.') {
                    return Err(invalid("invalid count name"));
                }
                let count = rows.len();
                rows = if count == 0 {
                    Vec::new()
                } else {
                    vec![Document::from_iter([(name.to_owned(), json!(count))])]
                };
            }
            "$group" => rows = group(rows, value)?,
            _ => return Err(invalid(format!("unknown aggregate stage: {operator}"))),
        }
    }
    Ok(rows)
}

fn expression(value: &Value) -> Result<impl Fn(&Document) -> Value> {
    let path = value
        .as_str()
        .and_then(|value| value.strip_prefix('$'))
        .map(str::to_owned);
    if let Some(path) = &path {
        field(path)?;
    }
    let literal = value.clone();
    Ok(move |row: &Document| match &path {
        Some(path) => get(row, path).cloned().unwrap_or(Value::Null),
        None => literal.clone(),
    })
}

fn group(rows: Vec<Document>, spec: &Value) -> Result<Vec<Document>> {
    let spec = object(spec)?;
    let group_key = expression(
        spec.get("_id")
            .ok_or_else(|| invalid("$group requires _id"))?,
    )?;
    let mut accumulators = Vec::new();
    for (name, config) in spec.iter().filter(|(name, _)| *name != "_id") {
        let options = object(config)?;
        if options.len() != 1 || !safe_key(name) || name.contains('.') {
            return Err(invalid("invalid accumulator"));
        }
        let (op, argument) = options.iter().next().unwrap();
        if !matches!(
            op.as_str(),
            "$sum" | "$avg" | "$min" | "$max" | "$first" | "$last" | "$push" | "$addToSet"
        ) {
            return Err(invalid(format!("unknown accumulator: {op}")));
        }
        accumulators.push((name, op, expression(argument)?));
    }
    let mut positions = std::collections::HashMap::new();
    let mut groups: Vec<(Value, Vec<Vec<Value>>)> = Vec::new();
    for row in &rows {
        let key = group_key(row);
        let index = *positions.entry(sort_key(&key)).or_insert_with(|| {
            groups.push((key, vec![Vec::new(); accumulators.len()]));
            groups.len() - 1
        });
        for ((_, _, evaluate), values) in accumulators.iter().zip(&mut groups[index].1) {
            values.push(evaluate(row));
        }
    }
    groups
        .into_iter()
        .map(|(key, values)| {
            let mut doc = Document::from_iter([("_id".to_owned(), key)]);
            for ((name, op, _), values) in accumulators.iter().zip(values) {
                let result = match op.as_str() {
                    "$sum" | "$avg" => {
                        let mut sum = 0.0;
                        let mut count = 0;
                        for number in values.iter().filter_map(Value::as_f64) {
                            sum += number;
                            count += 1;
                        }
                        if !sum.is_finite() {
                            return Err(invalid("numeric accumulator overflow"));
                        }
                        if *op == "$sum" {
                            json!(sum)
                        } else if count > 0 {
                            json!(sum / f64::from(count))
                        } else {
                            Value::Null
                        }
                    }
                    "$first" => values.into_iter().next().unwrap(),
                    "$last" => values.into_iter().last().unwrap(),
                    "$min" | "$max" => values
                        .into_iter()
                        .reduce(|a, b| {
                            let direction = if *op == "$min" {
                                Ordering::Less
                            } else {
                                Ordering::Greater
                            };
                            if compare(&b, &a) == Some(direction) {
                                b
                            } else {
                                a
                            }
                        })
                        .unwrap(),
                    "$push" => Value::Array(values),
                    "$addToSet" => {
                        let mut seen = std::collections::HashSet::new();
                        Value::Array(
                            values
                                .into_iter()
                                .filter(|value| seen.insert(sort_key(value)))
                                .collect(),
                        )
                    }
                    _ => unreachable!(),
                };
                doc.insert((*name).clone(), result);
            }
            Ok(doc)
        })
        .collect()
}
