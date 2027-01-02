//! `VoipHost` (a JS object) as a whatsapp-rust `DirectCallHost` and `MediaBackendHost`.

use std::sync::{Arc, Weak};

use async_trait::async_trait;
use wacore::message_processing::EncType;
use wacore::runtime::Runtime;
use wacore::stanza::call::OfferDeviceKey;
use wacore::types::byte_roles::{DeviceIdentityBytes, TcToken};
use wacore::voip_control::registry::CallRegistry;
use wacore::voip_control::transport::{RelayEndpointParams, RelayTransportFactory};
use wacore_binary::{Jid, Node, OwnedNodeRef};
use wasm_bindgen::JsValue;
use whatsapp_rust::CallError;
use whatsapp_rust::voip::direct::{
    self, CallAckFuture, CallerUsername, DeviceKeyPolicy, DirectCallHost, DirectCallKeys,
    DirectCallState, GroupCallHost, IdentityLearning,
};
use whatsapp_rust::voip_control::wacore_backend::{MediaBackendHost, WacoreVoipMediaBackend};

use crate::js;
use crate::opus::OpusCodecs;
use crate::relay::JsRelayFactory;
use crate::runtime::JsRuntime;

pub struct JsHost {
    host: JsValue,
    runtime: Arc<dyn Runtime>,
    state: DirectCallState,
    /// This host, for futures that outlive the `&self` borrow (ack waiters).
    me: Weak<JsHost>,
}

impl JsHost {
    pub fn new(host: JsValue) -> Arc<Self> {
        let runtime: Arc<dyn Runtime> = Arc::new(JsRuntime);
        Arc::new_cyclic(|weak: &Weak<JsHost>| {
            let media_host: Weak<dyn MediaBackendHost> = weak.clone();
            let backend = WacoreVoipMediaBackend::with_host(runtime.clone(), media_host)
                .with_audio_codec_factory(OpusCodecs);
            let registry = Arc::new(CallRegistry::with_backend(Arc::new(backend)));
            JsHost {
                host,
                runtime,
                state: DirectCallState::new(registry),
                me: weak.clone(),
            }
        })
    }

    fn jid_from(value: JsValue) -> Option<Jid> {
        value.as_string().and_then(|text| text.parse().ok())
    }

    fn jids_from(value: &JsValue) -> Vec<Jid> {
        js_sys::Array::from(value)
            .iter()
            .filter_map(Self::jid_from)
            .collect()
    }

    fn jids_to_js(jids: &[Jid]) -> JsValue {
        jids.iter()
            .map(|jid| JsValue::from(jid.to_string()))
            .collect::<js_sys::Array>()
            .into()
    }

    /// Parses `HostCallKeys` returned by `prepareKeys` or `encryptForDevices`.
    fn call_keys(value: &JsValue, method: &str) -> Result<DirectCallKeys, CallError> {
        let mut device_keys = Vec::new();
        let entries = js_sys::Array::from(&js::get(value, "deviceKeys"));
        for entry in entries.iter() {
            let device_jid = Self::jid_from(js::get(&entry, "jid"))
                .ok_or_else(|| setup(format!("{method} returned a bad device jid")))?;
            let ciphertext = js::to_bytes(&js::get(&entry, "ciphertext"))
                .ok_or_else(|| setup(format!("{method} returned no ciphertext")))?;
            let enc_type = js::get(&entry, "type")
                .as_string()
                .filter(|kind| kind == "pkmsg" || kind == "msg")
                .ok_or_else(|| setup(format!("{method} returned a bad key type")))?;
            device_keys.push(OfferDeviceKey {
                device_jid,
                ciphertext,
                enc_type,
            });
        }
        if device_keys.is_empty() {
            return Err(CallError::NoDevices);
        }
        Ok(DirectCallKeys {
            device_keys,
            ring_devices: Self::jids_from(&js::get(value, "ringDevices")),
            device_identity: js::to_bytes(&js::get(value, "deviceIdentity"))
                .map(DeviceIdentityBytes::from_vec),
        })
    }
}

fn setup(error: String) -> CallError {
    CallError::Setup(error)
}

pub fn encode_node(node: &Node) -> Result<Vec<u8>, CallError> {
    wacore_binary::marshal::marshal(node).map_err(|error| CallError::Setup(error.to_string()))
}

pub fn decode_node(bytes: &[u8]) -> Result<OwnedNodeRef, String> {
    let unpacked = wacore_binary::util::unpack(bytes).map_err(|error| error.to_string())?;
    OwnedNodeRef::new(unpacked.into_owned()).map_err(|error| error.to_string())
}

#[async_trait(?Send)]
impl DirectCallHost for JsHost {
    fn call_state(&self) -> &DirectCallState {
        &self.state
    }

    fn runtime(&self) -> Arc<dyn Runtime> {
        self.runtime.clone()
    }

    fn own_lid(&self) -> Option<Jid> {
        js::call(&self.host, "ownLid", &[])
            .ok()
            .and_then(Self::jid_from)
    }

    fn own_pn(&self) -> Option<Jid> {
        js::call(&self.host, "ownPn", &[])
            .ok()
            .and_then(Self::jid_from)
    }

    async fn namespace_alias(&self, peer: &Jid) -> Option<Jid> {
        js::call_async(&self.host, "namespaceAlias", &[peer.to_string().into()])
            .await
            .ok()
            .and_then(Self::jid_from)
    }

    async fn learn_identity(
        &self,
        lid: &Jid,
        pn: &Jid,
        learning: IdentityLearning,
        username: CallerUsername,
    ) -> Result<(), CallError> {
        js::call_async(
            &self.host,
            "learnIdentity",
            &[
                lid.to_string().into(),
                pn.to_string().into(),
                matches!(learning, IdentityLearning::CacheOnly).into(),
                matches!(username, CallerUsername::Present).into(),
            ],
        )
        .await
        .map(drop)
        .map_err(setup)
    }

    fn is_connected(&self) -> bool {
        js::call(&self.host, "isConnected", &[])
            .ok()
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
    }

    fn generate_request_id(&self) -> String {
        js::call(&self.host, "generateRequestId", &[])
            .ok()
            .and_then(|value| value.as_string())
            .unwrap_or_default()
    }

    async fn resolve_peer(&self, peer: &Jid) -> Result<Jid, CallError> {
        let value = js::call_async(&self.host, "resolvePeer", &[peer.to_string().into()])
            .await
            .map_err(setup)?;
        Self::jid_from(value).ok_or(CallError::Media(
            "no known LID for the PN callee; cannot derive media keys",
        ))
    }

    async fn prepare_keys(
        &self,
        peer: &Jid,
        plaintext: &[u8],
    ) -> Result<DirectCallKeys, CallError> {
        let value = js::call_async(
            &self.host,
            "prepareKeys",
            &[peer.to_string().into(), js::bytes(plaintext)],
        )
        .await
        .map_err(setup)?;
        Self::call_keys(&value, "prepareKeys")
    }

    async fn decrypt(
        &self,
        peer: &Jid,
        enc_type: EncType,
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, CallError> {
        let kind = match enc_type {
            EncType::PreKeyMessage => "pkmsg",
            EncType::Message => "msg",
            _ => return Err(CallError::Decrypt("unsupported call key type".into())),
        };
        let value = js::call_async(
            &self.host,
            "decrypt",
            &[peer.to_string().into(), kind.into(), js::bytes(ciphertext)],
        )
        .await
        .map_err(CallError::Decrypt)?;
        js::to_bytes(&value).ok_or_else(|| CallError::Decrypt("decrypt returned no bytes".into()))
    }

    async fn read_token(&self, peer: &Jid) -> Result<Option<TcToken>, CallError> {
        let value = js::call_async(&self.host, "readToken", &[peer.to_string().into()])
            .await
            .map_err(setup)?;
        Ok(js::to_bytes(&value).map(TcToken::from_vec))
    }

    async fn issue_token(&self, peer: &Jid) {
        let _ = js::call_async(&self.host, "issueToken", &[peer.to_string().into()]).await;
    }

    async fn send_node(&self, mut node: Node) -> Result<(), CallError> {
        crate::voice_chat::silence_voice_chat_start(&mut node);
        let bytes = encode_node(&node)?;
        js::call_async(&self.host, "sendNode", &[js::bytes(&bytes)])
            .await
            .map(drop)
            .map_err(CallError::Connect)
    }

    fn watch_ack(&self, id: &str) -> Result<CallAckFuture, CallError> {
        let waiter = js::call(&self.host, "watchAck", &[id.into()]).map_err(CallError::Response)?;
        let promise = js::get(&waiter, "promise");
        let cancel = js::get(&waiter, "cancel");
        struct Cancel(JsValue);
        impl Drop for Cancel {
            fn drop(&mut self) {
                if let Some(function) = wasm_bindgen::JsCast::dyn_ref::<js_sys::Function>(&self.0) {
                    let _ = function.call0(&JsValue::UNDEFINED);
                }
            }
        }
        let guard = Cancel(cancel);
        let me = self.me.clone();
        Ok(Box::pin(async move {
            let _guard = guard;
            let value = js::await_value(promise)
                .await
                .map_err(CallError::Response)?;
            let bytes = js::to_bytes(&value)
                .ok_or_else(|| CallError::Response("ack waiter resolved without bytes".into()))?;
            let node = decode_node(&bytes).map_err(CallError::Response)?;
            // A call-link join ack names the call its admission controls belong to; bind it
            // before the waiting task wakes.
            if let Some(host) = me.upgrade() {
                direct::observe_response(&*host, node.get());
            }
            Ok(node.to_owned_node())
        }))
    }

    fn as_group_host(&self) -> Option<&dyn GroupCallHost> {
        Some(self)
    }
}

#[async_trait(?Send)]
impl GroupCallHost for JsHost {
    async fn user_devices(&self, users: &[Jid]) -> Result<Vec<Jid>, CallError> {
        let value = js::call_async(&self.host, "userDevices", &[Self::jids_to_js(users)])
            .await
            .map_err(setup)?;
        Ok(Self::jids_from(&value))
    }

    async fn group_participants(&self, group: &Jid) -> Result<Vec<Jid>, CallError> {
        let value = js::call_async(&self.host, "groupParticipants", &[group.to_string().into()])
            .await
            .map_err(setup)?;
        Ok(Self::jids_from(&value))
    }

    async fn voice_chat_participants(&self, group: &Jid) -> Result<Vec<Jid>, CallError> {
        let value = js::call_async(
            &self.host,
            "groupParticipants",
            &[group.to_string().into(), JsValue::TRUE],
        )
        .await
        .map_err(setup)?;
        // Dropping a malformed member would compute a hash for the wrong roster.
        js_sys::Array::from(&value)
            .iter()
            .map(|member| {
                Self::jid_from(member)
                    .ok_or_else(|| CallError::Setup("invalid group member".into()))
            })
            .collect()
    }

    async fn encrypt_for_devices(
        &self,
        devices: &[Jid],
        plaintext: &[u8],
        policy: DeviceKeyPolicy,
    ) -> Result<DirectCallKeys, CallError> {
        let policy = match policy {
            DeviceKeyPolicy::RequireAll => "requireAll",
            _ => "skipUnverifiablePrekeys",
        };
        let value = js::call_async(
            &self.host,
            "encryptForDevices",
            &[
                Self::jids_to_js(devices),
                js::bytes(plaintext),
                policy.into(),
            ],
        )
        .await
        .map_err(setup)?;
        Self::call_keys(&value, "encryptForDevices")
    }
}

#[async_trait(?Send)]
impl MediaBackendHost for JsHost {
    fn is_connected(&self) -> bool {
        DirectCallHost::is_connected(self)
    }

    fn call_registry(&self) -> Arc<CallRegistry> {
        self.state.registry().clone()
    }

    async fn relay_transport_factory(
        &self,
        relay: &RelayEndpointParams,
    ) -> Result<Arc<dyn RelayTransportFactory>, CallError> {
        let dial = js::method(&self.host, "dialRelay").map_err(setup)?;
        Ok(Arc::new(JsRelayFactory::new(dial, relay.clone())))
    }

    async fn terminate_after_media_loss(&self, call_id: &str, peer: &Jid, call_creator: &Jid) {
        whatsapp_rust::voip::facade::send_answer_terminate(self, call_id, peer, call_creator).await;
    }
}
