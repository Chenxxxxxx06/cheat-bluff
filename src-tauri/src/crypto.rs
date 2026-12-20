use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

const DATA_MAGIC: &[u8] = b"CHEATER-ENC-1\n";
const DPAPI_PREFIX: &[u8] = b"DPAPI";
const V10_PREFIX: &[u8] = b"v10";
const V11_PREFIX: &[u8] = b"v11";
const KEY_BYTES: usize = 32;
const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

/// Atomic file write with Windows NTFS transient-lock retry semantics.
pub fn write_file_atomic(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("failed to create directory {}", parent.display()))?;
    }
    let pid = std::process::id();
    let nonce: u32 = rand::random();
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        pid,
        nonce
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, data)
        .with_context(|| format!("failed to write temp file {}", tmp_path.display()))?;

    let mut last_err = None;
    for attempt in 0..8 {
        match fs::rename(&tmp_path, path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                // On Windows, fs::rename fails if target exists in some cases or is briefly scanned by Defender/indexers.
                if path.exists() {
                    let _ = replace_file_windows(&tmp_path, path);
                    if !tmp_path.exists() {
                        return Ok(());
                    }
                }
                last_err = Some(err);
                thread::sleep(Duration::from_millis(15 * (attempt + 1)));
            }
        }
    }
    // Final fallback: remove target and rename
    if path.exists() {
        let _ = fs::remove_file(path);
        if fs::rename(&tmp_path, path).is_ok() {
            return Ok(());
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err(anyhow!(
        "failed to atomically replace {}: {:?}",
        path.display(),
        last_err
    ))
}

#[cfg(windows)]
fn replace_file_windows(src: &Path, dst: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        MoveFileExW(
            PCWSTR(src_w.as_ptr()),
            PCWSTR(dst_w.as_ptr()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
        .context("MoveFileExW failed")?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_file_windows(_src: &Path, _dst: &Path) -> Result<()> {
    Err(anyhow!("not windows"))
}

/// Windows DPAPI protect/unprotect wrappers.
#[cfg(windows)]
pub fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .context("CryptProtectData failed")?;
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let result = slice.to_vec();
        let _ = LocalFree(windows::Win32::Foundation::HLOCAL(output.pbData as *mut _));
        Ok(result)
    }
}

#[cfg(windows)]
pub fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>> {
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: cipher.len() as u32,
        pbData: cipher.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .context("CryptUnprotectData failed")?;
        let slice = std::slice::from_raw_parts(output.pbData, output.cbData as usize);
        let result = slice.to_vec();
        let _ = LocalFree(windows::Win32::Foundation::HLOCAL(output.pbData as *mut _));
        Ok(result)
    }
}

#[cfg(not(windows))]
pub fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>> {
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
pub fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>> {
    Ok(cipher.to_vec())
}

/// Bit-exact compatible with Electron/Chromium Windows OSCrypt (`Local State` + `v10` AES-256-GCM).
/// This allows seamless zero-migration reading AND writing of existing `.local/Cheater/` credentials
/// and encrypted data keys, as well as clean fresh installs.
#[derive(Clone)]
pub struct OsCryptStore {
    master_key: [u8; KEY_BYTES],
}

impl OsCryptStore {
    pub fn initialize(user_data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(user_data_dir)?;
        let local_state_path = user_data_dir.join("Local State");

        if local_state_path.exists() {
            if let Ok(raw) = fs::read_to_string(&local_state_path) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(enc_b64) = json
                        .get("os_crypt")
                        .and_then(|v| v.get("encrypted_key"))
                        .and_then(|v| v.as_str())
                    {
                        let decoded = B64
                            .decode(enc_b64)
                            .context("invalid base64 in Local State os_crypt.encrypted_key")?;
                        if decoded.starts_with(DPAPI_PREFIX) {
                            let unwrapped = dpapi_unprotect(&decoded[DPAPI_PREFIX.len()..])
                                .context("DPAPI failed to unwrap Local State master key")?;
                            if unwrapped.len() == KEY_BYTES {
                                let mut key = [0u8; KEY_BYTES];
                                key.copy_from_slice(&unwrapped);
                                return Ok(Self { master_key: key });
                            }
                        }
                    }
                }
            }
        }

        // Fresh install or missing os_crypt: generate a new DPAPI-wrapped 32-byte master key
        let mut master_key = [0u8; KEY_BYTES];
        rand::thread_rng().fill_bytes(&mut master_key);
        let protected = dpapi_protect(&master_key)?;
        let mut blob = Vec::with_capacity(DPAPI_PREFIX.len() + protected.len());
        blob.extend_from_slice(DPAPI_PREFIX);
        blob.extend_from_slice(&protected);
        let encoded = B64.encode(&blob);

        let mut root = if local_state_path.exists() {
            fs::read_to_string(&local_state_path)
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .unwrap_or_else(|| serde_json::json!({}))
        } else {
            serde_json::json!({})
        };
        if !root.is_object() {
            root = serde_json::json!({});
        }
        let os_crypt = root
            .as_object_mut()
            .unwrap()
            .entry("os_crypt")
            .or_insert_with(|| serde_json::json!({}));
        if let Some(map) = os_crypt.as_object_mut() {
            map.insert("encrypted_key".to_string(), serde_json::Value::String(encoded));
        }
        let serialized = serde_json::to_vec(&root)?;
        write_file_atomic(&local_state_path, &serialized)?;
        Ok(Self { master_key })
    }

    #[cfg(test)]
    pub fn from_raw_key(master_key: [u8; KEY_BYTES]) -> Self {
        Self { master_key }
    }

    /// Encrypt UTF-8 string in Chromium `v10` format: "v10" + 12B nonce + ciphertext + 16B GCM tag.
    pub fn encrypt_string(&self, plaintext: &str) -> Result<Vec<u8>> {
        let cipher = Aes256Gcm::new_from_slice(&self.master_key)
            .map_err(|_| anyhow!("invalid AES key"))?;
        let mut nonce_bytes = [0u8; IV_BYTES];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|_| anyhow!("AES-GCM encryption failed"))?;

        let mut out = Vec::with_capacity(V10_PREFIX.len() + IV_BYTES + ciphertext.len());
        out.extend_from_slice(V10_PREFIX);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ciphertext);
        Ok(out)
    }

    pub fn encrypt_string_b64(&self, plaintext: &str) -> Result<String> {
        Ok(B64.encode(self.encrypt_string(plaintext)?))
    }

    /// Decrypt Chromium `v10`/`v11` blob or legacy raw DPAPI blob into UTF-8 string.
    pub fn decrypt_string(&self, blob: &[u8]) -> Result<String> {
        if blob.len() > V10_PREFIX.len() + IV_BYTES + TAG_BYTES
            && (blob.starts_with(V10_PREFIX) || blob.starts_with(V11_PREFIX))
        {
            let rest = &blob[V10_PREFIX.len()..];
            let nonce = Nonce::from_slice(&rest[..IV_BYTES]);
            let ciphertext_with_tag = &rest[IV_BYTES..];
            let cipher = Aes256Gcm::new_from_slice(&self.master_key)
                .map_err(|_| anyhow!("invalid AES key"))?;
            let plain = cipher
                .decrypt(nonce, ciphertext_with_tag)
                .map_err(|_| anyhow!("OSCrypt v10 decryption failed"))?;
            return String::from_utf8(plain).context("decrypted secret is not valid UTF-8");
        }
        // Fallback: raw DPAPI protected bytes
        let plain = dpapi_unprotect(blob).context("DPAPI decryption fallback failed")?;
        String::from_utf8(plain).context("DPAPI secret is not valid UTF-8")
    }

    pub fn decrypt_string_b64(&self, b64: &str) -> Result<String> {
        let bytes = B64.decode(b64.trim()).context("invalid base64 secret")?;
        self.decrypt_string(&bytes)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProtectedKeyEnvelope {
    version: u32,
    protected_key: String,
}

/// Bit-exact compatible with Cheat Bluff's `LocalDataCipher`:
/// Format: `"CHEATER-ENC-1\n"` + base64(12B IV + 16B GCM Tag + Ciphertext).
#[derive(Clone)]
pub struct LocalDataCipher {
    key: [u8; KEY_BYTES],
    key_file_path: PathBuf,
}

impl LocalDataCipher {
    pub fn initialize(key_file_path: PathBuf, os_crypt: &OsCryptStore) -> Result<Self> {
        if key_file_path.exists() {
            let raw = fs::read_to_string(&key_file_path).with_context(|| {
                format!("failed to read data key file {}", key_file_path.display())
            })?;
            let envelope: ProtectedKeyEnvelope =
                serde_json::from_str(&raw).context("invalid protected-data-key.json format")?;
            if envelope.version != 1 {
                bail!("unsupported protected-data-key version {}", envelope.version);
            }
            let key_b64 = os_crypt
                .decrypt_string_b64(&envelope.protected_key)
                .context("failed to decrypt protected-data-key.json")?;
            let key_bytes = B64
                .decode(key_b64.trim())
                .context("protected data key inner base64 invalid")?;
            if key_bytes.len() != KEY_BYTES {
                bail!("protected data key has invalid length {}", key_bytes.len());
            }
            let mut key = [0u8; KEY_BYTES];
            key.copy_from_slice(&key_bytes);
            return Ok(Self { key, key_file_path });
        }

        let mut key = [0u8; KEY_BYTES];
        rand::thread_rng().fill_bytes(&mut key);
        let protected_key = os_crypt.encrypt_string_b64(&B64.encode(key))?;
        let envelope = ProtectedKeyEnvelope {
            version: 1,
            protected_key,
        };
        let content = format!("{}\n", serde_json::to_string(&envelope)?);
        write_file_atomic(&key_file_path, content.as_bytes())?;
        Ok(Self { key, key_file_path })
    }

    pub fn key_file_path(&self) -> &Path {
        &self.key_file_path
    }

    pub fn is_encrypted(bytes: &[u8]) -> bool {
        bytes.starts_with(DATA_MAGIC)
    }

    pub fn encrypt_bytes(&self, plaintext: &[u8]) -> Result<Vec<u8>> {
        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| anyhow!("invalid AES data key"))?;
        let mut iv = [0u8; IV_BYTES];
        rand::thread_rng().fill_bytes(&mut iv);
        let nonce = Nonce::from_slice(&iv);
        // aes-gcm crate returns [ciphertext || tag(16)]
        let mut ct_and_tag = cipher
            .encrypt(nonce, plaintext)
            .map_err(|_| anyhow!("data encryption failed"))?;
        let split_at = ct_and_tag.len() - TAG_BYTES;
        let tag = ct_and_tag.split_off(split_at);

        // Node LocalDataCipher envelope layout: [iv(12) || tag(16) || ciphertext]
        let mut envelope = Vec::with_capacity(IV_BYTES + TAG_BYTES + ct_and_tag.len());
        envelope.extend_from_slice(&iv);
        envelope.extend_from_slice(&tag);
        envelope.extend_from_slice(&ct_and_tag);

        let b64 = B64.encode(&envelope);
        let mut out = Vec::with_capacity(DATA_MAGIC.len() + b64.len());
        out.extend_from_slice(DATA_MAGIC);
        out.extend_from_slice(b64.as_bytes());
        Ok(out)
    }

    pub fn decrypt_bytes(&self, input: &[u8]) -> Result<Vec<u8>> {
        if !Self::is_encrypted(input) {
            return Ok(input.to_vec());
        }
        let b64_str = std::str::from_utf8(&input[DATA_MAGIC.len()..])
            .context("encrypted envelope is not UTF-8 base64")?
            .trim();
        let envelope = B64
            .decode(b64_str)
            .context("encrypted envelope base64 decode failed")?;
        if envelope.len() < IV_BYTES + TAG_BYTES {
            bail!("encrypted data envelope truncated");
        }
        let iv = &envelope[..IV_BYTES];
        let tag = &envelope[IV_BYTES..IV_BYTES + TAG_BYTES];
        let ciphertext = &envelope[IV_BYTES + TAG_BYTES..];

        // aes-gcm expects [ciphertext || tag]
        let mut combined = Vec::with_capacity(ciphertext.len() + TAG_BYTES);
        combined.extend_from_slice(ciphertext);
        combined.extend_from_slice(tag);

        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| anyhow!("invalid AES data key"))?;
        let nonce = Nonce::from_slice(iv);
        cipher
            .decrypt(nonce, combined.as_ref())
            .map_err(|_| anyhow!("AES-256-GCM data decryption failed (corrupted or wrong key)"))
    }

    pub fn encrypt_text(&self, text: &str) -> Result<Vec<u8>> {
        self.encrypt_bytes(text.as_bytes())
    }

    pub fn decrypt_text(&self, input: &[u8]) -> Result<String> {
        let plain = self.decrypt_bytes(input)?;
        String::from_utf8(plain).context("decrypted data is not valid UTF-8")
    }
}

/// JavaScript/Node.js `JSON.stringify` can emit unpaired UTF-16 surrogates (e.g. `\uD83D"` when
/// `.slice()` splits a 4-byte UTF-16 surrogate pair). `serde_json` strictly rejects unpaired
/// surrogates with `unexpected end of hex escape` / `lone leading surrogate`.
/// This fast single-pass sanitizer replaces only unpaired `\uD800`..`\uDFFF` escapes with `\uFFFD`
/// while preserving valid surrogate pairs and literal `\\u...` sequences byte-for-byte.
pub fn sanitize_json_lone_surrogates(input: &str) -> std::borrow::Cow<'_, str> {
    if !input.contains("\\u") && !input.contains("\\U") {
        return std::borrow::Cow::Borrowed(input);
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out: Option<Vec<u8>> = None;
    let mut i = 0usize;
    let mut copied_up_to = 0usize;

    let parse_u_escape = |pos: usize| -> Option<u16> {
        if pos + 6 > len || bytes[pos] != b'\\' || bytes[pos + 1] != b'u' {
            return None;
        }
        let hex_str = std::str::from_utf8(&bytes[pos + 2..pos + 6]).ok()?;
        u16::from_str_radix(hex_str, 16).ok()
    };

    while i < len {
        if bytes[i] == b'\\' {
            if i + 1 < len && bytes[i + 1] == b'\\' {
                i += 2;
                continue;
            }
            if let Some(code) = parse_u_escape(i) {
                if (0xD800..=0xDBFF).contains(&code) {
                    // High surrogate: check if followed by a valid low surrogate \uDC00..\uDFFF
                    if let Some(low) = parse_u_escape(i + 6) {
                        if (0xDC00..=0xDFFF).contains(&low) {
                            i += 12;
                            continue;
                        }
                    }
                    // Lone high surrogate -> replace with \uFFFD
                    let buf = out.get_or_insert_with(|| Vec::with_capacity(len));
                    buf.extend_from_slice(&bytes[copied_up_to..i]);
                    buf.extend_from_slice(b"\\uFFFD");
                    i += 6;
                    copied_up_to = i;
                    continue;
                } else if (0xDC00..=0xDFFF).contains(&code) {
                    // Lone low surrogate -> replace with \uFFFD
                    let buf = out.get_or_insert_with(|| Vec::with_capacity(len));
                    buf.extend_from_slice(&bytes[copied_up_to..i]);
                    buf.extend_from_slice(b"\\uFFFD");
                    i += 6;
                    copied_up_to = i;
                    continue;
                }
                i += 6;
                continue;
            }
            i += 2.min(len - i);
            continue;
        }
        i += 1;
    }

    match out {
        None => std::borrow::Cow::Borrowed(input),
        Some(mut buf) => {
            buf.extend_from_slice(&bytes[copied_up_to..]);
            std::borrow::Cow::Owned(String::from_utf8(buf).unwrap_or_else(|_| input.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn oscrypt_v10_roundtrip_and_tamper_rejection() {
        let dir = tempdir().unwrap();
        let store = OsCryptStore::initialize(dir.path()).unwrap();
        let secret = "demo-fixture-key-0123456789";
        let enc = store.encrypt_string(secret).unwrap();
        assert!(enc.starts_with(b"v10"));
        assert_eq!(store.decrypt_string(&enc).unwrap(), secret);

        // Reload from Local State on disk and verify decryption still works
        let reloaded = OsCryptStore::initialize(dir.path()).unwrap();
        assert_eq!(reloaded.decrypt_string(&enc).unwrap(), secret);

        // Flip a byte in ciphertext -> must fail auth tag verification
        let mut tampered = enc.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(reloaded.decrypt_string(&tampered).is_err());
    }

    #[test]
    fn local_data_cipher_roundtrip_matches_envelope_layout() {
        let dir = tempdir().unwrap();
        let os_crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let key_path = dir.path().join("replica-service").join("protected-data-key.json");
        let cipher = LocalDataCipher::initialize(key_path.clone(), &os_crypt).unwrap();
        let payload = "{\"hello\":\"世界\",\"num\":42}";
        let encrypted = cipher.encrypt_text(payload).unwrap();
        assert!(LocalDataCipher::is_encrypted(&encrypted));

        let reloaded = LocalDataCipher::initialize(key_path, &os_crypt).unwrap();
        let decrypted = reloaded.decrypt_text(&encrypted).unwrap();
        assert_eq!(decrypted, payload);

        // Plaintext passthrough when magic header absent
        assert_eq!(reloaded.decrypt_text(b"plain text").unwrap(), "plain text");
    }

    #[test]
    fn sanitizes_lone_utf16_surrogates_from_nodejs_json() {
        let broken = r#"{"a":"ok \ud83d\ude00","b":"cut \ud83d","c":"low \ude00","d":"lit \\ud83d"}"#;
        let fixed = sanitize_json_lone_surrogates(broken);
        let parsed: serde_json::Value = serde_json::from_str(&fixed).unwrap();
        assert_eq!(parsed["a"].as_str().unwrap(), "ok 😀");
        assert_eq!(parsed["b"].as_str().unwrap(), "cut \u{FFFD}");
        assert_eq!(parsed["c"].as_str().unwrap(), "low \u{FFFD}");
        assert_eq!(parsed["d"].as_str().unwrap(), "lit \\ud83d");
    }
}
