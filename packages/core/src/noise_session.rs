use hkdf::Hkdf;
use js_sys::Uint8Array;
use sha2::Sha256;
use wacore_binary::consts::NOISE_PATTERN_XX as NOISE_MODE;
use wacore_binary::marshal::marshal_ref;
use wacore_noise::framing::{FRAME_MAX_SIZE, FrameDecoder, encode_frame_into};
use wacore_noise::{NoiseCipher, NoiseError, NoiseHandshake, build_edge_routing_preintro};
use wasm_bindgen::prelude::*;

use crate::binary::{EncodingNode, decode_node, js_to_node_ref};

const GCM_TAG_LEN: usize = 16;

/// NoiseSession implements the Noise_XX_25519_AESGCM_SHA256 protocol pattern
/// with combined binary encoding/decoding operations for reduced WASM boundary crossings.
#[wasm_bindgen]
pub struct NoiseSession {
    handshake: Option<NoiseHandshake>,
    enc_cipher: Option<NoiseCipher>,
    dec_cipher: Option<NoiseCipher>,
    read_counter: u32,
    write_counter: u32,
    is_finished: bool,
    intro_header: Option<Vec<u8>>,
    frame_decoder: FrameDecoder,
    encode_scratch: Vec<u8>,
}

#[wasm_bindgen]
impl NoiseSession {
    #[wasm_bindgen(constructor)]
    pub fn new(
        public_key: &[u8],
        noise_header: &[u8],
        routing_info: Option<Vec<u8>>,
    ) -> Result<NoiseSession, JsValue> {
        let mut handshake = NoiseHandshake::new(NOISE_MODE, noise_header)
            .map_err(|e| JsValue::from_str(&format!("NoiseHandshake init failed: {}", e)))?;

        handshake.authenticate(public_key);

        let mut intro_header = routing_info
            .as_deref()
            .and_then(|info| build_edge_routing_preintro(info).ok())
            .unwrap_or_default();
        intro_header.extend_from_slice(noise_header);

        Ok(NoiseSession {
            handshake: Some(handshake),
            enc_cipher: None,
            dec_cipher: None,
            read_counter: 0,
            write_counter: 0,
            is_finished: false,
            intro_header: Some(intro_header),
            frame_decoder: FrameDecoder::new(),
            encode_scratch: Vec::with_capacity(4096),
        })
    }

    /// Updates the session hash with the given data (no-op after handshake).
    pub fn authenticate(&mut self, data: &[u8]) {
        if let Some(ref mut handshake) = self.handshake {
            handshake.authenticate(data);
        }
    }

    #[inline]
    fn encrypt_vec(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, JsValue> {
        if self.is_finished {
            let cipher = self
                .enc_cipher
                .as_ref()
                .ok_or_else(|| JsValue::from_str("Encryption cipher not initialized"))?;
            let counter = self.write_counter;
            self.write_counter = counter
                .checked_add(1)
                .ok_or_else(|| JsValue::from_str("Noise write counter exhausted"))?;
            cipher
                .encrypt_with_counter(counter, plaintext)
                .map_err(|e| JsValue::from_str(&format!("Encryption failed: {}", e)))
        } else {
            self.handshake
                .as_mut()
                .ok_or_else(|| JsValue::from_str("Handshake not initialized"))?
                .encrypt(plaintext)
                .map_err(|e| JsValue::from_str(&format!("Encryption failed: {}", e)))
        }
    }

    /// Refuses a frame that is too large before it takes a nonce or the connection
    /// header, so that the other side can still read the next frame.
    fn check_frame_size(&self, data_len: usize) -> Result<(), JsValue> {
        let got = data_len + if self.is_finished { GCM_TAG_LEN } else { 0 };
        if got >= FRAME_MAX_SIZE {
            let error = NoiseError::FrameTooLarge {
                max: FRAME_MAX_SIZE,
                got,
            };
            return Err(JsValue::from_str(&format!(
                "Frame encoding failed: {}",
                error
            )));
        }
        Ok(())
    }

    #[inline]
    fn decrypt_vec(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, JsValue> {
        if self.is_finished {
            let cipher = self
                .dec_cipher
                .as_ref()
                .ok_or_else(|| JsValue::from_str("Decryption cipher not initialized"))?;
            let counter = self.read_counter;
            self.read_counter = counter
                .checked_add(1)
                .ok_or_else(|| JsValue::from_str("Noise read counter exhausted"))?;
            let mut buf = ciphertext.to_vec();
            cipher
                .decrypt_in_place_with_counter(counter, &mut buf)
                .map_err(|e| JsValue::from_str(&format!("Decryption failed: {}", e)))?;
            Ok(buf)
        } else {
            self.handshake
                .as_mut()
                .ok_or_else(|| JsValue::from_str("Handshake not initialized"))?
                .decrypt(ciphertext)
                .map_err(|e| JsValue::from_str(&format!("Decryption failed: {}", e)))
        }
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Uint8Array, JsValue> {
        let ciphertext = self.encrypt_vec(plaintext)?;
        let result = Uint8Array::new_with_length(ciphertext.len() as u32);
        result.copy_from(&ciphertext);
        Ok(result)
    }

    pub fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Uint8Array, JsValue> {
        let plaintext = self.decrypt_vec(ciphertext)?;
        let result = Uint8Array::new_with_length(plaintext.len() as u32);
        result.copy_from(&plaintext);
        Ok(result)
    }

    #[wasm_bindgen(js_name = mixIntoKey)]
    pub fn mix_into_key(&mut self, data: &[u8]) -> Result<(), JsValue> {
        let handshake = self
            .handshake
            .as_mut()
            .ok_or_else(|| JsValue::from_str("NoiseHandshake not initialized"))?;
        handshake
            .mix_into_key(data)
            .map_err(|e| JsValue::from_str(&format!("mixIntoKey failed: {}", e)))?;
        Ok(())
    }

    #[wasm_bindgen(js_name = finishInit)]
    pub fn finish_init(&mut self) -> Result<(), JsValue> {
        let handshake = self
            .handshake
            .take()
            .ok_or_else(|| JsValue::from_str("NoiseHandshake not initialized"))?;

        let (write_cipher, read_cipher) = handshake
            .finish()
            .map_err(|e| JsValue::from_str(&format!("finishInit failed: {}", e)))?;

        self.enc_cipher = Some(write_cipher);
        self.dec_cipher = Some(read_cipher);
        self.read_counter = 0;
        self.write_counter = 0;
        self.is_finished = true;
        Ok(())
    }

    /// Ends the handshake like `finishInit`, but gives the transport keys to the caller,
    /// who then encrypts and decrypts the frames. The session keeps no keys, so it can
    /// never use a nonce again.
    ///
    /// Returns the write key (32 bytes), the read key (32 bytes) and the connection
    /// header, which is empty when it was already sent.
    ///
    /// Fails while the session holds received bytes, because it could never decrypt
    /// them afterwards. The handshake can then still be ended with `finishInit`.
    #[wasm_bindgen(js_name = finishInitWithKeys)]
    pub fn finish_init_with_keys(&mut self) -> Result<Uint8Array, JsValue> {
        if self.frame_decoder.buffered_len() > 0 {
            return Err(JsValue::from_str(
                "finishInitWithKeys failed: received frames are still waiting",
            ));
        }

        let handshake = self
            .handshake
            .take()
            .ok_or_else(|| JsValue::from_str("NoiseHandshake not initialized"))?;

        // the same split as `handshake.finish()`, which doesn't hand the keys out
        let mut keys = [0; 64];
        Hkdf::<Sha256>::new(Some(handshake.salt()), &[])
            .expand(&[], &mut keys)
            .map_err(|e| JsValue::from_str(&format!("finishInit failed: {}", e)))?;

        let header = self.intro_header.take().unwrap_or_default();
        let result = Uint8Array::new_with_length((keys.len() + header.len()) as u32);
        result.subarray(0, 64).copy_from(&keys);
        result
            .subarray(64, 64 + header.len() as u32)
            .copy_from(&header);
        keys.fill(0);

        self.encode_scratch = Vec::new();
        self.is_finished = true;
        Ok(result)
    }

    #[wasm_bindgen(getter, js_name = isFinished)]
    pub fn is_finished(&self) -> bool {
        self.is_finished
    }

    #[wasm_bindgen(js_name = encodeFrameRaw)]
    pub fn encode_frame_raw(&mut self, data: &[u8]) -> Result<Uint8Array, JsValue> {
        self.check_frame_size(data.len())?;
        let encrypted = if self.is_finished {
            self.encrypt_vec(data)?
        } else {
            data.to_vec()
        };

        let header = self.intro_header.take();
        encode_frame_into(&encrypted, header.as_deref(), &mut self.encode_scratch)
            .map_err(|e| JsValue::from_str(&format!("Frame encoding failed: {}", e)))?;

        let result = Uint8Array::new_with_length(self.encode_scratch.len() as u32);
        result.copy_from(&self.encode_scratch);
        Ok(result)
    }

    #[wasm_bindgen(js_name = encodeFrame)]
    pub fn encode_frame(&mut self, node: EncodingNode) -> Result<Uint8Array, JsValue> {
        let node_ref = js_to_node_ref(&node)?;
        let encoded_bytes = marshal_ref(&node_ref)
            .map_err(|e| JsValue::from_str(&format!("Marshal error: {}", e)))?;

        self.check_frame_size(encoded_bytes.len())?;
        let encrypted = if self.is_finished {
            self.encrypt_vec(&encoded_bytes)?
        } else {
            encoded_bytes
        };

        let header = self.intro_header.take();
        encode_frame_into(&encrypted, header.as_deref(), &mut self.encode_scratch)
            .map_err(|e| JsValue::from_str(&format!("Frame encoding failed: {}", e)))?;

        let result = Uint8Array::new_with_length(self.encode_scratch.len() as u32);
        result.copy_from(&self.encode_scratch);
        Ok(result)
    }

    #[wasm_bindgen(js_name = feedFrames)]
    pub fn feed_frames(&mut self, data: &[u8]) {
        self.frame_decoder.feed(data);
    }

    #[wasm_bindgen(js_name = nextFrameRaw)]
    pub fn next_frame_raw(&mut self) -> Result<Option<Uint8Array>, JsValue> {
        let Some(frame) = self.frame_decoder.decode_frame() else {
            return Ok(None);
        };
        let bytes = if self.is_finished {
            Uint8Array::from(self.decrypt_vec(&frame)?.as_slice())
        } else {
            Uint8Array::from(frame.as_ref())
        };
        Ok(Some(bytes))
    }

    #[wasm_bindgen(js_name = decodeFrame)]
    pub fn decode_frame(&mut self, new_data: &[u8]) -> Result<js_sys::Array, JsValue> {
        self.frame_decoder.feed(new_data);
        let decoded_frames = js_sys::Array::new();

        while let Some(frame_data) = self.frame_decoder.decode_frame() {
            if self.is_finished {
                let decrypted_bytes = self.decrypt_vec(&frame_data)?;
                let node = decode_node(decrypted_bytes)?;
                decoded_frames.push(&node.into());
            } else {
                let result = Uint8Array::new_with_length(frame_data.len() as u32);
                result.copy_from(&frame_data);
                decoded_frames.push(&result.into());
            }
        }

        Ok(decoded_frames)
    }

    #[wasm_bindgen(getter, js_name = bufferedBytes)]
    pub fn buffered_bytes(&self) -> usize {
        self.frame_decoder.buffered_len()
    }

    #[wasm_bindgen(js_name = clearBuffer)]
    pub fn clear_buffer(&mut self) {
        self.frame_decoder.clear();
    }

    #[wasm_bindgen(js_name = getHash)]
    pub fn get_hash(&self) -> Uint8Array {
        if let Some(ref handshake) = self.handshake {
            let hash = handshake.hash();
            let result = Uint8Array::new_with_length(hash.len() as u32);
            result.copy_from(hash);
            result
        } else {
            Uint8Array::new_with_length(0)
        }
    }

    #[wasm_bindgen(js_name = processHandshakeInit)]
    pub fn process_handshake_init(
        &mut self,
        server_ephemeral: &[u8],
        server_static_encrypted: &[u8],
        server_payload_encrypted: &[u8],
        private_key: &[u8],
    ) -> Result<Uint8Array, JsValue> {
        let handshake = self
            .handshake
            .as_mut()
            .ok_or_else(|| JsValue::from_str("NoiseHandshake not initialized"))?;

        handshake.authenticate(server_ephemeral);

        handshake
            .mix_shared_secret(private_key, server_ephemeral)
            .map_err(|e| JsValue::from_str(&format!("mix_shared_secret failed: {}", e)))?;

        let dec_static = handshake
            .decrypt(server_static_encrypted)
            .map_err(|e| JsValue::from_str(&format!("decrypt static failed: {}", e)))?;

        handshake
            .mix_shared_secret(private_key, &dec_static)
            .map_err(|e| JsValue::from_str(&format!("mix_shared_secret failed: {}", e)))?;

        let cert_payload = handshake
            .decrypt(server_payload_encrypted)
            .map_err(|e| JsValue::from_str(&format!("decrypt payload failed: {}", e)))?;

        let result = Uint8Array::new_with_length(cert_payload.len() as u32);
        result.copy_from(&cert_payload);
        Ok(result)
    }

    #[wasm_bindgen(js_name = processHandshakeFinish)]
    pub fn process_handshake_finish(
        &mut self,
        noise_public_key: &[u8],
        noise_private_key: &[u8],
        server_ephemeral: &[u8],
    ) -> Result<Uint8Array, JsValue> {
        let handshake = self
            .handshake
            .as_mut()
            .ok_or_else(|| JsValue::from_str("NoiseHandshake not initialized"))?;

        let encrypted_key = handshake
            .encrypt(noise_public_key)
            .map_err(|e| JsValue::from_str(&format!("encrypt failed: {}", e)))?;

        handshake
            .mix_shared_secret(noise_private_key, server_ephemeral)
            .map_err(|e| JsValue::from_str(&format!("mix_shared_secret failed: {}", e)))?;

        let result = Uint8Array::new_with_length(encrypted_key.len() as u32);
        result.copy_from(&encrypted_key);
        Ok(result)
    }
}
