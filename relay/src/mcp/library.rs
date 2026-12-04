//! Library shapes an agent may create by type (DSK-237): flowchart, UML, ERD,
//! the basic shapes, frames and the rest, with `kind: "library"`, `type` and
//! `props`.
//!
//! The catalogue is generated from the editor's own shape definitions by
//! `scripts/gen-library-catalog.ts` (a vitest drift check keeps the two in
//! step) and embedded at compile time. Each entry holds a new shape as the
//! editor makes it (`defaults`), so a shape written here is the one the editor
//! would draw, and the settings (`props`) it takes, which are checked here.
//! Only types the production editor reads are in it (readers before writers).

use serde::Deserialize;
use serde_json::{Map, Value};
use std::sync::OnceLock;

const CATALOG_JSON: &str = include_str!("library/catalog.json");

/// One setting a library shape takes (stored in its `customProperties`).
#[derive(Debug, Clone, Deserialize)]
pub struct CatalogProp {
    pub key: String,
    /// "number" | "string" | "color" | "boolean" | "select".
    #[serde(rename = "type")]
    pub kind: String,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub options: Option<Vec<String>>,
}

/// One library shape type.
#[derive(Debug, Clone, Deserialize)]
pub struct CatalogShape {
    #[serde(rename = "type")]
    pub shape_type: String,
    pub name: String,
    pub category: String,
    pub width: f64,
    pub height: f64,
    pub description: Option<String>,
    pub props: Vec<CatalogProp>,
    /// A new shape of this type as the editor makes it, less id and position.
    pub defaults: Map<String, Value>,
}

#[derive(Deserialize)]
struct Catalog {
    shapes: Vec<CatalogShape>,
}

/// Every library shape type an agent may create.
pub fn shapes() -> &'static [CatalogShape] {
    static CATALOG: OnceLock<Vec<CatalogShape>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str::<Catalog>(CATALOG_JSON)
            .expect("embedded library catalog.json is valid")
            .shapes
    })
}

/// The catalogue entry for `shape_type`, if it's a library shape.
pub fn find(shape_type: &str) -> Option<&'static CatalogShape> {
    shapes().iter().find(|s| s.shape_type == shape_type)
}

/// `value` as `prop` accepts it, or why not. A number outside the range is
/// refused rather than clamped: the caller hears what it got wrong.
pub fn check_prop(prop: &CatalogProp, value: &Value) -> Result<Value, String> {
    match prop.kind.as_str() {
        "number" => {
            let n = value.as_f64().ok_or_else(|| "expects a number".to_string())?;
            if prop.min.is_some_and(|m| n < m) || prop.max.is_some_and(|m| n > m) {
                let lo = prop.min.map_or("-".into(), |m| m.to_string());
                let hi = prop.max.map_or("-".into(), |m| m.to_string());
                return Err(format!("expects a number from {lo} to {hi}"));
            }
            Ok(value.clone())
        }
        "boolean" => value.as_bool().map(Value::Bool).ok_or_else(|| "expects true or false".to_string()),
        "select" => {
            let s = value.as_str().ok_or_else(|| "expects a string".to_string())?;
            match &prop.options {
                Some(options) if !options.iter().any(|o| o == s) => {
                    Err(format!("expects one of {}", options.join(" | ")))
                }
                _ => Ok(value.clone()),
            }
        }
        // "string" and "color".
        _ => value
            .as_str()
            .map(|s| Value::String(s.to_string()))
            .ok_or_else(|| "expects a string".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn catalogue_loads_and_finds_types() {
        assert!(shapes().len() > 40);
        let diamond = find("diamond").expect("diamond is a flowchart shape");
        assert_eq!(diamond.defaults.get("type"), Some(&json!("diamond")));
        for basic in ["polygon", "star", "block-arrow", "callout", "cylinder", "cloud", "sticky-note", "frame"] {
            let entry = find(basic).unwrap_or_else(|| panic!("{basic} is in the catalogue"));
            assert_eq!(entry.defaults.get("type"), Some(&json!(basic)));
        }
        // The core shapes aren't library shapes.
        assert!(find("rectangle").is_none());
    }

    #[test]
    fn props_are_checked_by_kind() {
        let lifeline = find("seq-lifeline").unwrap();
        let head = lifeline.props.iter().find(|p| p.key == "headType").unwrap();
        assert!(check_prop(head, &json!("actor")).is_ok());
        assert!(check_prop(head, &json!("robot")).is_err());
        let length = lifeline.props.iter().find(|p| p.key == "lifelineLength").unwrap();
        assert!(check_prop(length, &json!(200)).is_ok());
        assert!(check_prop(length, &json!(9000)).is_err());
        assert!(check_prop(length, &json!("tall")).is_err());
    }
}
