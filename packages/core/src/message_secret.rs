//! Message-secret ("addon") crypto: poll votes, encrypted reactions and
//! comments, event responses, secret-encrypted edits, and Meta AI bot
//! replies (`<enc type="msmsg">`).
//!
//! The pure functions below are vendored from whatsapp-rust `wacore`
//! (`wacore/src/secret_enc_addon.rs` and `wacore/src/bot_message.rs` at
//! `d1e0791fa3722f9d1664cefc4b0d51beef104aa0`, MIT, João Lucas). Only the
//! byte-level parts are copied so the bridge does not have to link all of
//! `wacore`. AES-256-GCM comes from `wacore-libsignal`, which the bridge
//! already depends on.
//!
//! ```text
//! addon key = HKDF-SHA256(salt = zeros[32], ikm = messageSecret,
//!                         info = stanzaId || originalSender || addonSender || useCase, L = 32)
//! addon AAD = stanzaId || 0x00 || addonSender   (Poll Vote, Event Response)
//!           = empty                             (everything else)
//!
//! bot secret = HKDF-SHA256(messageSecret, info = "Bot Message", L = 32)
//! bot key    = HKDF-SHA256(botSecret, info = msgId || targetSender || botJid, L = 32)
//! bot AAD    = msgId || 0x00 || botJid
//! ```
//!
//! Every function takes bytes and strings only. Looking up the parent message,
//! resolving LID/PN forms and decoding the protobuf are the caller's job.

use hkdf::Hkdf;
use js_sys::Uint8Array;
use sha2::Sha256;
use wacore_libsignal::crypto::{aes_256_gcm_decrypt, aes_256_gcm_encrypt};
use wasm_bindgen::prelude::*;

pub const GCM_IV_SIZE: usize = 12;
pub const GCM_TAG_SIZE: usize = 16;
pub const MESSAGE_SECRET_SIZE: usize = 32;
const BOT_MESSAGE_INFO: &[u8] = b"Bot Message";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AddonError {
    InvalidSecretSize(usize),
    InvalidIvSize(usize),
    PayloadTooShort(usize),
    UnknownUseCase(String),
    NoCandidates,
    MismatchedCandidates,
    EncryptionFailed,
    AuthenticationFailed,
}

impl core::fmt::Display for AddonError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::InvalidSecretSize(got) => write!(
                f,
                "invalid messageSecret size: expected {MESSAGE_SECRET_SIZE}, got {got}"
            ),
            Self::InvalidIvSize(got) => {
                write!(f, "invalid IV size: expected {GCM_IV_SIZE}, got {got}")
            }
            Self::PayloadTooShort(got) => write!(
                f,
                "encrypted payload too short: need at least {GCM_TAG_SIZE} bytes, got {got}"
            ),
            Self::UnknownUseCase(name) => write!(f, "unknown addon use case: {name}"),
            Self::NoCandidates => write!(f, "no JID candidates supplied"),
            Self::MismatchedCandidates => write!(f, "candidate lists differ in length"),
            Self::EncryptionFailed => write!(f, "AES-GCM encrypt failed"),
            Self::AuthenticationFailed => write!(f, "GCM tag verification failed"),
        }
    }
}

impl From<AddonError> for JsValue {
    fn from(err: AddonError) -> Self {
        js_sys::Error::new(&err.to_string()).into()
    }
}

/// `WAUseCaseSecret` modification types. `ReportToken` is deliberately absent:
/// its HKDF info uses a different field order and is not an addon cipher.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UseCase {
    PollVote,
    EncReaction,
    EncComment,
    EventResponse,
    EventEdit,
    PollEdit,
    PollAddOption,
    MessageEdit,
}

impl UseCase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PollVote => "Poll Vote",
            Self::EncReaction => "Enc Reaction",
            Self::EncComment => "Enc Comment",
            Self::EventResponse => "Event Response",
            Self::EventEdit => "Event Edit",
            Self::PollEdit => "Poll Edit",
            Self::PollAddOption => "Poll Add Option",
            Self::MessageEdit => "Message Edit",
        }
    }

    pub fn parse(name: &str) -> Result<Self, AddonError> {
        Ok(match name {
            "Poll Vote" => Self::PollVote,
            "Enc Reaction" => Self::EncReaction,
            "Enc Comment" => Self::EncComment,
            "Event Response" => Self::EventResponse,
            "Event Edit" => Self::EventEdit,
            "Poll Edit" => Self::PollEdit,
            "Poll Add Option" => Self::PollAddOption,
            "Message Edit" => Self::MessageEdit,
            other => return Err(AddonError::UnknownUseCase(other.to_string())),
        })
    }

    /// `WAWebAddonEncryption`: only poll votes and event responses bind
    /// `stanzaId \0 addonSender` as AAD.
    pub const fn binds_aad(self) -> bool {
        matches!(self, Self::PollVote | Self::EventResponse)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct AddonContext<'a> {
    /// The parent message id (poll, event, message being reacted to or edited).
    pub stanza_id: &'a str,
    /// User JID of the parent's author, no device.
    pub original_sender: &'a str,
    /// User JID of whoever produced the addon, no device.
    pub addon_sender: &'a str,
    pub use_case: UseCase,
}

#[derive(Debug, Clone, Copy)]
pub struct BotMessageContext<'a> {
    /// The bot reply's stanza id, or `<bot edit_target_id>` for edits.
    pub msg_id: &'a str,
    /// User JID of the target message's sender (normally us), no device.
    pub target_sender: &'a str,
    /// The bot's user JID, no device.
    pub bot_jid: &'a str,
}

fn hkdf_sha256_32(ikm: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(None, ikm)
        .expand(info, &mut out)
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    out
}

fn check_secret(secret: &[u8]) -> Result<(), AddonError> {
    if secret.len() != MESSAGE_SECRET_SIZE {
        return Err(AddonError::InvalidSecretSize(secret.len()));
    }
    Ok(())
}

fn check_envelope(iv: &[u8], payload: &[u8]) -> Result<[u8; GCM_IV_SIZE], AddonError> {
    let nonce: [u8; GCM_IV_SIZE] = iv
        .try_into()
        .map_err(|_| AddonError::InvalidIvSize(iv.len()))?;
    if payload.len() < GCM_TAG_SIZE {
        return Err(AddonError::PayloadTooShort(payload.len()));
    }
    Ok(nonce)
}

/// `WAUseCaseSecret.createUseCaseSecret`.
pub fn derive_use_case_key(
    message_secret: &[u8],
    ctx: &AddonContext<'_>,
) -> Result<[u8; 32], AddonError> {
    check_secret(message_secret)?;
    let use_case = ctx.use_case.as_str();
    let mut info = Vec::with_capacity(
        ctx.stanza_id.len() + ctx.original_sender.len() + ctx.addon_sender.len() + use_case.len(),
    );
    info.extend_from_slice(ctx.stanza_id.as_bytes());
    info.extend_from_slice(ctx.original_sender.as_bytes());
    info.extend_from_slice(ctx.addon_sender.as_bytes());
    info.extend_from_slice(use_case.as_bytes());
    Ok(hkdf_sha256_32(message_secret, &info))
}

pub fn addon_aad(ctx: &AddonContext<'_>) -> Vec<u8> {
    if !ctx.use_case.binds_aad() {
        return Vec::new();
    }
    let mut aad = Vec::with_capacity(ctx.stanza_id.len() + 1 + ctx.addon_sender.len());
    aad.extend_from_slice(ctx.stanza_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(ctx.addon_sender.as_bytes());
    aad
}

/// Seal `plaintext` (a raw protobuf, no padding). Returns `ciphertext || tag`.
pub fn encrypt_addon(
    plaintext: &[u8],
    message_secret: &[u8],
    iv: &[u8],
    ctx: &AddonContext<'_>,
) -> Result<Vec<u8>, AddonError> {
    let nonce: [u8; GCM_IV_SIZE] = iv
        .try_into()
        .map_err(|_| AddonError::InvalidIvSize(iv.len()))?;
    let key = derive_use_case_key(message_secret, ctx)?;
    let mut out = Vec::with_capacity(plaintext.len() + GCM_TAG_SIZE);
    aes_256_gcm_encrypt(&key, &nonce, &addon_aad(ctx), plaintext, &mut out)
        .map_err(|_| AddonError::EncryptionFailed)?;
    Ok(out)
}

/// `WAWebAddonEncryption.decryptAddOn` for one JID pair.
pub fn decrypt_addon(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    ctx: &AddonContext<'_>,
) -> Result<Vec<u8>, AddonError> {
    let nonce = check_envelope(iv, enc_payload)?;
    let key = derive_use_case_key(message_secret, ctx)?;
    let mut out = Vec::with_capacity(enc_payload.len() - GCM_TAG_SIZE);
    aes_256_gcm_decrypt(&key, &nonce, &addon_aad(ctx), enc_payload, &mut out)
        .map_err(|_| AddonError::AuthenticationFailed)?;
    Ok(out)
}

/// Try `(original, addon)` JID pairs in the order given and return the
/// plaintext with the index of the pair that authenticated. WA Web tries
/// LID/LID, PN/PN, then the stored forms; the caller builds that order.
pub fn decrypt_addon_with_candidates(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    stanza_id: &str,
    use_case: UseCase,
    candidates: &[(&str, &str)],
) -> Result<(Vec<u8>, usize), AddonError> {
    check_envelope(iv, enc_payload)?;
    check_secret(message_secret)?;
    if candidates.is_empty() {
        return Err(AddonError::NoCandidates);
    }
    for (index, (original_sender, addon_sender)) in candidates.iter().enumerate() {
        let ctx = AddonContext {
            stanza_id,
            original_sender,
            addon_sender,
            use_case,
        };
        if let Ok(plaintext) = decrypt_addon(enc_payload, iv, message_secret, &ctx) {
            return Ok((plaintext, index));
        }
    }
    Err(AddonError::AuthenticationFailed)
}

/// `WAWebBotMessageSecret.genBotMsgSecretFromMsgSecret`.
pub fn derive_bot_message_secret(message_secret: &[u8]) -> Result<[u8; 32], AddonError> {
    check_secret(message_secret)?;
    Ok(hkdf_sha256_32(message_secret, BOT_MESSAGE_INFO))
}

/// `WAWebBotMessageSecret.genBotDecryptionKey` applied to the bot secret.
pub fn derive_bot_message_key(
    message_secret: &[u8],
    ctx: &BotMessageContext<'_>,
) -> Result<[u8; 32], AddonError> {
    let bot_secret = derive_bot_message_secret(message_secret)?;
    let mut info =
        Vec::with_capacity(ctx.msg_id.len() + ctx.target_sender.len() + ctx.bot_jid.len());
    info.extend_from_slice(ctx.msg_id.as_bytes());
    info.extend_from_slice(ctx.target_sender.as_bytes());
    info.extend_from_slice(ctx.bot_jid.as_bytes());
    Ok(hkdf_sha256_32(&bot_secret, &info))
}

pub fn bot_message_aad(ctx: &BotMessageContext<'_>) -> Vec<u8> {
    let mut aad = Vec::with_capacity(ctx.msg_id.len() + 1 + ctx.bot_jid.len());
    aad.extend_from_slice(ctx.msg_id.as_bytes());
    aad.push(0);
    aad.extend_from_slice(ctx.bot_jid.as_bytes());
    aad
}

pub fn encrypt_bot_message(
    plaintext: &[u8],
    message_secret: &[u8],
    iv: &[u8],
    ctx: &BotMessageContext<'_>,
) -> Result<Vec<u8>, AddonError> {
    let nonce: [u8; GCM_IV_SIZE] = iv
        .try_into()
        .map_err(|_| AddonError::InvalidIvSize(iv.len()))?;
    let key = derive_bot_message_key(message_secret, ctx)?;
    let mut out = Vec::with_capacity(plaintext.len() + GCM_TAG_SIZE);
    aes_256_gcm_encrypt(&key, &nonce, &bot_message_aad(ctx), plaintext, &mut out)
        .map_err(|_| AddonError::EncryptionFailed)?;
    Ok(out)
}

/// Open a `MessageSecretMessage` from `<enc type="msmsg">`. The plaintext is a
/// `Message` protobuf without PKCS7 padding.
pub fn decrypt_bot_message(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    ctx: &BotMessageContext<'_>,
) -> Result<Vec<u8>, AddonError> {
    let nonce = check_envelope(iv, enc_payload)?;
    let key = derive_bot_message_key(message_secret, ctx)?;
    let mut out = Vec::with_capacity(enc_payload.len() - GCM_TAG_SIZE);
    aes_256_gcm_decrypt(&key, &nonce, &bot_message_aad(ctx), enc_payload, &mut out)
        .map_err(|_| AddonError::AuthenticationFailed)?;
    Ok(out)
}

/// Try bot contexts in the order given (stanza id vs edit target id, PN vs LID
/// target sender) and return the plaintext with the winning index.
pub fn decrypt_bot_message_with_candidates(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    candidates: &[BotMessageContext<'_>],
) -> Result<(Vec<u8>, usize), AddonError> {
    check_envelope(iv, enc_payload)?;
    check_secret(message_secret)?;
    if candidates.is_empty() {
        return Err(AddonError::NoCandidates);
    }
    for (index, ctx) in candidates.iter().enumerate() {
        if let Ok(plaintext) = decrypt_bot_message(enc_payload, iv, message_secret, ctx) {
            return Ok((plaintext, index));
        }
    }
    Err(AddonError::AuthenticationFailed)
}

// ---------------------------------------------------------------------------
// WASM surface
// ---------------------------------------------------------------------------

fn to_uint8array(bytes: &[u8]) -> Uint8Array {
    let arr = Uint8Array::new_with_length(bytes.len() as u32);
    arr.copy_from(bytes);
    arr
}

/// Plaintext plus the index of the candidate that authenticated.
#[wasm_bindgen]
pub struct MessageSecretDecryptResult {
    plaintext: Vec<u8>,
    index: u32,
}

#[wasm_bindgen]
impl MessageSecretDecryptResult {
    #[wasm_bindgen(getter)]
    pub fn plaintext(&self) -> Uint8Array {
        to_uint8array(&self.plaintext)
    }

    #[wasm_bindgen(getter)]
    pub fn index(&self) -> u32 {
        self.index
    }
}

/// Derive the 32-byte addon key. `useCase` is the WA literal, e.g. `"Poll Vote"`.
#[wasm_bindgen(js_name = deriveAddonKey)]
pub fn derive_addon_key_js(
    message_secret: &[u8],
    stanza_id: &str,
    original_sender: &str,
    addon_sender: &str,
    use_case: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = AddonContext {
        stanza_id,
        original_sender,
        addon_sender,
        use_case: UseCase::parse(use_case)?,
    };
    Ok(to_uint8array(&derive_use_case_key(message_secret, &ctx)?))
}

/// Seal an addon payload with a caller-supplied 12-byte IV. Returns `ciphertext || tag`.
#[wasm_bindgen(js_name = encryptAddon)]
pub fn encrypt_addon_js(
    plaintext: &[u8],
    message_secret: &[u8],
    iv: &[u8],
    stanza_id: &str,
    original_sender: &str,
    addon_sender: &str,
    use_case: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = AddonContext {
        stanza_id,
        original_sender,
        addon_sender,
        use_case: UseCase::parse(use_case)?,
    };
    Ok(to_uint8array(&encrypt_addon(
        plaintext,
        message_secret,
        iv,
        &ctx,
    )?))
}

/// Open an addon payload for one JID pair.
#[wasm_bindgen(js_name = decryptAddon)]
pub fn decrypt_addon_js(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    stanza_id: &str,
    original_sender: &str,
    addon_sender: &str,
    use_case: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = AddonContext {
        stanza_id,
        original_sender,
        addon_sender,
        use_case: UseCase::parse(use_case)?,
    };
    Ok(to_uint8array(&decrypt_addon(
        enc_payload,
        iv,
        message_secret,
        &ctx,
    )?))
}

/// Try `(originalSenders[i], addonSenders[i])` in order; first GCM success wins.
#[wasm_bindgen(js_name = decryptAddonWithCandidates)]
pub fn decrypt_addon_with_candidates_js(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    stanza_id: &str,
    use_case: &str,
    original_senders: Vec<String>,
    addon_senders: Vec<String>,
) -> Result<MessageSecretDecryptResult, JsValue> {
    if original_senders.len() != addon_senders.len() {
        return Err(AddonError::MismatchedCandidates.into());
    }
    let pairs: Vec<(&str, &str)> = original_senders
        .iter()
        .zip(addon_senders.iter())
        .map(|(o, a)| (o.as_str(), a.as_str()))
        .collect();
    let (plaintext, index) = decrypt_addon_with_candidates(
        enc_payload,
        iv,
        message_secret,
        stanza_id,
        UseCase::parse(use_case)?,
        &pairs,
    )?;
    Ok(MessageSecretDecryptResult {
        plaintext,
        index: index as u32,
    })
}

/// `HKDF(messageSecret, "Bot Message")`: the secret a bot device receives as
/// `messageContextInfo.botMessageSecret`.
#[wasm_bindgen(js_name = deriveBotMessageSecret)]
pub fn derive_bot_message_secret_js(message_secret: &[u8]) -> Result<Uint8Array, JsValue> {
    Ok(to_uint8array(&derive_bot_message_secret(message_secret)?))
}

/// Second-step bot key: `HKDF(botSecret, msgId || targetSender || botJid)`.
#[wasm_bindgen(js_name = deriveBotMessageKey)]
pub fn derive_bot_message_key_js(
    message_secret: &[u8],
    msg_id: &str,
    target_sender: &str,
    bot_jid: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = BotMessageContext {
        msg_id,
        target_sender,
        bot_jid,
    };
    Ok(to_uint8array(&derive_bot_message_key(
        message_secret,
        &ctx,
    )?))
}

#[wasm_bindgen(js_name = encryptBotMessage)]
pub fn encrypt_bot_message_js(
    plaintext: &[u8],
    message_secret: &[u8],
    iv: &[u8],
    msg_id: &str,
    target_sender: &str,
    bot_jid: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = BotMessageContext {
        msg_id,
        target_sender,
        bot_jid,
    };
    Ok(to_uint8array(&encrypt_bot_message(
        plaintext,
        message_secret,
        iv,
        &ctx,
    )?))
}

#[wasm_bindgen(js_name = decryptBotMessage)]
pub fn decrypt_bot_message_js(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    msg_id: &str,
    target_sender: &str,
    bot_jid: &str,
) -> Result<Uint8Array, JsValue> {
    let ctx = BotMessageContext {
        msg_id,
        target_sender,
        bot_jid,
    };
    Ok(to_uint8array(&decrypt_bot_message(
        enc_payload,
        iv,
        message_secret,
        &ctx,
    )?))
}

/// Try `(msgIds[i], targetSenders[i], botJids[i])` in order; first GCM success wins.
#[wasm_bindgen(js_name = decryptBotMessageWithCandidates)]
pub fn decrypt_bot_message_with_candidates_js(
    enc_payload: &[u8],
    iv: &[u8],
    message_secret: &[u8],
    msg_ids: Vec<String>,
    target_senders: Vec<String>,
    bot_jids: Vec<String>,
) -> Result<MessageSecretDecryptResult, JsValue> {
    if msg_ids.len() != target_senders.len() || msg_ids.len() != bot_jids.len() {
        return Err(AddonError::MismatchedCandidates.into());
    }
    let contexts: Vec<BotMessageContext<'_>> = msg_ids
        .iter()
        .zip(target_senders.iter())
        .zip(bot_jids.iter())
        .map(|((msg_id, target_sender), bot_jid)| BotMessageContext {
            msg_id,
            target_sender,
            bot_jid,
        })
        .collect();
    let (plaintext, index) =
        decrypt_bot_message_with_candidates(enc_payload, iv, message_secret, &contexts)?;
    Ok(MessageSecretDecryptResult {
        plaintext,
        index: index as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use wasm_bindgen_test::wasm_bindgen_test;

    const KAT_JSON: &str = include_str!("../test/fixtures/message-secret-kat.json");

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AddonVector {
        name: String,
        use_case: String,
        stanza_id: String,
        original_sender: String,
        addon_sender: String,
        secret: String,
        iv: String,
        plaintext: String,
        key: String,
        aad: String,
        ciphertext: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BotVector {
        name: String,
        msg_id: String,
        target_sender: String,
        bot_jid: String,
        secret: String,
        bot_secret: String,
        iv: String,
        plaintext: String,
        key: String,
        aad: String,
        ciphertext: String,
    }

    #[derive(Deserialize)]
    struct Kat {
        addon: Vec<AddonVector>,
        bot: Vec<BotVector>,
    }

    fn kat() -> Kat {
        serde_json::from_str(KAT_JSON).expect("KAT fixture parses")
    }

    fn unhex(s: &str) -> Vec<u8> {
        assert!(s.len().is_multiple_of(2));
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
            .collect()
    }

    fn ctx(v: &AddonVector) -> AddonContext<'_> {
        AddonContext {
            stanza_id: &v.stanza_id,
            original_sender: &v.original_sender,
            addon_sender: &v.addon_sender,
            use_case: UseCase::parse(&v.use_case).unwrap(),
        }
    }

    #[wasm_bindgen_test]
    fn use_case_literals_match_wa_web() {
        for uc in [
            UseCase::PollVote,
            UseCase::EncReaction,
            UseCase::EncComment,
            UseCase::EventResponse,
            UseCase::EventEdit,
            UseCase::PollEdit,
            UseCase::PollAddOption,
            UseCase::MessageEdit,
        ] {
            assert_eq!(UseCase::parse(uc.as_str()).unwrap(), uc);
        }
        assert!(UseCase::parse("Report Token").is_err());
        assert!(UseCase::PollVote.binds_aad());
        assert!(UseCase::EventResponse.binds_aad());
        assert!(!UseCase::MessageEdit.binds_aad());
        assert!(!UseCase::EncReaction.binds_aad());
    }

    #[wasm_bindgen_test]
    fn addon_known_answer_vectors() {
        let kat = kat();
        assert!(!kat.addon.is_empty());
        for v in &kat.addon {
            let secret = unhex(&v.secret);
            let iv = unhex(&v.iv);
            let c = ctx(v);
            assert_eq!(
                derive_use_case_key(&secret, &c).unwrap().to_vec(),
                unhex(&v.key),
                "{}: key",
                v.name
            );
            assert_eq!(addon_aad(&c), unhex(&v.aad), "{}: aad", v.name);
            assert_eq!(
                encrypt_addon(&unhex(&v.plaintext), &secret, &iv, &c).unwrap(),
                unhex(&v.ciphertext),
                "{}: ciphertext",
                v.name
            );
            assert_eq!(
                decrypt_addon(&unhex(&v.ciphertext), &iv, &secret, &c).unwrap(),
                unhex(&v.plaintext),
                "{}: plaintext",
                v.name
            );
        }
    }

    #[wasm_bindgen_test]
    fn bot_known_answer_vectors() {
        let kat = kat();
        assert!(!kat.bot.is_empty());
        for v in &kat.bot {
            let secret = unhex(&v.secret);
            let iv = unhex(&v.iv);
            let c = BotMessageContext {
                msg_id: &v.msg_id,
                target_sender: &v.target_sender,
                bot_jid: &v.bot_jid,
            };
            assert_eq!(
                derive_bot_message_secret(&secret).unwrap().to_vec(),
                unhex(&v.bot_secret),
                "{}: bot secret",
                v.name
            );
            assert_eq!(
                derive_bot_message_key(&secret, &c).unwrap().to_vec(),
                unhex(&v.key),
                "{}: key",
                v.name
            );
            assert_eq!(bot_message_aad(&c), unhex(&v.aad), "{}: aad", v.name);
            assert_eq!(
                encrypt_bot_message(&unhex(&v.plaintext), &secret, &iv, &c).unwrap(),
                unhex(&v.ciphertext),
                "{}: ciphertext",
                v.name
            );
            assert_eq!(
                decrypt_bot_message(&unhex(&v.ciphertext), &iv, &secret, &c).unwrap(),
                unhex(&v.plaintext),
                "{}: plaintext",
                v.name
            );
        }
    }

    #[wasm_bindgen_test]
    fn candidates_return_first_authenticating_pair() {
        let kat = kat();
        let v = kat.addon.iter().find(|v| v.name == "poll-vote-pn").unwrap();
        let pairs = [
            ("100000000000001@lid", "100000000000002@lid"),
            (v.original_sender.as_str(), v.addon_sender.as_str()),
            (v.original_sender.as_str(), v.addon_sender.as_str()),
        ];
        let (plaintext, index) = decrypt_addon_with_candidates(
            &unhex(&v.ciphertext),
            &unhex(&v.iv),
            &unhex(&v.secret),
            &v.stanza_id,
            UseCase::PollVote,
            &pairs,
        )
        .unwrap();
        assert_eq!(index, 1);
        assert_eq!(plaintext, unhex(&v.plaintext));
    }

    #[wasm_bindgen_test]
    fn candidates_fail_when_no_pair_matches() {
        let kat = kat();
        let v = &kat.addon[0];
        let err = decrypt_addon_with_candidates(
            &unhex(&v.ciphertext),
            &unhex(&v.iv),
            &unhex(&v.secret),
            &v.stanza_id,
            UseCase::parse(&v.use_case).unwrap(),
            &[("a@lid", "b@lid")],
        )
        .unwrap_err();
        assert_eq!(err, AddonError::AuthenticationFailed);
        assert_eq!(
            decrypt_addon_with_candidates(
                &unhex(&v.ciphertext),
                &unhex(&v.iv),
                &unhex(&v.secret),
                &v.stanza_id,
                UseCase::PollVote,
                &[],
            )
            .unwrap_err(),
            AddonError::NoCandidates
        );
    }

    #[wasm_bindgen_test]
    fn wrong_secret_and_wrong_aad_fail() {
        let kat = kat();
        let v = &kat.addon[0];
        let mut secret = unhex(&v.secret);
        secret[0] ^= 1;
        assert_eq!(
            decrypt_addon(&unhex(&v.ciphertext), &unhex(&v.iv), &secret, &ctx(v)).unwrap_err(),
            AddonError::AuthenticationFailed
        );
        // Poll votes bind the voter into the AAD as well as the key.
        let mut other = ctx(v);
        other.addon_sender = "100000000000003@lid";
        assert!(
            decrypt_addon(
                &unhex(&v.ciphertext),
                &unhex(&v.iv),
                &unhex(&v.secret),
                &other
            )
            .is_err()
        );
    }

    #[wasm_bindgen_test]
    fn envelope_validation() {
        let secret = [7u8; 32];
        let c = AddonContext {
            stanza_id: "id",
            original_sender: "a@lid",
            addon_sender: "b@lid",
            use_case: UseCase::MessageEdit,
        };
        assert_eq!(
            decrypt_addon(&[0u8; 32], &[0u8; 8], &secret, &c).unwrap_err(),
            AddonError::InvalidIvSize(8)
        );
        assert_eq!(
            decrypt_addon(&[0u8; 15], &[0u8; 12], &secret, &c).unwrap_err(),
            AddonError::PayloadTooShort(15)
        );
        assert_eq!(
            decrypt_addon(&[0u8; 32], &[0u8; 12], &[0u8; 16], &c).unwrap_err(),
            AddonError::InvalidSecretSize(16)
        );
    }

    #[wasm_bindgen_test]
    fn bot_candidates_try_edit_target_id() {
        let kat = kat();
        let v = &kat.bot[0];
        let contexts = [
            BotMessageContext {
                msg_id: "SOME_OTHER_ID",
                target_sender: &v.target_sender,
                bot_jid: &v.bot_jid,
            },
            BotMessageContext {
                msg_id: &v.msg_id,
                target_sender: &v.target_sender,
                bot_jid: &v.bot_jid,
            },
        ];
        let (plaintext, index) = decrypt_bot_message_with_candidates(
            &unhex(&v.ciphertext),
            &unhex(&v.iv),
            &unhex(&v.secret),
            &contexts,
        )
        .unwrap();
        assert_eq!(index, 1);
        assert_eq!(plaintext, unhex(&v.plaintext));
    }
}
