use async_trait::async_trait;
use base64::prelude::*;
use js_sys::Uint8Array;
use waproto::protobuf::{Message as _, MessageField};
use waproto::whatsapp::{
    SenderKeyRecordStructure, SenderKeyStateStructure,
    sender_key_state_structure::{SenderChainKey, SenderMessageKey, SenderSigningKey},
};
use wasm_bindgen::prelude::*;

use wacore_libsignal::protocol::{self as libsignal, SenderKeyStore};
type SignalResult<T> = wacore_libsignal::protocol::error::Result<T>;

use wacore_libsignal::protocol::SenderKeyRecord as CoreSenderKeyRecord;
use wacore_libsignal::protocol::SignalProtocolError;
use wacore_libsignal::store::sender_key_name::SenderKeyName as CoreSenderKeyName;

use crate::session_record::js_array_to_vec;

#[wasm_bindgen(typescript_custom_section)]
const TS_SIGNAL_STORAGE: &str = r#"
export interface SignalStorage {
    /** Write sender-key records as legacy JSON for the JavaScript Signal backend. */
    legacySenderKeyWrites?: boolean;
    loadSenderKey(keyId: string): Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>;
    storeSenderKey(keyId: string, record: Uint8Array): void | Promise<void>;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SignalStorage")]
    #[derive(Clone)]
    pub type SignalStorage;

    #[wasm_bindgen(structural, method, getter, catch, js_name = legacySenderKeyWrites)]
    fn legacy_sender_key_writes(this: &SignalStorage) -> Result<bool, JsValue>;

    #[wasm_bindgen(structural, method, catch, js_name = loadSenderKey)]
    fn js_load_sender_key(this: &SignalStorage, key_id: &str) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(structural, method, catch, js_name = storeSenderKey)]
    fn js_store_sender_key(
        this: &SignalStorage,
        key_id: &str,
        record: &Uint8Array,
    ) -> Result<JsValue, JsValue>;
}

#[derive(Clone)]
pub struct JsStorageAdapter {
    pub js_storage: SignalStorage,
}

impl JsStorageAdapter {
    pub fn new(js_storage: SignalStorage) -> Self {
        Self { js_storage }
    }

    fn read_record(&self, data: &[u8]) -> SignalResult<CoreSenderKeyRecord> {
        // Try direct deserialization first (standard protobuf format)
        let record = match CoreSenderKeyRecord::deserialize(data) {
            Ok(record) => record,
            Err(_) => {
                // Fall back to legacy JSON format migration
                let migrated_bytes = self.migrate_legacy_sender_key(data)?.ok_or_else(|| {
                    SignalProtocolError::InvalidState(
                        "load_sender_key",
                        "Failed to deserialize sender key record".into(),
                    )
                })?;
                CoreSenderKeyRecord::deserialize(&migrated_bytes)?
            }
        };

        crate::counter_lease::waive_sender_key(record)
    }

    fn migrate_legacy_sender_key(&self, data: &[u8]) -> SignalResult<Option<Vec<u8>>> {
        let json_str = match std::str::from_utf8(data) {
            Ok(s) => s,
            Err(_) => return Ok(None),
        };

        if !json_str.trim().starts_with('[') {
            return Ok(None);
        }

        match legacy_sender_key::parse(json_str) {
            Some(states) => Ok(Some(encode_sender_states(states))),
            None => Self::migrate_sender_states(json_str),
        }
    }

    fn migrate_sender_states(json_str: &str) -> SignalResult<Option<Vec<u8>>> {
        // the same error with every engine
        let js_val = js_sys::JSON::parse(json_str)
            .map_err(|_| invalid_js_data("migrate_sender_key", "the row is not valid JSON"))?;

        if !js_sys::Array::is_array(&js_val) {
            return Ok(None);
        }

        let array = js_sys::Array::from(&js_val);
        let mut sender_key_states = Vec::new();

        for i in 0..array.length() {
            let state_obj = array.get(i);

            let sender_key_id = get_number(&state_obj, "senderKeyId").unwrap_or(0.0) as u32;

            let sender_chain_key_obj = get_object(&state_obj, "senderChainKey")
                .ok_or_else(|| invalid_js_data("migrate_sender_key", "Missing senderChainKey"))?;
            let iteration = get_number(&sender_chain_key_obj, "iteration").unwrap_or(0.0) as u32;
            // Defaulting a required key to empty produces a record that only
            // fails much later, with an error that says nothing about the row
            // it came from. Name it here instead.
            let seed = required_key_bytes(&sender_chain_key_obj, "seed", "senderChainKey.seed")?;

            let sender_signing_key_obj = get_object(&state_obj, "senderSigningKey")
                .ok_or_else(|| invalid_js_data("migrate_sender_key", "Missing senderSigningKey"))?;
            let public_key =
                required_key_bytes(&sender_signing_key_obj, "public", "senderSigningKey.public")?;
            // The JS backend wrote an empty Buffer for a state it has no private
            // key for, which is every sender key received from someone else. An
            // empty buffer is not a key: carrying it as Some() makes the record
            // fail validation the moment anything reads its components.
            let private_key = get_bytes_from_buffer_json(&sender_signing_key_obj, "private")?
                .filter(|key| !key.is_empty());

            let sender_message_keys_arr = get_object(&state_obj, "senderMessageKeys")
                .map(|v| js_list(&v))
                .unwrap_or_default();
            let mut sender_message_keys = Vec::new();
            let mut is_damaged = false;

            for j in 0..sender_message_keys_arr.length() {
                let msg_key_obj = sender_message_keys_arr.get(j);
                let msg_iteration = get_number(&msg_key_obj, "iteration")
                    .filter(|n| n.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(n));
                let msg_seed = get_bytes_from_buffer_json(&msg_key_obj, "seed")
                    .ok()
                    .flatten()
                    .filter(|seed| seed.len() == 32);
                // It only opens one late message, so the rest of the record is worth more.
                let (Some(msg_iteration), Some(msg_seed)) = (msg_iteration, msg_seed) else {
                    is_damaged = true;
                    continue;
                };

                sender_message_keys.push(
                    SenderMessageKey::default()
                        .with_iteration(msg_iteration as u32)
                        .with_seed(msg_seed),
                );
            }

            if is_damaged {
                log::warn!("some skipped message keys of a stored sender key can't be read");
            }

            sender_key_states.push(sender_state(
                sender_key_id,
                iteration,
                seed,
                public_key,
                private_key,
                sender_message_keys,
            ));
        }

        // Legacy records keep the current state last; the core keeps it first.
        sender_key_states.reverse();
        Ok(Some(encode_sender_states(sender_key_states)))
    }
}

fn sender_state(
    sender_key_id: u32,
    iteration: u32,
    seed: Vec<u8>,
    public_key: Vec<u8>,
    private_key: Option<Vec<u8>>,
    sender_message_keys: Vec<SenderMessageKey>,
) -> SenderKeyStateStructure {
    let mut signing_key = SenderSigningKey::default().with_public(public_key);
    signing_key.private = private_key.map(Into::into);

    let chain_key = SenderChainKey::default()
        .with_iteration(iteration)
        .with_seed(seed);

    let mut state = SenderKeyStateStructure::default();
    state.sender_key_id = Some(sender_key_id);
    state.sender_chain_key = MessageField::some(chain_key);
    state.sender_signing_key = MessageField::some(signing_key);
    state.sender_message_keys = sender_message_keys;
    state
}

fn encode_sender_states(sender_key_states: Vec<SenderKeyStateStructure>) -> Vec<u8> {
    let mut record = SenderKeyRecordStructure::default();
    record.sender_key_states = sender_key_states;
    record.encode_to_vec()
}

fn invalid_js_data(context: &'static str, message: impl Into<String>) -> SignalProtocolError {
    SignalProtocolError::InvalidState(context, message.into())
}

#[inline]
fn js_to_signal_error(e: JsValue) -> libsignal::SignalProtocolError {
    libsignal::SignalProtocolError::FfiBindingError(format!("{:?}", e))
}

#[inline]
fn js_array_to_bytes(array: &js_sys::Array) -> SignalResult<Vec<u8>> {
    js_array_to_vec(array).map_err(js_to_signal_error)
}

/// How many properties an object has; none for a value that is not an object.
fn own_keys(value: &JsValue) -> u32 {
    value
        .dyn_ref::<js_sys::Object>()
        .map_or(0, |object| js_sys::Object::keys(object).length())
}

/// An array, or an object with indices and a `length`, as some stores write one.
/// Anything else is taken as empty: without the keys of skipped messages the
/// record still opens every later one.
fn js_list(value: &JsValue) -> js_sys::Array {
    // a length without the items would allocate whatever it says
    let is_list = js_sys::Array::is_array(value)
        || value.is_object()
            && get_length(value).is_some_and(|length| length <= f64::from(own_keys(value)));
    if is_list {
        return js_sys::Array::from(value);
    }

    if own_keys(value) > 0 || !value.is_object() {
        log::warn!("the skipped message keys of a stored sender key can't be read");
    }
    js_sys::Array::new()
}

/// The bytes of a stored row. A row in a form that is not known counts as
/// missing, so that a new sender key can take its place: as an error it would
/// stop the group for good.
#[inline]
fn js_value_to_bytes(value: &JsValue) -> SignalResult<Option<Vec<u8>>> {
    if let Some(arr) = value.dyn_ref::<Uint8Array>() {
        return Ok(Some(arr.to_vec()));
    }

    if js_sys::Array::is_array(value) {
        return js_array_to_bytes(&js_sys::Array::from(value)).map(Some);
    }

    let data = js_sys::Reflect::get(value, &JsValue::from_str("data")).unwrap_or_default();
    if js_sys::Array::is_array(&data) {
        return js_array_to_bytes(&js_sys::Array::from(&data)).map(Some);
    }

    if has_base64_data(value)
        && let Some(bytes) = data
            .as_string()
            .and_then(|s| BASE64_STANDARD.decode(s).ok())
    {
        return Ok(Some(bytes));
    }

    log::warn!("{UNREADABLE_ROW}");
    Ok(None)
}

const UNREADABLE_ROW: &str = "a stored sender key can't be read and counts as missing";

/// A Buffer as Baileys' `BufferJSON.replacer` writes it.
fn has_base64_data(value: &JsValue) -> bool {
    let field = |name: &str| {
        js_sys::Reflect::get(value, &JsValue::from_str(name))
            .ok()
            .and_then(|field| field.as_string())
    };
    field("type").as_deref() == Some("Buffer") && field("data").is_some()
}

fn get_object(obj: &JsValue, key: &str) -> Option<JsValue> {
    let value = js_sys::Reflect::get(obj, &JsValue::from_str(key)).ok()?;
    if value.is_undefined() || value.is_null() {
        return None;
    }

    Some(value)
}

/// `Array.from` also takes a length that is text.
fn get_length(list: &JsValue) -> Option<f64> {
    get_number(list, "length")
        .or_else(|| get_object(list, "length")?.as_string()?.trim().parse().ok())
}

fn get_number(obj: &JsValue, key: &str) -> Option<f64> {
    js_sys::Reflect::get(obj, &JsValue::from_str(key))
        .ok()
        .and_then(|v| v.as_f64())
}

/// A key field the record cannot be built without.
fn required_key_bytes(obj: &JsValue, key: &str, label: &'static str) -> SignalResult<Vec<u8>> {
    get_bytes_from_buffer_json(obj, key)?
        .filter(|bytes| !bytes.is_empty())
        .ok_or_else(|| invalid_js_data("migrate_sender_key", label))
}

fn get_bytes_from_buffer_json(obj: &JsValue, key: &str) -> SignalResult<Option<Vec<u8>>> {
    let Ok(val) = js_sys::Reflect::get(obj, &JsValue::from_str(key)) else {
        return Ok(None);
    };
    if val.is_undefined() || val.is_null() {
        return Ok(None);
    }

    // Buffer-like object. `data` is an array when the value came from plain
    // JSON.stringify, and base64 text when it went through Baileys' own
    // BufferJSON.replacer; a store may have written either.
    let type_prop = js_sys::Reflect::get(&val, &JsValue::from_str("type")).ok();
    let data_prop = js_sys::Reflect::get(&val, &JsValue::from_str("data")).ok();
    if let (Some(t), Some(d)) = (type_prop, data_prop)
        && t.as_string().as_deref() == Some("Buffer")
    {
        if js_sys::Array::is_array(&d) {
            return js_array_to_bytes(&js_sys::Array::from(&d)).map(Some);
        }

        return Ok(d.as_string().and_then(|s| BASE64_STANDARD.decode(&s).ok()));
    }

    // Try Uint8Array
    if let Some(arr) = val.dyn_ref::<Uint8Array>() {
        return Ok(Some(arr.to_vec()));
    }

    // Try plain JS array
    if js_sys::Array::is_array(&val) {
        return js_array_to_bytes(&js_sys::Array::from(&val)).map(Some);
    }

    // Try base64 string
    Ok(val
        .as_string()
        .and_then(|s| BASE64_STANDARD.decode(&s).ok()))
}

#[async_trait(?Send)]
impl SenderKeyStore for JsStorageAdapter {
    async fn load_sender_key(
        &self,
        sender_key_name: &CoreSenderKeyName,
    ) -> SignalResult<Option<CoreSenderKeyRecord>> {
        let value = self
            .js_storage
            .js_load_sender_key(&sender_key_id(sender_key_name))
            .map_err(js_to_signal_error)?;

        if value.is_null() || value.is_undefined() {
            return Ok(None);
        }

        let Some(data) = js_value_to_bytes(&value)? else {
            return Ok(None);
        };

        match self.read_record(&data) {
            // this form was never read before, so a new key took the place of any such row
            Err(_) if has_base64_data(&value) => {
                log::warn!("{UNREADABLE_ROW}");
                Ok(None)
            }
            record => record.map(Some),
        }
    }

    async fn store_sender_key(
        &mut self,
        sender_key_name: &CoreSenderKeyName,
        record: CoreSenderKeyRecord,
    ) -> SignalResult<()> {
        let record = crate::counter_lease::waive_sender_key(record)?;
        let bytes = if self
            .js_storage
            .legacy_sender_key_writes()
            .map_err(js_to_signal_error)?
        {
            legacy_sender_key::serialize(record)?
        } else {
            record.serialize()?
        };
        let uint8 = Uint8Array::from(bytes.as_slice());

        self.js_storage
            .js_store_sender_key(&sender_key_id(sender_key_name), &uint8)
            .map_err(js_to_signal_error)?;

        Ok(())
    }
}

fn sender_key_id(name: &CoreSenderKeyName) -> String {
    format!("{}::{}", name.group_id(), name.sender_id())
}

/// Optional JSON projection for callers that need legacy storage compatibility.
/// The adapter otherwise persists canonical protobuf bytes.
pub mod legacy_sender_key {
    use base64::{display::Base64Display, prelude::*};
    use serde::Serialize;
    use wacore_libsignal::protocol::error::Result as SignalResult;
    use wacore_libsignal::protocol::{
        SenderKeyRecord as CoreSenderKeyRecord, SenderKeyStateComponents,
        SenderMessageKeyComponents,
    };
    use waproto::whatsapp::{
        SenderKeyStateStructure, sender_key_state_structure::SenderMessageKey,
    };

    // Older readers revive only base64 Buffer payloads before consuming skipped seeds.
    #[derive(Serialize)]
    struct Bytes<'a> {
        #[serde(rename = "type")]
        kind: &'static str,
        #[serde(serialize_with = "serialize_base64")]
        data: &'a [u8],
    }

    fn serialize_base64<S: serde::Serializer>(
        data: &[u8],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&Base64Display::new(data, &BASE64_STANDARD))
    }

    fn bytes(data: &[u8]) -> Bytes<'_> {
        Bytes {
            kind: "Buffer",
            data,
        }
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ChainKey<'a> {
        iteration: u32,
        seed: Bytes<'a>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SigningKey<'a> {
        public: Bytes<'a>,
        /// Always written, empty when there is none: that is what the JS backend
        /// produced for every sender key received from someone else, and the
        /// point of this shape is to be indistinguishable from what it wrote.
        private: Bytes<'a>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct MessageKey<'a> {
        iteration: u32,
        seed: Bytes<'a>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct State<'a> {
        sender_key_id: u32,
        sender_chain_key: ChainKey<'a>,
        sender_signing_key: SigningKey<'a>,
        #[serde(serialize_with = "serialize_message_keys")]
        sender_message_keys: &'a [SenderMessageKeyComponents],
    }

    fn serialize_message_keys<S: serde::Serializer>(
        keys: &[SenderMessageKeyComponents],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(keys.iter().map(|key| MessageKey {
            iteration: key.iteration,
            seed: bytes(&key.seed),
        }))
    }

    struct States<'a>(&'a [SenderKeyStateComponents]);

    impl Serialize for States<'_> {
        fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            // The core keeps the current state in front and prunes from the back;
            // the legacy shape is the mirror of that, current last and pruned from
            // the front. Writing the core order out unchanged would make a pre-WASM
            // build send under a stale key and evict the freshest one.
            serializer.collect_seq(self.0.iter().rev().map(|state| State {
                sender_key_id: state.key_id,
                sender_chain_key: ChainKey {
                    iteration: state.chain_key.iteration,
                    seed: bytes(&state.chain_key.seed),
                },
                sender_signing_key: SigningKey {
                    public: bytes(&state.signing_key.public),
                    private: bytes(state.signing_key.private.as_deref().unwrap_or(&[])),
                },
                sender_message_keys: &state.message_keys,
            }))
        }
    }

    pub fn serialize(record: CoreSenderKeyRecord) -> SignalResult<Vec<u8>> {
        let components = record.into_components()?;
        serde_json::to_vec(&States(&components.states)).map_err(|error| {
            wacore_libsignal::protocol::SignalProtocolError::InvalidState(
                "store_sender_key",
                format!("could not write the legacy shape: {error}"),
            )
        })
    }

    struct Cursor<'a>(&'a [u8]);

    impl<'a> Cursor<'a> {
        fn skip_ws(&mut self) {
            while let Some(&b) = self.0.first() {
                if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                    self.0 = &self.0[1..];
                } else {
                    break;
                }
            }
        }

        fn eat(&mut self, byte: u8) -> bool {
            self.skip_ws();
            if self.0.first() == Some(&byte) {
                self.0 = &self.0[1..];
                true
            } else {
                false
            }
        }

        fn str(&mut self) -> Option<&'a str> {
            self.skip_ws();
            if *self.0.first()? != b'"' {
                return None;
            }
            let rest = &self.0[1..];
            let mut i = 0;
            while i < rest.len() {
                let b = rest[i];
                if b == b'"' {
                    let s = std::str::from_utf8(&rest[..i]).ok()?;
                    self.0 = &rest[i + 1..];
                    return Some(s);
                }
                if b == b'\\' || b < 0x20 {
                    return None;
                }
                i += 1;
            }
            None
        }

        fn u32(&mut self) -> Option<u32> {
            self.skip_ws();
            let first = *self.0.first()?;
            if !first.is_ascii_digit() {
                return None;
            }
            let mut n = (first - b'0') as u32;
            let mut i = 1;
            if first == b'0' {
                if self.0.get(1).is_some_and(u8::is_ascii_digit) {
                    return None;
                }
            } else {
                while let Some(&b) = self.0.get(i) {
                    if !b.is_ascii_digit() {
                        break;
                    }
                    n = n.checked_mul(10)?.checked_add((b - b'0') as u32)?;
                    i += 1;
                }
            }
            self.0 = &self.0[i..];
            Some(n)
        }

        fn next_field(&mut self, first: &mut bool) -> Option<Option<&'a str>> {
            if *first {
                *first = false;
                if !self.eat(b'{') {
                    return None;
                }
                if self.eat(b'}') {
                    return Some(None);
                }
            } else if self.eat(b'}') {
                return Some(None);
            } else if !self.eat(b',') {
                return None;
            }
            let key = self.str()?;
            if !self.eat(b':') {
                return None;
            }
            Some(Some(key))
        }

        fn next_elem(&mut self, first: &mut bool) -> Option<bool> {
            if *first {
                *first = false;
                if !self.eat(b'[') {
                    return None;
                }
                return Some(!self.eat(b']'));
            }
            if self.eat(b']') {
                return Some(false);
            }
            self.eat(b',').then_some(true)
        }
    }

    fn set_once<T>(slot: &mut Option<T>, value: T) -> Option<()> {
        if slot.is_some() {
            return None;
        }
        *slot = Some(value);
        Some(())
    }

    fn parse_bytes(cursor: &mut Cursor<'_>) -> Option<Vec<u8>> {
        let mut is_buffer = None;
        let mut data = None;
        let mut first = true;
        while let Some(key) = cursor.next_field(&mut first)? {
            match key {
                "type" => {
                    if cursor.str()? != "Buffer" {
                        return None;
                    }
                    set_once(&mut is_buffer, ())?;
                }
                "data" => set_once(&mut data, cursor.str()?)?,
                _ => return None,
            }
        }
        is_buffer?;
        BASE64_STANDARD.decode(data?).ok()
    }

    fn parse_key(cursor: &mut Cursor<'_>) -> Option<(u32, Vec<u8>)> {
        let mut iteration = None;
        let mut seed = None;
        let mut first = true;
        while let Some(key) = cursor.next_field(&mut first)? {
            match key {
                "iteration" => set_once(&mut iteration, cursor.u32()?)?,
                "seed" => set_once(&mut seed, parse_bytes(cursor)?)?,
                _ => return None,
            }
        }
        Some((iteration?, seed?))
    }

    fn parse_signing_key(cursor: &mut Cursor<'_>) -> Option<(Vec<u8>, Vec<u8>)> {
        let mut public = None;
        let mut private = None;
        let mut first = true;
        while let Some(key) = cursor.next_field(&mut first)? {
            match key {
                "public" => set_once(&mut public, parse_bytes(cursor)?)?,
                "private" => set_once(&mut private, parse_bytes(cursor)?)?,
                _ => return None,
            }
        }
        Some((public?, private?))
    }

    fn parse_state(cursor: &mut Cursor<'_>) -> Option<SenderKeyStateStructure> {
        let mut key_id = None;
        let mut chain_key = None;
        let mut signing_key = None;
        let mut message_keys = None;
        let mut first = true;
        while let Some(key) = cursor.next_field(&mut first)? {
            match key {
                "senderKeyId" => set_once(&mut key_id, cursor.u32()?)?,
                "senderChainKey" => set_once(&mut chain_key, parse_key(cursor)?)?,
                "senderSigningKey" => set_once(&mut signing_key, parse_signing_key(cursor)?)?,
                "senderMessageKeys" => {
                    if message_keys.is_some() {
                        return None;
                    }
                    let mut skipped = Vec::new();
                    let mut first_elem = true;
                    while cursor.next_elem(&mut first_elem)? {
                        let (iteration, seed) = parse_key(cursor)?;
                        if seed.len() != 32 {
                            return None;
                        }
                        skipped.push(
                            SenderMessageKey::default()
                                .with_iteration(iteration)
                                .with_seed(seed),
                        );
                    }
                    message_keys = Some(skipped);
                }
                _ => return None,
            }
        }
        let (iteration, seed) = chain_key?;
        let (public, private) = signing_key?;
        if seed.is_empty() || public.is_empty() {
            return None;
        }
        Some(super::sender_state(
            key_id?,
            iteration,
            seed,
            public,
            (!private.is_empty()).then_some(private),
            message_keys?,
        ))
    }

    /// The states of a row that `serialize` wrote, read without a JS object
    /// tree. Damaged fields and the layouts of older versions give `None`: the
    /// JS reader knows what to do with those.
    #[inline(never)]
    pub fn parse(row: &str) -> Option<Vec<SenderKeyStateStructure>> {
        let mut cursor = Cursor(row.as_bytes());
        let mut states = Vec::new();
        let mut first = true;
        while cursor.next_elem(&mut first)? {
            states.push(parse_state(&mut cursor)?);
        }
        cursor.skip_ws();
        if !cursor.0.is_empty() {
            return None;
        }
        // The row keeps the current state last; the core keeps it first.
        states.reverse();
        Some(states)
    }
}

#[cfg(test)]
mod js_value_tests {
    use super::{get_bytes_from_buffer_json, get_number, get_object};
    use wasm_bindgen::JsValue;
    // Alias `#[test]` -> wasm_bindgen_test so these run on wasm32 via
    // `wasm-pack test --node` (the crate has no native test target).
    use wasm_bindgen_test::wasm_bindgen_test as test;

    fn object_with(key: &str, value: JsValue) -> JsValue {
        let obj = js_sys::Object::new();
        js_sys::Reflect::set(&obj, &JsValue::from_str(key), &value).unwrap();
        obj.into()
    }

    #[test]
    fn absent_property_reads_as_absent() {
        // Reflect::get answers Ok(undefined) here. Reporting that as present is
        // what fed undefined to Array::from and threw across the boundary on a
        // legacy sender-key state stored without senderMessageKeys.
        let obj: JsValue = js_sys::Object::new().into();

        assert!(get_object(&obj, "senderMessageKeys").is_none());
    }

    #[test]
    fn explicit_undefined_and_null_read_as_absent() {
        assert!(get_object(&object_with("k", JsValue::UNDEFINED), "k").is_none());
        assert!(get_object(&object_with("k", JsValue::NULL), "k").is_none());
    }

    #[test]
    fn a_present_value_is_returned() {
        let value = object_with("k", JsValue::from_str("v"));

        assert_eq!(
            get_object(&value, "k").and_then(|v| v.as_string()),
            Some("v".to_owned())
        );
    }

    #[test]
    fn an_empty_array_is_present() {
        // Distinct from absent: the state has no message keys, which is a value.
        let value = object_with("k", js_sys::Array::new().into());

        assert!(get_object(&value, "k").is_some());
    }

    #[test]
    fn a_number_is_read_or_defaulted() {
        let value = object_with("iteration", JsValue::from_f64(7.0));

        assert_eq!(get_number(&value, "iteration"), Some(7.0));
        assert_eq!(get_number(&value, "missing"), None);
    }

    #[test]
    fn a_buffer_json_envelope_decodes_to_bytes() {
        // The JS libsignal serialised Buffers as { type: 'Buffer', data: [...] }.
        let data = js_sys::Array::new();
        for byte in [1u8, 2, 3] {
            data.push(&JsValue::from_f64(byte as f64));
        }

        let envelope = js_sys::Object::new();
        js_sys::Reflect::set(&envelope, &JsValue::from_str("type"), &"Buffer".into()).unwrap();
        js_sys::Reflect::set(&envelope, &JsValue::from_str("data"), &data).unwrap();
        let holder = object_with("seed", envelope.into());

        assert_eq!(
            get_bytes_from_buffer_json(&holder, "seed").unwrap(),
            Some(vec![1, 2, 3])
        );
        assert_eq!(
            get_bytes_from_buffer_json(&holder, "missing").unwrap(),
            None
        );
    }

    #[test]
    fn a_buffer_json_envelope_with_base64_data_decodes_to_bytes() {
        // Baileys' own BufferJSON.replacer writes the payload as base64 text
        // rather than a byte array, so a store that round-trips through it
        // hands us this shape. Reading it as absent would silently default the
        // field to empty and leave the record unusable.
        let envelope = js_sys::Object::new();
        js_sys::Reflect::set(&envelope, &JsValue::from_str("type"), &"Buffer".into()).unwrap();
        js_sys::Reflect::set(&envelope, &JsValue::from_str("data"), &"AQID".into()).unwrap();
        let holder = object_with("seed", envelope.into());

        assert_eq!(
            get_bytes_from_buffer_json(&holder, "seed").unwrap(),
            Some(vec![1, 2, 3])
        );
    }

    #[test]
    fn a_buffer_json_envelope_with_unreadable_data_is_absent() {
        let envelope = js_sys::Object::new();
        js_sys::Reflect::set(&envelope, &JsValue::from_str("type"), &"Buffer".into()).unwrap();
        js_sys::Reflect::set(
            &envelope,
            &JsValue::from_str("data"),
            &JsValue::from_f64(7.0),
        )
        .unwrap();
        let holder = object_with("seed", envelope.into());

        assert_eq!(get_bytes_from_buffer_json(&holder, "seed").unwrap(), None);
    }
}

#[cfg(test)]
mod legacy_sender_key_tests {
    use super::{JsStorageAdapter, encode_sender_states, legacy_sender_key};
    use wacore_libsignal::protocol::{KeyPair, SenderKeyRecord};
    use wasm_bindgen_test::wasm_bindgen_test as test;

    const KEY: &str = r#"{"iteration":2,"seed":{"type":"Buffer","data":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="}}"#;

    /// Our own key and one of a contact who changed it once, with late messages.
    fn rows() -> [String; 2] {
        let text = |record| String::from_utf8(legacy_sender_key::serialize(record).unwrap());
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let mut received = SenderKeyRecord::new_empty();
        for id in [7, 8] {
            let signing = KeyPair::generate(&mut rng).public_key;
            received
                .add_sender_key_state(3, id, 42, &[9u8; 32], signing, None)
                .expect("valid state");
        }
        let late = format!("[{KEY},{}]", KEY.replace(":2,", ":4294967295,"));
        [
            text(record()).unwrap(),
            text(received).unwrap().replacen("[]", &late, 1),
        ]
    }

    #[test]
    fn escaped_fields_and_damaged_rows_keep_the_js_result() {
        use wasm_bindgen::JsCast;
        let adapter = JsStorageAdapter::new(js_sys::Object::new().unchecked_into());
        for row in rows() {
            let original = JsStorageAdapter::migrate_sender_states(&row).unwrap();
            for escaped in [
                row.replace("senderKeyId", r"sender\u004beyId"),
                row.replace("iteration", r"iter\u0061tion"),
                row.replace("Buffer", r"Bu\u0066fer"),
            ] {
                assert!(legacy_sender_key::parse(&escaped).is_none());
                assert_eq!(
                    adapter
                        .migrate_legacy_sender_key(escaped.as_bytes())
                        .unwrap(),
                    original
                );
            }
            let read = |s: &str| {
                let actual = adapter.migrate_legacy_sender_key(s.as_bytes());
                let expected = JsStorageAdapter::migrate_sender_states(s);
                assert_eq!(
                    actual.map_err(|e| e.to_string()),
                    expected.map_err(|e| e.to_string())
                );
            };
            for end in 1..row.len() {
                read(&row[..end]);
            }
            for v in ["01", "-0", "1e2", "4294967296", "null", "[]", "1.5"] {
                read(&row.replace(":42,", &format!(":{v},")));
            }
            for v in [r"\ud800", r"\udfff", r"\ud800\udfff", "Other"] {
                read(&row.replace("Buffer", v));
            }
            read(&format!("{row} null"));
            read(&row.replace("[{", r#"[{"senderKeyId":0,"#));
        }
    }

    #[test]
    fn reads_its_own_rows_like_the_js_reader() {
        let [own, received] = rows();
        for row in [
            &own,
            &received,
            &own.replace(":7,", ":0,").replace(":42,", ":4294967295,"),
            &own.replace(',', " ,\n"),
            &"[]".to_string(),
        ] {
            let states = legacy_sender_key::parse(row).expect("own row");
            let expected = JsStorageAdapter::migrate_sender_states(row).unwrap();
            assert!(Some(encode_sender_states(states)) == expected, "{row}");
        }
    }

    #[test]
    fn leaves_damaged_and_unusual_rows_to_the_js_reader() {
        let [own, received] = rows();
        let seed = r#""data":"CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=""#;
        let public = own.split(r#""public":"#).nth(1).unwrap();
        let public = &public[..=public.find('}').unwrap()];
        let as_list = KEY
            .replace(r#"{"iteration":"#, "[")
            .replace(r#""seed":"#, "");
        for row in [
            own.replace(":7,", ":4294967296,"),
            own.replace(":42,", ":1.5,"),
            own.replace(":42,", ":-1,"),
            own.replace(":42,", ":null,"),
            own.replacen("Buffer", "Other", 1),
            own.replace(seed, r#""data":"""#),
            own.replace(seed, r#""data":"!!!!""#),
            own.replace(seed, r#""data":[9,9,9]"#),
            own.replace(public, r#"{"type":"Buffer","data":""}"#),
            own.replace(r#","senderMessageKeys":[]"#, ""),
            own.replace("[]", "[{}]"),
            own.replace("[]", "{}"),
            own.replace(
                "[]",
                &format!("[{}]", KEY.replace("AQEBAQEBAQE=", "AQEBAQE=")),
            ),
            own.replace("[]", &format!("[{}]", as_list.replace("}}", "}]"))),
            own.replace("[{", r#"[{"more":0,"#),
            own.replace(r#""iteration""#, r#""more":0,"iteration""#),
            own.replace(r#""public""#, r#""more":0,"public""#),
            own.replacen(r#""type""#, r#""more":0,"type""#, 1),
            own.replace("[{", r#"[{"senderKeyId":1,"#),
            own.replace("}]", "}"),
            format!("{own}]"),
            received.replace("},{", "}{"),
            received.replace(&KEY[..15], "{"),
        ] {
            assert!(row != own && row != received, "nothing changed: {row}");
            assert!(legacy_sender_key::parse(&row).is_none(), "{row}");
        }
    }

    fn record() -> SenderKeyRecord {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let signing = KeyPair::generate(&mut rng);
        let mut record = SenderKeyRecord::new_empty();
        record
            .add_sender_key_state(
                3,
                7,
                42,
                &[9u8; 32],
                signing.public_key,
                Some(signing.private_key),
            )
            .expect("valid state");
        record
    }

    #[test]
    fn writes_base64_buffer_payloads_that_the_js_reader_revives() {
        use base64::prelude::*;

        let bytes = legacy_sender_key::serialize(record()).expect("serialize");
        let states: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        let state = &states.as_array().expect("states")[0];
        let seed = &state["senderChainKey"]["seed"];
        assert_eq!(seed["type"], "Buffer");
        assert_eq!(
            BASE64_STANDARD
                .decode(seed["data"].as_str().expect("base64"))
                .expect("seed"),
            [9u8; 32]
        );
        assert_eq!(state["senderKeyId"], 7);
        assert_eq!(state["senderChainKey"]["iteration"], 42);
        assert!(
            state["senderMessageKeys"]
                .as_array()
                .expect("skipped keys")
                .is_empty()
        );
    }

    /// A sender key received from someone else has no private signing key, and
    /// the JS backend still wrote the field as an empty Buffer. Omitting it
    /// would make the row distinguishable from one that backend produced.
    #[test]
    fn keeps_an_empty_private_signing_key_rather_than_dropping_it() {
        let mut rng = rand::make_rng::<rand::rngs::StdRng>();
        let signing = KeyPair::generate(&mut rng);
        let mut record = SenderKeyRecord::new_empty();
        record
            .add_sender_key_state(3, 7, 42, &[9u8; 32], signing.public_key, None)
            .expect("state added");

        let bytes = legacy_sender_key::serialize(record).expect("serialize");
        let states: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(states[0]["senderSigningKey"]["private"]["type"], "Buffer");
        assert_eq!(states[0]["senderSigningKey"]["private"]["data"], "");
    }
}
