//! AI connection settings (`ai-settings.json`), desktop preferences (`cheater-desktop-v1.json`),
//! and interview budget estimator (`interview-budget.json`).
//! 100% schema-compatible with existing `.local/Cheater/` stores while using safe placeholder
//! `.invalid` defaults for brand-new public installations.

use crate::crypto::{write_file_atomic, OsCryptStore};
use anyhow::{anyhow, bail, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha1::Sha1;
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;
use uuid::Uuid;

pub const PUBLIC_DEFAULT_BASE_URL: &str = "https://api.example.invalid/v1";
pub const PUBLIC_DEFAULT_ASR_URL: &str = "wss://speech.example.invalid/inference";

fn deserialize_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    let opt = Option::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsState {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default = "default_text_model")]
    pub text_model: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub fast_text_model: String,
    #[serde(default = "default_vision_model")]
    pub vision_model: String,
    #[serde(default = "default_embedding_model")]
    pub embedding_model: String,
    #[serde(default = "default_asr_model")]
    pub asr_model: String,
    #[serde(default = "default_asr_url")]
    pub asr_url: String,
    #[serde(default = "default_max_tokens")]
    pub max_answer_tokens: u32,
    #[serde(default = "default_cooldown_ms")]
    pub auto_answer_cooldown_ms: u32,
    #[serde(default = "default_true")]
    pub interviewer_only_audio: bool,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub asr_vocabulary_id: String,
    #[serde(default)]
    pub encrypted_api_key: Option<String>,
    #[serde(default)]
    pub encrypted_asr_api_key: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_version() -> u32 { 6 }
fn default_provider() -> String { "custom".to_string() }
fn default_base_url() -> String { PUBLIC_DEFAULT_BASE_URL.to_string() }
fn default_text_model() -> String { "your-text-model".to_string() }
fn default_vision_model() -> String { "your-vision-model".to_string() }
fn default_embedding_model() -> String { "your-embedding-model".to_string() }
fn default_asr_model() -> String { "your-asr-model".to_string() }
fn default_asr_url() -> String { PUBLIC_DEFAULT_ASR_URL.to_string() }
fn default_max_tokens() -> u32 { 1400 }
fn default_cooldown_ms() -> u32 { 700 }
fn default_true() -> bool { true }

impl Default for AiSettingsState {
    fn default() -> Self {
        Self {
            version: default_version(),
            provider: default_provider(),
            base_url: default_base_url(),
            text_model: default_text_model(),
            fast_text_model: String::new(),
            vision_model: default_vision_model(),
            embedding_model: default_embedding_model(),
            asr_model: default_asr_model(),
            asr_url: default_asr_url(),
            max_answer_tokens: default_max_tokens(),
            auto_answer_cooldown_ms: default_cooldown_ms(),
            interviewer_only_audio: true,
            asr_vocabulary_id: String::new(),
            encrypted_api_key: None,
            encrypted_asr_api_key: None,
            updated_at: None,
            extra: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub settings: AiSettingsState,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAiSettings {
    #[serde(flatten)]
    state: AiSettingsState,
    #[serde(default)]
    profile_name: Option<String>,
    #[serde(default)]
    active_profile_id: Option<String>,
    #[serde(default)]
    connection_profiles: Vec<ConnectionProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConnectionProfile {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub text_model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAiSettings {
    pub profile_name: String,
    pub active_profile_id: Option<String>,
    pub connection_profiles: Vec<PublicConnectionProfile>,
    pub provider: String,
    pub base_url: String,
    pub text_model: String,
    pub fast_text_model: String,
    pub vision_model: String,
    pub embedding_model: String,
    pub asr_model: String,
    pub asr_url: String,
    pub max_answer_tokens: u32,
    pub unlimited_tokens: bool,
    pub auto_answer_cooldown_ms: u32,
    pub interviewer_only_audio: bool,
    pub asr_vocabulary_id: String,
    pub has_api_key: bool,
    pub has_separate_asr_api_key: bool,
    pub single_api_key_mode: bool,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiSettingsInput {
    pub profile_action: Option<String>,
    pub profile_id: Option<String>,
    pub profile_name: Option<String>,
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub text_model: Option<String>,
    pub fast_text_model: Option<String>,
    pub vision_model: Option<String>,
    pub embedding_model: Option<String>,
    pub asr_model: Option<String>,
    pub asr_url: Option<String>,
    pub max_answer_tokens: Option<u32>,
    pub auto_answer_cooldown_ms: Option<u32>,
    pub interviewer_only_audio: Option<bool>,
    pub asr_vocabulary_id: Option<String>,
    pub api_key: Option<String>,
    pub asr_api_key: Option<String>,
    pub clear_api_key: Option<bool>,
    pub clear_asr_key: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ResolvedCredentials {
    pub api_key: String,
    pub asr_api_key: String,
    pub base_url: String,
    pub text_model: String,
    pub fast_text_model: String,
    pub vision_model: String,
    pub embedding_model: String,
    pub asr_model: String,
    pub asr_url: String,
    pub asr_vocabulary_id: String,
    pub max_answer_tokens: u32,
    pub auto_answer_cooldown_ms: u32,
    pub interviewer_only_audio: bool,
}

pub struct AiSettingsStore {
    file_path: PathBuf,
    os_crypt: OsCryptStore,
    pub state: AiSettingsState,
    pub profile_name: String,
    pub active_profile_id: Option<String>,
    pub profiles: Vec<ConnectionProfile>,
}

impl AiSettingsStore {
    pub fn load(file_path: PathBuf, os_crypt: OsCryptStore) -> Self {
        let mut store = Self {
            file_path,
            os_crypt,
            state: AiSettingsState::default(),
            profile_name: "当前连接".to_string(),
            active_profile_id: None,
            profiles: Vec::new(),
        };
        if let Ok(raw) = fs::read_to_string(&store.file_path) {
            match serde_json::from_str::<PersistedAiSettings>(&raw) {
                Ok(parsed) => {
                    store.state = parsed.state;
                    if let Some(name) = parsed.profile_name {
                        if !name.trim().is_empty() {
                            store.profile_name = name;
                        }
                    }
                    store.active_profile_id = parsed.active_profile_id;
                    store.profiles = parsed.connection_profiles;
                }
                Err(err) => {
                    tracing::warn!(
                        "Failed to parse {}: {}; using defaults",
                        store.file_path.display(),
                        err
                    );
                }
            }
        }
        store
    }

    pub fn public_settings(&self) -> PublicAiSettings {
        PublicAiSettings {
            profile_name: self.profile_name.clone(),
            active_profile_id: self.active_profile_id.clone(),
            connection_profiles: self
                .profiles
                .iter()
                .map(|p| PublicConnectionProfile {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    provider: p.settings.provider.clone(),
                    base_url: p.settings.base_url.clone(),
                    text_model: p.settings.text_model.clone(),
                })
                .collect(),
            provider: self.state.provider.clone(),
            base_url: self.state.base_url.clone(),
            text_model: self.state.text_model.clone(),
            fast_text_model: self.state.fast_text_model.clone(),
            vision_model: self.state.vision_model.clone(),
            embedding_model: self.state.embedding_model.clone(),
            asr_model: self.state.asr_model.clone(),
            asr_url: self.state.asr_url.clone(),
            max_answer_tokens: self.state.max_answer_tokens,
            unlimited_tokens: self.state.max_answer_tokens == 0,
            auto_answer_cooldown_ms: self.state.auto_answer_cooldown_ms,
            interviewer_only_audio: self.state.interviewer_only_audio,
            asr_vocabulary_id: self.state.asr_vocabulary_id.clone(),
            has_api_key: self.state.encrypted_api_key.is_some(),
            has_separate_asr_api_key: self.state.encrypted_asr_api_key.is_some(),
            single_api_key_mode: self.state.encrypted_asr_api_key.is_none(),
            updated_at: self.state.updated_at.clone(),
        }
    }

    pub fn save(&mut self, input: SaveAiSettingsInput) -> Result<PublicAiSettings> {
        if let Some(action) = input.profile_action.as_deref() {
            return self.manage_profile(action, input.profile_id.as_deref());
        }

        let next_provider = match input.provider.as_deref() {
            Some("qwen") => "qwen".to_string(),
            Some("custom") => "custom".to_string(),
            Some(other) => bail!("不支持的服务商类型：{}", other),
            None => self.state.provider.clone(),
        };

        let next_base = match input.base_url.as_deref() {
            Some(raw) => normalize_http_base_url(raw)?,
            None => self.state.base_url.clone(),
        };
        let submitted_key = input.api_key.as_deref().unwrap_or("").trim().to_string();
        let submitted_asr = input.asr_api_key.as_deref().unwrap_or("").trim().to_string();

        if self.state.encrypted_api_key.is_some()
            && submitted_key.is_empty()
            && !input.clear_api_key.unwrap_or(false)
            && !compatible_hosts(&self.state.base_url, &next_base)
        {
            bail!("切换服务地址域名时，请重新填写对应服务商的 API Key（或先清除旧密钥），防止密钥发送到其他地址。");
        }

        let mut next = self.state.clone();
        next.provider = next_provider.clone();
        next.base_url = next_base;
        if let Some(m) = input.text_model {
            next.text_model = normalize_model(&m, "textModel")?;
        }
        if let Some(m) = input.fast_text_model {
            next.fast_text_model = m.trim().to_string();
        }
        if let Some(m) = input.vision_model {
            next.vision_model = normalize_model(&m, "visionModel")?;
        }
        if let Some(m) = input.embedding_model {
            next.embedding_model = normalize_model(&m, "embeddingModel")?;
        }
        if let Some(m) = input.asr_model {
            next.asr_model = normalize_model(&m, "asrModel")?;
        }
        if let Some(u) = input.asr_url {
            next.asr_url = normalize_ws_url(&u)?;
        }
        if let Some(tok) = input.max_answer_tokens {
            next.max_answer_tokens = if tok == 0 { 0 } else { tok.clamp(128, 32768) };
        }
        if let Some(cd) = input.auto_answer_cooldown_ms {
            next.auto_answer_cooldown_ms = cd.clamp(40, 10_000);
        }
        if let Some(ioa) = input.interviewer_only_audio {
            next.interviewer_only_audio = ioa;
        }
        if let Some(v) = input.asr_vocabulary_id {
            next.asr_vocabulary_id = v.trim().chars().take(120).collect();
        }
        if input.clear_api_key.unwrap_or(false) {
            next.encrypted_api_key = None;
        }
        if !submitted_key.is_empty() {
            next.encrypted_api_key = Some(self.os_crypt.encrypt_string_b64(&submitted_key)?);
        }
        if next.provider == "custom" {
            if input.clear_asr_key.unwrap_or(false) {
                next.encrypted_asr_api_key = None;
            }
            if !submitted_asr.is_empty() {
                next.encrypted_asr_api_key =
                    Some(self.os_crypt.encrypt_string_b64(&submitted_asr)?);
            }
        } else {
            next.encrypted_asr_api_key = None;
        }
        if let Some(name) = input.profile_name {
            let trimmed = name.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 60 {
                bail!("连接名称请输入 1–60 字。");
            }
            self.profile_name = trimmed.to_string();
        }
        next.updated_at = Some(Utc::now().to_rfc3339());
        self.state = next;
        self.persist()?;
        Ok(self.public_settings())
    }

    pub fn clear_api_key(&mut self) -> Result<PublicAiSettings> {
        self.state.encrypted_api_key = None;
        self.state.encrypted_asr_api_key = None;
        self.state.updated_at = Some(Utc::now().to_rfc3339());
        self.persist()?;
        Ok(self.public_settings())
    }

    fn manage_profile(&mut self, action: &str, profile_id: Option<&str>) -> Result<PublicAiSettings> {
        self.persist()?;
        match action {
            "create" => {
                if self.profiles.len() >= 30 {
                    bail!("最多保存 30 个连接配置。");
                }
                self.active_profile_id = Some(Uuid::new_v4().to_string());
                self.profile_name = "新连接".to_string();
                self.state = AiSettingsState {
                    updated_at: Some(Utc::now().to_rfc3339()),
                    ..AiSettingsState::default()
                };
            }
            "activate" | "remove" => {
                let id = profile_id.ok_or_else(|| anyhow!("缺少连接 ID"))?;
                let idx = self
                    .profiles
                    .iter()
                    .position(|p| p.id == id)
                    .ok_or_else(|| anyhow!("连接配置不存在。"))?;
                if action == "remove" {
                    if self.profiles.len() <= 1 {
                        bail!("请至少保留一个连接配置。");
                    }
                    self.profiles.remove(idx);
                    if self.active_profile_id.as_deref() != Some(id) {
                        self.persist()?;
                        return Ok(self.public_settings());
                    }
                    let next = self.profiles[0].clone();
                    self.active_profile_id = Some(next.id);
                    self.profile_name = next.name;
                    self.state = next.settings;
                } else {
                    let next = self.profiles[idx].clone();
                    self.active_profile_id = Some(next.id);
                    self.profile_name = next.name;
                    self.state = next.settings;
                }
            }
            _ => bail!("未知连接操作：{}", action),
        }
        self.persist()?;
        Ok(self.public_settings())
    }

    pub fn resolve_credentials(&self) -> Result<ResolvedCredentials> {
        let enc_key = self
            .state
            .encrypted_api_key
            .as_deref()
            .ok_or_else(|| anyhow!("请先在“设置 → AI 连接”中填写 API Key。"))?;
        let api_key = self
            .os_crypt
            .decrypt_string_b64(enc_key)
            .map_err(|_| anyhow!("API Key 无法解密，请清除后重新填写。"))?;
        let asr_api_key = match self.state.encrypted_asr_api_key.as_deref() {
            Some(enc_asr) => self
                .os_crypt
                .decrypt_string_b64(enc_asr)
                .map_err(|_| anyhow!("ASR API Key 无法解密，请清除后重新填写。"))?,
            None => api_key.clone(),
        };
        Ok(ResolvedCredentials {
            api_key,
            asr_api_key,
            base_url: self.state.base_url.clone(),
            text_model: self.state.text_model.clone(),
            fast_text_model: self.state.fast_text_model.clone(),
            vision_model: self.state.vision_model.clone(),
            embedding_model: self.state.embedding_model.clone(),
            asr_model: self.state.asr_model.clone(),
            asr_url: self.state.asr_url.clone(),
            asr_vocabulary_id: self.state.asr_vocabulary_id.clone(),
            max_answer_tokens: self.state.max_answer_tokens,
            auto_answer_cooldown_ms: self.state.auto_answer_cooldown_ms,
            interviewer_only_audio: self.state.interviewer_only_audio,
        })
    }

    fn persist(&mut self) -> Result<()> {
        let id = self
            .active_profile_id
            .get_or_insert_with(|| Uuid::new_v4().to_string())
            .clone();
        let preserved_extra = self
            .profiles
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.extra.clone())
            .unwrap_or_default();
        let entry = ConnectionProfile {
            id: id.clone(),
            name: self.profile_name.clone(),
            settings: self.state.clone(),
            extra: preserved_extra,
        };
        if let Some(pos) = self.profiles.iter().position(|p| p.id == id) {
            self.profiles[pos] = entry;
        } else {
            self.profiles.push(entry);
        }
        let persisted = PersistedAiSettings {
            state: self.state.clone(),
            profile_name: Some(self.profile_name.clone()),
            active_profile_id: Some(id),
            connection_profiles: self.profiles.clone(),
        };
        let bytes = format!("{}\n", serde_json::to_string_pretty(&persisted)?);
        write_file_atomic(&self.file_path, bytes.as_bytes())
    }
}

fn normalize_http_base_url(raw: &str) -> Result<String> {
    let trimmed = raw
        .trim()
        .trim_end_matches('/')
        .trim_end_matches("/chat/completions")
        .trim_end_matches("/embeddings");
    let parsed = Url::parse(trimmed).map_err(|_| anyhow!("Base URL 格式不正确。"))?;
    let host = parsed.host_str().unwrap_or("");
    let is_local = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
    if parsed.scheme() != "https" && !(is_local && parsed.scheme() == "http") {
        bail!("Base URL 必须使用 HTTPS（本机 localhost 可使用 HTTP）。");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        bail!("Base URL 不得内嵌用户名或密码。");
    }
    Ok(trimmed.to_string())
}

fn normalize_ws_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| anyhow!("ASR WebSocket URL 格式不正确。"))?;
    let host = parsed.host_str().unwrap_or("");
    let is_local = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
    if parsed.scheme() != "wss" && !(is_local && parsed.scheme() == "ws") {
        bail!("ASR 地址必须使用 WSS（本机 localhost 可使用 WS）。");
    }
    Ok(trimmed.to_string())
}

fn normalize_model(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
    {
        bail!("{} 不是有效的模型名称。", field);
    }
    Ok(trimmed.to_string())
}

fn compatible_hosts(prev: &str, next: &str) -> bool {
    let Ok(a) = Url::parse(prev) else {
        return false;
    };
    let Ok(b) = Url::parse(next) else {
        return false;
    };
    let ha = a.host_str().unwrap_or("").to_ascii_lowercase();
    let hb = b.host_str().unwrap_or("").to_ascii_lowercase();
    if ha == hb || ha.ends_with(".invalid") {
        return true;
    }
    let is_aliyun = |h: &str| h == "aliyuncs.com" || h.ends_with(".aliyuncs.com");
    is_aliyun(&ha) && is_aliyun(&hb)
}

/// Overlay window position and dimensions persisted across live sessions.
/// Stores logical bounds (`x`, `y`, `width`, `height`) plus optional Win32 physical
/// virtual-desktop origin (`physicalX`, `physicalY`, `scaleFactor`) for exact 0-pixel
/// restoration across mixed-DPI multi-monitor setups.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical_x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical_y: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_factor: Option<f64>,
}

/// Desktop preferences persisted to `cheater-desktop-v1.json` (preserving all existing keys).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default)]
    pub accent: Option<String>,
    #[serde(default)]
    pub stealth: StealthPrefs,
    #[serde(default)]
    pub audio_devices: AudioSelectionPrefs,
    #[serde(default = "default_answer_length")]
    pub default_answer_length: String,
    #[serde(default = "default_overlay_opacity")]
    pub overlay_opacity: f32,
    #[serde(default = "default_overlay_font_size")]
    pub overlay_font_size: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay_bounds: Option<OverlayBounds>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthPrefs {
    #[serde(default = "default_true")]
    pub main_window_hidden_from_capture: bool,
}

impl Default for StealthPrefs {
    fn default() -> Self {
        Self {
            main_window_hidden_from_capture: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioSelectionPrefs {
    #[serde(
        rename = "microphoneDeviceId",
        alias = "inputDeviceId",
        default = "default_sys_dev"
    )]
    pub input_device_id: String,
    #[serde(
        rename = "systemAudioDeviceId",
        alias = "outputDeviceId",
        default = "default_sys_dev"
    )]
    pub output_device_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_sys_dev() -> String { "system-default".to_string() }
fn default_theme() -> String { "system".to_string() }
fn default_locale() -> String { "zh-CN".to_string() }
fn default_answer_length() -> String { "standard".to_string() }
fn default_overlay_opacity() -> f32 { 0.92 }
fn default_overlay_font_size() -> u32 { 14 }

impl Default for AudioSelectionPrefs {
    fn default() -> Self {
        Self {
            input_device_id: default_sys_dev(),
            output_device_id: default_sys_dev(),
            extra: Map::new(),
        }
    }
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            locale: default_locale(),
            accent: None,
            stealth: StealthPrefs::default(),
            audio_devices: AudioSelectionPrefs::default(),
            default_answer_length: default_answer_length(),
            overlay_opacity: default_overlay_opacity(),
            overlay_font_size: default_overlay_font_size(),
            overlay_bounds: None,
            extra: Map::new(),
        }
    }
}

pub struct DesktopPrefsStore {
    file_path: PathBuf,
    pub prefs: DesktopPrefs,
}

impl DesktopPrefsStore {
    pub fn load(file_path: PathBuf) -> Self {
        let prefs = fs::read_to_string(&file_path)
            .ok()
            .and_then(|s| serde_json::from_str::<DesktopPrefs>(&s).ok())
            .unwrap_or_default();
        Self { file_path, prefs }
    }

    pub fn save(&self) -> Result<()> {
        let bytes = format!("{}\n", serde_json::to_string_pretty(&self.prefs)?);
        write_file_atomic(&self.file_path, bytes.as_bytes())
    }
}

/// Interview budget & balance snapshot store (`interview-budget.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceSnapshot {
    pub amount: Option<f64>,
    pub available_amount: Option<f64>,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default = "default_source")]
    pub source: String,
    pub updated_at: Option<String>,
}

fn default_currency() -> String { "CNY".to_string() }
fn default_source() -> String { "manual".to_string() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetAssumptions {
    #[serde(default = "default_budget_mode")]
    pub mode: String, // "model" | "custom"
    #[serde(default)]
    pub reserve_cny: f64,
    #[serde(default = "default_hourly_low")]
    pub hourly_low_cny: f64,
    #[serde(default = "default_hourly_high")]
    pub hourly_high_cny: f64,
    #[serde(default = "default_asr_streams")]
    pub asr_streams: u32,
    #[serde(default = "default_asr_mins")]
    pub asr_minutes_per_hour: f64,
    #[serde(default = "default_q_low")]
    pub questions_per_hour_low: f64,
    #[serde(default = "default_q_high")]
    pub questions_per_hour_high: f64,
    #[serde(default)]
    pub local_card_percent: f64,
    #[serde(default = "default_contingency")]
    pub contingency_percent: f64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_budget_mode() -> String { "custom".to_string() }
fn default_hourly_low() -> f64 { 3.0 }
fn default_hourly_high() -> f64 { 8.0 }
fn default_asr_streams() -> u32 { 2 }
fn default_asr_mins() -> f64 { 60.0 }
fn default_q_low() -> f64 { 20.0 }
fn default_q_high() -> f64 { 40.0 }
fn default_contingency() -> f64 { 25.0 }

impl Default for BudgetAssumptions {
    fn default() -> Self {
        Self {
            mode: default_budget_mode(),
            reserve_cny: 0.0,
            hourly_low_cny: default_hourly_low(),
            hourly_high_cny: default_hourly_high(),
            asr_streams: default_asr_streams(),
            asr_minutes_per_hour: default_asr_mins(),
            questions_per_hour_low: default_q_low(),
            questions_per_hour_high: default_q_high(),
            local_card_percent: 0.0,
            contingency_percent: default_contingency(),
            extra: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedBudget {
    pub balance: Option<BalanceSnapshot>,
    #[serde(default)]
    pub assumptions: BudgetAssumptions,
    pub encrypted_billing_credentials: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetEstimate {
    pub status: String,
    pub spendable_cny: Option<f64>,
    pub hourly_low_cny: f64,
    pub hourly_high_cny: f64,
    pub hours_low: Option<f64>,
    pub hours_high: Option<f64>,
    pub balance: Option<BalanceSnapshot>,
    pub assumptions: BudgetAssumptions,
    pub has_billing_credentials: bool,
}

pub struct InterviewBudgetStore {
    file_path: PathBuf,
    os_crypt: OsCryptStore,
    pub data: PersistedBudget,
}

impl InterviewBudgetStore {
    pub fn load(file_path: PathBuf, os_crypt: OsCryptStore) -> Self {
        let data = fs::read_to_string(&file_path)
            .ok()
            .and_then(|s| serde_json::from_str::<PersistedBudget>(&s).ok())
            .unwrap_or_default();
        Self {
            file_path,
            os_crypt,
            data,
        }
    }

    pub fn snapshot(&self) -> BudgetEstimate {
        let a = &self.data.assumptions;
        let low = a.hourly_low_cny.max(0.01);
        let high = a.hourly_high_cny.max(low);
        let (status, spendable, h_low, h_high) = match &self.data.balance {
            Some(bal) if bal.amount.is_some() => {
                let raw_amt = bal.amount.unwrap();
                let capped = bal
                    .available_amount
                    .map(|av| raw_amt.min(av))
                    .unwrap_or(raw_amt);
                let spend = (capped - a.reserve_cny).max(0.0);
                (
                    "ready".to_string(),
                    Some(spend),
                    Some(spend / high),
                    Some(spend / low),
                )
            }
            _ => ("no_balance".to_string(), None, None, None),
        };
        BudgetEstimate {
            status,
            spendable_cny: spendable,
            hourly_low_cny: low,
            hourly_high_cny: high,
            hours_low: h_low,
            hours_high: h_high,
            balance: self.data.balance.clone(),
            assumptions: self.data.assumptions.clone(),
            has_billing_credentials: self.data.encrypted_billing_credentials.is_some(),
        }
    }

    pub fn set_manual_balance(&mut self, amount: f64) -> Result<BudgetEstimate> {
        self.set_balance_with_source(amount, "manual")
    }

    pub fn set_aliyun_balance(&mut self, amount: f64) -> Result<BudgetEstimate> {
        self.set_balance_with_source(amount, "aliyun")
    }

    fn set_balance_with_source(&mut self, amount: f64, source: &str) -> Result<BudgetEstimate> {
        if !amount.is_finite() || !(-1e9..=1e9).contains(&amount) {
            bail!("余额数值无效。");
        }
        self.data.balance = Some(BalanceSnapshot {
            amount: Some(amount),
            available_amount: None,
            currency: "CNY".to_string(),
            source: source.to_string(),
            updated_at: Some(Utc::now().to_rfc3339()),
        });
        self.persist()?;
        Ok(self.snapshot())
    }

    pub fn save_assumptions(&mut self, assumptions: BudgetAssumptions) -> Result<BudgetEstimate> {
        self.data.assumptions = assumptions;
        self.persist()?;
        Ok(self.snapshot())
    }

    pub fn save_billing_credentials(
        &mut self,
        access_key_id: &str,
        access_key_secret: &str,
    ) -> Result<BudgetEstimate> {
        let id = access_key_id.trim();
        let secret = access_key_secret.trim();
        if id.len() < 10 || secret.len() < 16 || id.starts_with("sk-") || secret.starts_with("sk-") {
            bail!("请输入有效的阿里云 RAM AccessKey 凭据（不是模型 API Key）。");
        }
        let payload = serde_json::json!({ "accessKeyId": id, "accessKeySecret": secret }).to_string();
        self.data.encrypted_billing_credentials = Some(self.os_crypt.encrypt_string_b64(&payload)?);
        self.persist()?;
        Ok(self.snapshot())
    }

    pub fn clear_all(&mut self) -> Result<()> {
        self.data = PersistedBudget::default();
        self.persist()
    }

    /// Sign an Aliyun BSS OpenAPI QueryAccountBalance POST body with HMAC-SHA1.
    pub fn build_signed_balance_body(&self) -> Result<String> {
        let enc = self
            .data
            .encrypted_billing_credentials
            .as_deref()
            .ok_or_else(|| anyhow!("请先保存阿里云 RAM 账单凭据。"))?;
        let raw = self.os_crypt.decrypt_string_b64(enc)?;
        let val: Value = serde_json::from_str(&raw)?;
        let ak_id = val["accessKeyId"].as_str().unwrap_or("");
        let ak_secret = val["accessKeySecret"].as_str().unwrap_or("");

        let ts = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let nonce = Uuid::new_v4().to_string();
        let mut params = [
            ("AccessKeyId", ak_id.to_string()),
            ("Action", "QueryAccountBalance".to_string()),
            ("Format", "JSON".to_string()),
            ("SignatureMethod", "HMAC-SHA1".to_string()),
            ("SignatureNonce", nonce),
            ("SignatureVersion", "1.0".to_string()),
            ("Timestamp", ts),
            ("Version", "2017-12-14".to_string()),
        ];
        params.sort_by(|a, b| a.0.cmp(b.0));
        let canonical = params
            .iter()
            .map(|(k, v)| format!("{}={}", percent_encode_aliyun(k), percent_encode_aliyun(v)))
            .collect::<Vec<_>>()
            .join("&");
        let string_to_sign = format!("POST&%2F&{}", percent_encode_aliyun(&canonical));
        type HmacSha1 = Hmac<Sha1>;
        let mut mac = HmacSha1::new_from_slice(format!("{}&", ak_secret).as_bytes())?;
        mac.update(string_to_sign.as_bytes());
        let sig = B64.encode(mac.finalize().into_bytes());
        Ok(format!("{}&Signature={}", canonical, percent_encode_aliyun(&sig)))
    }

    fn persist(&self) -> Result<()> {
        let bytes = format!("{}\n", serde_json::to_string_pretty(&self.data)?);
        write_file_atomic(&self.file_path, bytes.as_bytes())
    }
}

fn percent_encode_aliyun(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn resolve_user_data_dir() -> PathBuf {
    for arg in std::env::args().skip(1) {
        if let Some(dir) = arg.strip_prefix("--user-data-dir=") {
            let trimmed = dir.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    if let Ok(env_dir) = std::env::var("CHEATBLUFF_USER_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| Path::new(".").to_path_buf())
        .join("CheatBluff")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn default_public_settings_have_placeholder_endpoint_and_no_credentials() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let store = AiSettingsStore::load(dir.path().join("ai-settings.json"), crypt);
        let pub_s = store.public_settings();
        assert!(!pub_s.has_api_key);
        assert!(!pub_s.has_separate_asr_api_key);
        assert!(pub_s.base_url.contains(".invalid"));
    }

    #[test]
    fn saves_encrypted_key_and_rejects_cross_host_reuse_without_new_key() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let mut store = AiSettingsStore::load(dir.path().join("ai-settings.json"), crypt);
        store
            .save(SaveAiSettingsInput {
                profile_action: None,
                profile_id: None,
                profile_name: Some("Test".to_string()),
                provider: Some("custom".to_string()),
                base_url: Some("https://api.alpha.example/v1".to_string()),
                text_model: Some("gpt-4.1-mini".to_string()),
                fast_text_model: None,
                vision_model: None,
                embedding_model: None,
                asr_model: None,
                asr_url: None,
                max_answer_tokens: Some(1200),
                auto_answer_cooldown_ms: Some(500),
                interviewer_only_audio: Some(true),
                asr_vocabulary_id: None,
                api_key: Some("demo-fixture-api-token-12345".to_string()),
                asr_api_key: None,
                clear_api_key: None,
                clear_asr_key: None,
            })
            .unwrap();
        assert!(store.public_settings().has_api_key);
        let creds = store.resolve_credentials().unwrap();
        assert_eq!(creds.api_key, "demo-fixture-api-token-12345");

        // Switching host without providing a new key must fail
        let err = store.save(SaveAiSettingsInput {
            profile_action: None,
            profile_id: None,
            profile_name: None,
            provider: None,
            base_url: Some("https://api.beta.example/v1".to_string()),
            text_model: None,
            fast_text_model: None,
            vision_model: None,
            embedding_model: None,
            asr_model: None,
            asr_url: None,
            max_answer_tokens: None,
            auto_answer_cooldown_ms: None,
            interviewer_only_audio: None,
            asr_vocabulary_id: None,
            api_key: None,
            asr_api_key: None,
            clear_api_key: None,
            clear_asr_key: None,
        });
        assert!(err.is_err());
    }
}
