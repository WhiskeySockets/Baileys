//! Forwards the `log` records of whatsapp-rust and this crate to a JS function, so engine
//! warnings and traces reach the Baileys logger instead of being dropped.

use std::cell::RefCell;

use log::{Level, LevelFilter, Log, Metadata, Record};
use wasm_bindgen::prelude::*;

thread_local! {
    static SINK: RefCell<Option<js_sys::Function>> = const { RefCell::new(None) };
}

struct JsLogger;

static LOGGER: JsLogger = JsLogger;

impl Log for JsLogger {
    fn enabled(&self, metadata: &Metadata) -> bool {
        metadata.level() <= log::max_level()
    }

    fn log(&self, record: &Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let level = match record.level() {
            Level::Error => "error",
            Level::Warn => "warn",
            Level::Info => "info",
            Level::Debug => "debug",
            Level::Trace => "trace",
        };
        let target = record.target().to_string();
        let message = record.args().to_string();
        SINK.with(|sink| {
            if let Some(sink) = sink.borrow().as_ref() {
                // A throwing sink must not take the engine down with it.
                let _ = sink.call3(
                    &JsValue::NULL,
                    &JsValue::from_str(level),
                    &JsValue::from_str(&target),
                    &JsValue::from_str(&message),
                );
            }
        });
    }

    fn flush(&self) {}
}

/// Sends the engine's log records at `level` and above (`trace`, `debug`, `info`, `warn`,
/// `error`, or `silent`) to `sink(level, target, message)`. Calling it again replaces both.
#[wasm_bindgen(js_name = setVoipLogger)]
pub fn set_voip_logger(sink: Option<js_sys::Function>, level: &str) {
    let filter = match level.to_ascii_lowercase().as_str() {
        "trace" => LevelFilter::Trace,
        "debug" => LevelFilter::Debug,
        "info" => LevelFilter::Info,
        "warn" => LevelFilter::Warn,
        "error" | "fatal" => LevelFilter::Error,
        _ => LevelFilter::Off,
    };
    // Only the first call installs the logger; later calls just move the level and sink.
    let _ = log::set_logger(&LOGGER);
    let filter = if sink.is_some() {
        filter
    } else {
        LevelFilter::Off
    };
    log::set_max_level(filter);
    SINK.with(|slot| *slot.borrow_mut() = sink);
}
