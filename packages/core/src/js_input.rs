//! Reads structured arguments without unwinding through WebAssembly.
//!
//! The conversion tsify derives throws a JS exception from inside WASM when a
//! value does not fit. Nothing above it runs its cleanup then: an async export
//! never settles its promise, and every export leaves its stack frames behind,
//! until some 16,000 damaged values later no call has any stack left. So
//! exports take a plain `JsValue` and return the mismatch as an error.

use serde::de::DeserializeOwned;
use tsify::{Tsify, serde_wasm_bindgen::from_value};
use wasm_bindgen::prelude::*;

/// Names the field and the type that was expected.
fn describe(context: &str, error: &impl std::fmt::Display) -> JsValue {
    let text = error.to_string();
    let text = text.strip_prefix("Error: ").unwrap_or(&text);
    // serde ends with `, expected <a fixed text>`, and names a missing field in backticks
    let detail = match text.rsplit_once(", expected ") {
        Some((_, expected)) => format!("expected {expected}"),
        None if text.starts_with("missing field `") => text.to_owned(),
        None => "cannot be converted".to_owned(),
    };
    js_sys::Error::new(&format!("{context}: {detail}")).into()
}

pub(crate) fn read<T: DeserializeOwned>(context: &str, value: JsValue) -> Result<T, JsValue> {
    from_value(value).map_err(|error| describe(context, &error))
}

/// The same for results, which the derived conversion answers with a panic.
pub(crate) fn write<T: Tsify + serde::Serialize>(
    context: &str,
    value: &T,
) -> Result<JsValue, JsValue> {
    value
        .into_js()
        .map(Into::into)
        .map_err(|error| describe(context, &error))
}
