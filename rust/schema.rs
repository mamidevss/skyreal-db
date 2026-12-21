use crate::value::{
    Document, Error, Result, compare, date, equal, invalid, safe_key, validate_value,
};
use regex::Regex;
use serde_json::Value;
use std::sync::Arc;

type Validator = Arc<dyn Fn(&Value) -> bool + Send + Sync>;

#[derive(Clone)]
pub enum FieldType {
    String,
    Number,
    Boolean,
    Array,
    ArrayOf(Box<FieldType>),
    Object,
    Date,
    Nested(Schema),
    Mixed,
}

#[derive(Clone)]
pub struct Field {
    pub kind: FieldType,
    pub required: bool,
    pub default: Option<Value>,
    pub choices: Vec<Value>,
    pub min: Option<Value>,
    pub max: Option<Value>,
    pub min_length: Option<usize>,
    pub max_length: Option<usize>,
    pattern: Option<Regex>,
    validator: Option<Validator>,
}

impl Field {
    pub fn new(kind: FieldType) -> Self {
        Self {
            kind,
            required: false,
            default: None,
            choices: Vec::new(),
            min: None,
            max: None,
            min_length: None,
            max_length: None,
            pattern: None,
            validator: None,
        }
    }

    pub fn required(mut self) -> Self {
        self.required = true;
        self
    }

    pub fn default_value(mut self, value: Value) -> Self {
        self.default = Some(value);
        self
    }

    pub fn matching(mut self, pattern: &str) -> Result<Self> {
        self.pattern = Some(
            regex::RegexBuilder::new(pattern)
                .size_limit(256 * 1024)
                .build()
                .map_err(|error| invalid(error.to_string()))?,
        );
        Ok(self)
    }

    pub fn validate_with(
        mut self,
        validator: impl Fn(&Value) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.validator = Some(Arc::new(validator));
        self
    }
}

#[derive(Clone, Default)]
pub struct Schema(Vec<(String, Field)>);

impl Schema {
    pub fn new<K: Into<String>>(fields: impl IntoIterator<Item = (K, Field)>) -> Result<Self> {
        let mut parsed = Vec::new();
        for (key, field) in fields {
            let key = key.into();
            if !safe_key(&key) || key.contains('.') || parsed.iter().any(|(other, _)| other == &key)
            {
                return Err(invalid(format!("invalid or duplicate schema field: {key}")));
            }
            parsed.push((key, field));
        }
        Ok(Self(parsed))
    }

    pub(crate) fn apply(
        &self,
        document: &mut Document,
        defaults: bool,
        prefix: &str,
    ) -> Result<()> {
        for (name, field) in &self.0 {
            let path = format!("{prefix}{name}");
            if defaults && !document.contains_key(name) {
                if let Some(default) = &field.default {
                    validate_value(default, 0)?;
                    document.insert(name.clone(), default.clone());
                }
            }
            let Some(value) = document.get_mut(name) else {
                if field.required {
                    return Err(Error::Validation(format!("{path} is required")));
                }
                continue;
            };
            let fail = |message: &str| Error::Validation(format!("{path}: {message}"));
            if field.required && (value.is_null() || value.as_str() == Some("")) {
                return Err(fail("required"));
            }
            apply_type(&field.kind, value, &path, defaults)?;
            if !field.choices.is_empty() && !field.choices.iter().any(|choice| equal(choice, value))
            {
                return Err(fail("value is outside the allowed set"));
            }
            if field
                .min
                .as_ref()
                .is_some_and(|bound| !compare(value, bound).is_some_and(|order| !order.is_lt()))
            {
                return Err(fail("invalid or below minimum"));
            }
            if field
                .max
                .as_ref()
                .is_some_and(|bound| !compare(value, bound).is_some_and(|order| !order.is_gt()))
            {
                return Err(fail("invalid or above maximum"));
            }
            let length = value
                .as_str()
                .map(|value| value.chars().count())
                .or_else(|| value.as_array().map(Vec::len));
            if field
                .min_length
                .is_some_and(|bound| !length.is_some_and(|length| length >= bound))
            {
                return Err(fail("shorter than minimum length"));
            }
            if field
                .max_length
                .is_some_and(|bound| !length.is_some_and(|length| length <= bound))
            {
                return Err(fail("longer than maximum length"));
            }
            if field
                .pattern
                .as_ref()
                .is_some_and(|pattern| !value.as_str().is_some_and(|text| pattern.is_match(text)))
            {
                return Err(fail("does not match the pattern"));
            }
            if field
                .validator
                .as_ref()
                .is_some_and(|validator| !validator(value))
            {
                return Err(fail("custom validation failed"));
            }
        }
        Ok(())
    }
}

fn apply_type(kind: &FieldType, value: &mut Value, path: &str, defaults: bool) -> Result<()> {
    let valid = match kind {
        FieldType::Mixed => true,
        FieldType::String => value.is_string(),
        FieldType::Number => value.is_number(),
        FieldType::Boolean => value.is_boolean(),
        FieldType::Date => date(value).is_some(),
        FieldType::Object => value.is_object(),
        FieldType::Array => value.is_array(),
        FieldType::Nested(nested) => {
            let object = value
                .as_object_mut()
                .ok_or_else(|| Error::Validation(format!("{path}: expected object")))?;
            nested.apply(object, defaults, &format!("{path}."))?;
            true
        }
        FieldType::ArrayOf(kind) => {
            let array = value
                .as_array_mut()
                .ok_or_else(|| Error::Validation(format!("{path}: expected array")))?;
            for (index, item) in array.iter_mut().enumerate() {
                apply_type(kind, item, &format!("{path}.{index}"), defaults)?;
            }
            true
        }
    };
    if valid {
        Ok(())
    } else {
        Err(Error::Validation(format!("{path}: unexpected field type")))
    }
}
