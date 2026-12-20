//! Encrypted local business data store (`replica-service/replica-data.json` +
//! `personal-materials/*.bin` + `uploads/`).
//! 100% lossless round-trip schema compatibility with v0.8.0 `.local/Cheater/` data
//! using `#[serde(flatten)]` extension maps on every record.

use crate::crypto::{sanitize_json_lone_surrogates, write_file_atomic, LocalDataCipher};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpokenAnswers {
    #[serde(default)]
    pub quick: Option<String>,
    #[serde(default)]
    pub standard: Option<String>,
    #[serde(default)]
    pub deep: Option<String>,
}

impl SpokenAnswers {
    pub fn pick(&self, length: &str) -> Option<&str> {
        let primary = match length {
            "quick" => self.quick.as_deref(),
            "deep" => self.deep.as_deref(),
            _ => self.standard.as_deref(),
        };
        primary
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.standard.as_deref().filter(|s| !s.trim().is_empty()))
            .or_else(|| self.quick.as_deref().filter(|s| !s.trim().is_empty()))
            .or_else(|| self.deep.as_deref().filter(|s| !s.trim().is_empty()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CardEvidence {
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub source_key: Option<String>,
    #[serde(default)]
    pub source_hash: Option<String>,
    #[serde(default)]
    pub source_path: Option<String>,
    #[serde(default)]
    pub quote: Option<String>,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
    #[serde(default)]
    pub original_start_line: Option<u32>,
    #[serde(default)]
    pub original_end_line: Option<u32>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonalProfile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub target_role: String,
    #[serde(default)]
    pub background: String,
    #[serde(default)]
    pub confirmed_experience: String,
    #[serde(default)]
    pub default_resume: Option<Value>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonalSource {
    pub id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub content_hash: String,
    #[serde(default)]
    pub relationship: String,
    #[serde(default)]
    pub char_count: Option<usize>,
    #[serde(default)]
    pub batch_count: Option<usize>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonalCard {
    pub id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source_hash: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub question: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub contribution_status: Option<String>,
    #[serde(default)]
    pub relationship: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub spoken_answers: Option<SpokenAnswers>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub follow_ups: Vec<String>,
    #[serde(default)]
    pub uncertainties: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub evidence: Option<Vec<CardEvidence>>,
    #[serde(default)]
    pub line_start: Option<u32>,
    #[serde(default)]
    pub line_end: Option<u32>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersonalFeedback {
    pub id: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub questions: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub source_interview_id: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalLibraryState {
    #[serde(default = "default_lib_version")]
    pub version: u32,
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub profiles: Vec<PersonalProfile>,
    #[serde(default)]
    pub sources: Vec<PersonalSource>,
    #[serde(default)]
    pub cards: Vec<PersonalCard>,
    #[serde(default)]
    pub jobs: Vec<Value>,
    #[serde(default)]
    pub feedback: Vec<PersonalFeedback>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_lib_version() -> u32 { 1 }

impl Default for PersonalLibraryState {
    fn default() -> Self {
        Self {
            version: 1,
            active_profile_id: None,
            profiles: Vec::new(),
            sources: Vec::new(),
            cards: Vec::new(),
            jobs: Vec::new(),
            feedback: Vec::new(),
            extra: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub role_track_id: Option<String>,
    #[serde(default)]
    pub personal_profile_id: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InterviewTranscriptItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub source: String, // "media" (interviewer) | "mic" (self)
    #[serde(default)]
    pub content: String,
    #[serde(default = "default_true_bool")]
    pub is_final: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_true_bool() -> bool { true }

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InterviewAnswerMessage {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub role: String, // "user" | "assistant"
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub parent_message_id: Option<String>,
    #[serde(default)]
    pub answer_source: Option<String>,
    #[serde(default)]
    pub answer_length: Option<String>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub include_screenshot: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InterviewRecord {
    pub id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub personal_profile_id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default = "default_lang")]
    pub language: String,
    #[serde(default = "default_status")]
    pub status: String,
    #[serde(default)]
    pub start_at: String,
    #[serde(default)]
    pub end_at: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub duration_seconds: Option<u64>,
    #[serde(default)]
    pub review_notes: Option<String>,
    #[serde(default)]
    pub transcripts: Vec<InterviewTranscriptItem>,
    #[serde(default)]
    pub answers: Vec<InterviewAnswerMessage>,
    #[serde(default)]
    pub answer_attempts: Vec<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_lang() -> String { "zh-CN".to_string() }
fn default_status() -> String { "ended".to_string() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplicaState {
    #[serde(default = "default_schema_ver")]
    pub schema_version: u32,
    #[serde(default)]
    pub user: Value,
    #[serde(default)]
    pub role_tracks: Vec<Value>,
    #[serde(default)]
    pub workspaces: Vec<WorkspaceRecord>,
    #[serde(default)]
    pub workspace_materials: HashMap<String, Value>,
    #[serde(default)]
    pub workspace_histories: HashMap<String, Value>,
    #[serde(default)]
    pub workspace_agent_states: HashMap<String, Value>,
    #[serde(default)]
    pub workspace_agent_turns: HashMap<String, Value>,
    #[serde(default)]
    pub workspace_cards: HashMap<String, Vec<Value>>,
    #[serde(default)]
    pub knowledge_bases: Vec<Value>,
    #[serde(default)]
    pub source_imports: Vec<Value>,
    #[serde(default)]
    pub documents: Vec<Value>,
    #[serde(default)]
    pub interviews: Vec<InterviewRecord>,
    #[serde(default)]
    pub personal_library: PersonalLibraryState,
    #[serde(default)]
    pub assets: HashMap<String, Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_schema_ver() -> u32 { 3 }

impl Default for ReplicaState {
    fn default() -> Self {
        let now = iso_now();
        Self {
            schema_version: 3,
            user: serde_json::json!({
                "id": "13e99f11-41a5-4b37-a8de-1f4ca548a03c",
                "name": "Cheat Bluff 本地用户",
                "email": "local@cheatbluff.local",
                "emailVerified": true,
                "createdAt": now,
                "updatedAt": now,
            }),
            role_tracks: Vec::new(),
            workspaces: Vec::new(),
            workspace_materials: HashMap::new(),
            workspace_histories: HashMap::new(),
            workspace_agent_states: HashMap::new(),
            workspace_agent_turns: HashMap::new(),
            workspace_cards: HashMap::new(),
            knowledge_bases: Vec::new(),
            source_imports: Vec::new(),
            documents: Vec::new(),
            interviews: Vec::new(),
            personal_library: PersonalLibraryState::default(),
            assets: HashMap::new(),
            extra: Map::new(),
        }
    }
}

pub struct ReplicaDataStore {
    pub data_dir: PathBuf,
    file_path: PathBuf,
    cipher: LocalDataCipher,
    pub state: ReplicaState,
}

impl ReplicaDataStore {
    pub fn initialize(data_dir: PathBuf, cipher: LocalDataCipher) -> Result<Self> {
        fs::create_dir_all(data_dir.join("uploads"))?;
        fs::create_dir_all(data_dir.join("personal-materials"))?;
        let file_path = data_dir.join("replica-data.json");

        let state = if file_path.exists() {
            let raw = fs::read(&file_path)
                .with_context(|| format!("failed to read {}", file_path.display()))?;
            let plain = cipher
                .decrypt_text(&raw)
                .context("本地业务数据无法解密；已停止启动以避免覆盖原数据。")?;
            let sanitized = sanitize_json_lone_surrogates(&plain);
            serde_json::from_str::<ReplicaState>(&sanitized)
                .context("本地业务数据 JSON 解析失败；已停止启动以避免覆盖原数据。")?
        } else {
            let s = ReplicaState::default();
            let serialized = serde_json::to_string(&s)?;
            let enc = cipher.encrypt_text(&serialized)?;
            write_file_atomic(&file_path, &enc)?;
            s
        };

        let mut store = Self {
            data_dir,
            file_path,
            cipher,
            state,
        };
        // Recover interrupted in_progress interviews cleanly without adding offline time
        let mut recovered = false;
        for iv in &mut store.state.interviews {
            if iv.status == "in_progress" {
                iv.status = "ended".to_string();
                if iv.end_at.is_none() {
                    iv.end_at = Some(iv.updated_at.clone());
                }
                recovered = true;
            }
        }
        if recovered {
            let _ = store.save();
        }
        Ok(store)
    }

    pub fn save(&self) -> Result<()> {
        let serialized = serde_json::to_string(&self.state)?;
        let enc = self.cipher.encrypt_text(&serialized)?;
        write_file_atomic(&self.file_path, &enc)
    }

    /// Snapshot and encrypt off-lock for background/debounced persistence without blocking live ASR.
    pub fn snapshot_serialized(&self) -> Result<(PathBuf, LocalDataCipher, String)> {
        let serialized = serde_json::to_string(&self.state)?;
        Ok((self.file_path.clone(), self.cipher.clone(), serialized))
    }

    pub fn save_personal_source_content(&self, source_id: &str, content_hash: &str, content: &str) -> Result<()> {
        let path = self
            .data_dir
            .join("personal-materials")
            .join(format!("{}-{}.bin", source_id, content_hash));
        let enc = self.cipher.encrypt_bytes(content.as_bytes())?;
        write_file_atomic(&path, &enc)
    }

    pub fn load_personal_source_content(&self, source_id: &str, content_hash: &str) -> Result<String> {
        let path = self
            .data_dir
            .join("personal-materials")
            .join(format!("{}-{}.bin", source_id, content_hash));
        let raw = fs::read(&path).with_context(|| format!("missing material {}", path.display()))?;
        self.cipher.decrypt_text(&raw)
    }

    pub fn default_personal_profile_id(&self) -> Option<String> {
        let lib = &self.state.personal_library;
        if let Some(active_id) = &lib.active_profile_id {
            if let Some(p) = lib.profiles.iter().find(|p| &p.id == active_id) {
                if p.role.as_deref() != Some("shared_bagu") {
                    return Some(p.id.clone());
                }
            }
        }
        lib.profiles
            .iter()
            .find(|p| p.role.as_deref() != Some("shared_bagu"))
            .or_else(|| lib.profiles.first())
            .map(|p| p.id.clone())
    }

    pub fn shared_bagu_profile_id(&self) -> Option<String> {
        let lib = &self.state.personal_library;
        lib.profiles
            .iter()
            .find(|p| p.role.as_deref() == Some("shared_bagu") || p.name.contains("八股"))
            .or_else(|| {
                lib.profiles.iter().find(|p| {
                    lib.cards.iter().any(|c| {
                        c.profile_id == p.id
                            && c.project
                                .as_deref()
                                .map(|pr| pr.starts_with("bagu-"))
                                .unwrap_or(false)
                    })
                })
            })
            .map(|p| p.id.clone())
    }

    pub fn usable_cards_for_profile(&self, profile_id: &str) -> Vec<&PersonalCard> {
        let active_sources: HashMap<&str, &str> = self
            .state
            .personal_library
            .sources
            .iter()
            .filter(|s| s.profile_id == profile_id && s.deleted_at.is_none())
            .map(|s| (s.id.as_str(), s.content_hash.as_str()))
            .collect();

        self.state
            .personal_library
            .cards
            .iter()
            .filter(|c| {
                c.profile_id == profile_id
                    && matches!(c.status.as_str(), "ready" | "confirmed")
                    && (c.source_id.is_empty()
                        || active_sources.get(c.source_id.as_str()).copied()
                            == Some(c.source_hash.as_str()))
            })
            .collect()
    }

    pub fn format_profile_context(&self, profile_id: Option<&str>) -> String {
        let Some(pid) = profile_id else {
            return String::new();
        };
        let Some(p) = self
            .state
            .personal_library
            .profiles
            .iter()
            .find(|p| p.id == pid)
        else {
            return String::new();
        };
        let mut lines = vec![
            "用户自行维护的个人档案：".to_string(),
            format!("姓名/称呼：{}", p.name),
            format!(
                "目标岗位：{}",
                if p.target_role.trim().is_empty() {
                    "未填写"
                } else {
                    p.target_role.trim()
                }
            ),
        ];
        if !p.background.trim().is_empty() {
            lines.push(format!("背景：{}", p.background.trim()));
        }
        if !p.confirmed_experience.trim().is_empty() {
            lines.push(format!("用户确认的经历和职责：{}", p.confirmed_experience.trim()));
        }
        lines.push("引用知识卡时遵守材料归属：参考论文、开源代码和 AI 摘要不能当作用户本人的工作经历；个人贡献只使用用户明确提供的简历自述、档案职责或用户确认的个人卡。".to_string());
        lines.join("\n")
    }

    pub fn workspace_resume_and_jd(&self, workspace_id: Option<&str>) -> (String, String) {
        let Some(ws_id) = workspace_id else {
            return (String::new(), String::new());
        };
        let Some(bundle) = self.state.workspace_materials.get(ws_id) else {
            return (String::new(), String::new());
        };
        let resume = bundle
            .get("hydrated")
            .and_then(|h| h.get("resume"))
            .and_then(|r| r.get("rawContent"))
            .and_then(|v| v.as_str())
            .or_else(|| bundle.get("resumeText").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let jd = bundle
            .get("hydrated")
            .and_then(|h| h.get("jobDescription"))
            .and_then(|r| r.get("rawContent"))
            .and_then(|v| v.as_str())
            .or_else(|| bundle.get("jobDescriptionText").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        (resume, jd)
    }

    pub fn create_workspace(&mut self, name: Option<String>, personal_profile_id: Option<String>) -> Result<WorkspaceRecord> {
        let now = iso_now();
        let id = Uuid::new_v4().to_string();
        let pid = personal_profile_id.or_else(|| self.default_personal_profile_id());
        let ws_name = name
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("面试准备 · {}", self.state.workspaces.len() + 1));
        let ws = WorkspaceRecord {
            id: id.clone(),
            name: ws_name,
            role_track_id: None,
            personal_profile_id: pid.clone(),
            created_at: now.clone(),
            updated_at: now.clone(),
            extra: Map::new(),
        };

        let mut resume_val = Value::Null;
        let mut resume_id = Value::Null;
        if let Some(ref profile_id) = pid {
            if let Some(p) = self
                .state
                .personal_library
                .profiles
                .iter()
                .find(|x| &x.id == profile_id)
            {
                if let Some(dr) = &p.default_resume {
                    if dr.get("rawContent").and_then(|v| v.as_str()).is_some() {
                        resume_val = dr.clone();
                        resume_id = dr.get("id").cloned().unwrap_or(Value::Null);
                    }
                }
            }
        }

        self.state.workspace_materials.insert(
            id.clone(),
            serde_json::json!({
                "preparation": { "revision": 1, "skippedKnowledgeBases": false },
                "material": {
                    "workspaceId": id,
                    "language": "zh-CN",
                    "answerLanguage": "zh-CN",
                    "resumeId": resume_id,
                    "jobDescriptionId": Value::Null,
                    "customInstructions": Value::Null,
                    "knowledgeBaseIds": [],
                    "createdAt": now,
                    "updatedAt": now,
                },
                "hydrated": {
                    "language": "zh-CN",
                    "resume": resume_val,
                    "jobDescription": Value::Null,
                    "customInstructions": Value::Null,
                }
            }),
        );
        self.state.workspace_histories.insert(
            id.clone(),
            serde_json::json!({ "runs": [], "messages": [], "attachments": [] }),
        );
        self.state.workspace_cards.insert(id, Vec::new());
        self.state.workspaces.push(ws.clone());
        self.save()?;
        Ok(ws)
    }

    pub fn create_interview(
        &mut self,
        workspace_id: Option<String>,
        title: Option<String>,
        language: Option<String>,
    ) -> Result<InterviewRecord> {
        let now = iso_now();
        let profile_id = workspace_id
            .as_deref()
            .and_then(|wid| {
                self.state
                    .workspaces
                    .iter()
                    .find(|w| w.id == wid)
                    .and_then(|w| w.personal_profile_id.clone())
            })
            .or_else(|| self.default_personal_profile_id());
        let iv = InterviewRecord {
            id: Uuid::new_v4().to_string(),
            workspace_id,
            personal_profile_id: profile_id,
            title: title
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| format!("实时面试 · {}", Utc::now().format("%m-%d %H:%M"))),
            language: language.unwrap_or_else(|| "zh-CN".to_string()),
            status: "in_progress".to_string(),
            start_at: now.clone(),
            end_at: None,
            created_at: now.clone(),
            updated_at: now,
            deleted_at: None,
            duration_seconds: None,
            review_notes: None,
            transcripts: Vec::new(),
            answers: Vec::new(),
            answer_attempts: Vec::new(),
            extra: Map::new(),
        };
        self.state.interviews.push(iv.clone());
        self.save()?;
        Ok(iv)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn get_interview(&self, id: &str) -> Result<&InterviewRecord> {
        self.state
            .interviews
            .iter()
            .find(|i| i.id == id)
            .ok_or_else(|| anyhow!("面试记录不存在。"))
    }
}
