//! High-speed compiled Rust Hybrid Knowledge Index (`knowledge-index.json`).
//! - 100% compatible with existing encrypted `.local/Cheater/replica-service/knowledge-index.json`
//!   including `"i16:<base64>"` packed 1024-dim unit vectors and curated card multi-vector anchors!
//! - Sub-2ms CJK-bigram + ASCII BM25 lexical retrieval (`search_fast`)
//! - Dense cosine similarity + Reciprocal Rank Fusion (`search_hybrid`)
//! - Verified curated card fast-hit matching in `quick` / `standard` / `deep` spoken lengths
//! - Curated knowledge package import & line-level provenance validation.

use crate::crypto::{sanitize_json_lone_surrogates, write_file_atomic, LocalDataCipher};
use crate::store::{iso_now, PersonalCard, PersonalSource, ReplicaDataStore, SpokenAnswers};
use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

const COMPACT_VEC_I16_PREFIX: &str = "i16:";
const MAX_CHUNK_CHARS: usize = 1_200;
const OVERLAP_CHARS: usize = 180;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorEmbedding {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub weight: Option<f32>,
    #[serde(default)]
    pub vector: Value,
    #[serde(skip)]
    pub unpacked: Option<Vec<f32>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedChunk {
    pub id: String,
    #[serde(default)]
    pub knowledge_base_id: Option<String>,
    #[serde(default)]
    pub document_id: String,
    #[serde(default)]
    pub document_name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub source_path: Option<String>,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub ordinal: usize,
    #[serde(default)]
    pub source_type: String,
    #[serde(default)]
    pub embedding: Value,
    #[serde(default)]
    pub embedding_model: Option<String>,
    #[serde(default)]
    pub anchor_embeddings: Option<Vec<AnchorEmbedding>>,
    #[serde(skip)]
    pub unpacked_embedding: Option<Vec<f32>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedDocument {
    pub document_id: String,
    #[serde(default)]
    pub knowledge_base_id: Option<String>,
    #[serde(default)]
    pub document_name: String,
    #[serde(default)]
    pub media_type: Option<String>,
    #[serde(default)]
    pub source_type: String,
    #[serde(default)]
    pub metadata: Value,
    #[serde(default)]
    pub chunks: Vec<IndexedChunk>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeIndexState {
    #[serde(default = "default_idx_ver")]
    pub version: u32,
    #[serde(default)]
    pub documents: HashMap<String, IndexedDocument>,
    #[serde(default)]
    pub pending_document_replacements: HashMap<String, Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_idx_ver() -> u32 {
    1
}

impl Default for KnowledgeIndexState {
    fn default() -> Self {
        Self {
            version: 1,
            documents: HashMap::new(),
            pending_document_replacements: HashMap::new(),
            extra: Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub chunk_id: String,
    pub document_id: String,
    pub document_name: String,
    pub title: String,
    pub content: String,
    pub source_type: String,
    pub score: f64,
    pub semantic_score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_semantic_score: Option<f64>,
    #[serde(default)]
    pub follow_up_only_match: bool,
    pub curated_answer: Option<CuratedAnswerHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CuratedAnswerHit {
    pub card_id: String,
    pub title: String,
    pub project: String,
    pub question: String,
    pub summary: String,
    pub spoken_answers: Option<SpokenAnswers>,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub follow_ups: Vec<String>,
    pub kind: String,
    #[serde(default)]
    pub status: String,
    pub contribution_status: Option<String>,
    #[serde(default)]
    pub direct_answer: Option<bool>,
}

struct PreparedLexicalChunk {
    doc_id: String,
    chunk_idx: usize,
    length: usize,
    freqs: HashMap<String, u32>,
    title_tokens: HashSet<String>,
    anchor_sets: Vec<HashSet<String>>,
    is_curated: bool,
    is_non_answer_personal: bool,
}

/// Locate the true curated answer chunk index inside a multi-chunk `personal-card` document.
/// In v0.8 indices, chunks[0] is typically an attribution header while chunks[1] or chunks[2]
/// carries the spoken answer, `embedding`, and multi-vector `anchorEmbeddings`.
pub fn find_curated_answer_chunk_idx(doc: &IndexedDocument) -> Option<usize> {
    let curated = doc.metadata.get("curatedAnswer")?;
    if doc.chunks.is_empty() {
        return None;
    }
    if let Some(idx) = doc
        .chunks
        .iter()
        .position(|c| c.anchor_embeddings.as_ref().is_some_and(|a| !a.is_empty()))
    {
        return Some(idx);
    }
    if let Some(idx) = doc.chunks.iter().position(|c| c.unpacked_embedding.is_some()) {
        return Some(idx);
    }
    if let Some(ans) = curated
        .get("answer")
        .or_else(|| curated.get("summary"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.chars().count() >= 12)
    {
        let probe: String = ans.chars().take(60).collect();
        if let Some(idx) = doc.chunks.iter().position(|c| c.content.contains(&probe)) {
            return Some(idx);
        }
    }
    Some(0)
}

pub struct KnowledgeIndex {
    file_path: PathBuf,
    cipher: LocalDataCipher,
    pub state: KnowledgeIndexState,
    lexical_docs: Vec<PreparedLexicalChunk>,
    avg_doc_len: f64,
    doc_freqs: HashMap<String, usize>,
}

impl KnowledgeIndex {
    pub fn initialize(file_path: PathBuf, cipher: LocalDataCipher) -> Result<Self> {
        let mut state = if file_path.exists() {
            let raw = fs::read(&file_path)
                .with_context(|| format!("failed to read {}", file_path.display()))?;
            let plain = cipher
                .decrypt_text(&raw)
                .context("知识库索引无法解密；已停止启动以避免覆盖原索引。")?;
            let sanitized = sanitize_json_lone_surrogates(&plain);
            serde_json::from_str::<KnowledgeIndexState>(&sanitized)
                .context("知识库索引 JSON 解析失败；已停止启动以避免覆盖原索引。")?
        } else {
            KnowledgeIndexState::default()
        };
        unpack_all_vectors(&mut state);
        let mut idx = Self {
            file_path,
            cipher,
            state,
            lexical_docs: Vec::new(),
            avg_doc_len: 1.0,
            doc_freqs: HashMap::new(),
        };
        idx.rebuild_lexical_cache();
        Ok(idx)
    }

    pub fn document_count(&self) -> usize {
        self.state.documents.len()
    }

    pub fn chunk_count(&self) -> usize {
        self.lexical_docs.len()
    }

    pub fn persist(&self) -> Result<()> {
        let serialized = serde_json::to_string(&self.state)?;
        let enc = self.cipher.encrypt_text(&serialized)?;
        write_file_atomic(&self.file_path, &enc)
    }

    pub fn rebuild_lexical_cache(&mut self) {
        self.lexical_docs.clear();
        self.doc_freqs.clear();
        let mut total_len = 0usize;

        for (doc_id, doc) in &self.state.documents {
            let curated = doc.metadata.get("curatedAnswer");
            let answer_chunk_idx = find_curated_answer_chunk_idx(doc);
            for (ci, chunk) in doc.chunks.iter().enumerate() {
                let is_curated = answer_chunk_idx == Some(ci);
                let is_non_answer_personal =
                    curated.is_some() && doc.source_type == "personal-card" && !is_curated;
                let mut combined = format!("{} {}", chunk.title, chunk.content);
                let mut anchor_sets = Vec::new();
                if is_curated {
                    if let Some(ca) = curated {
                        if let Some(t) = ca.get("title").and_then(|v| v.as_str()) {
                            combined.push(' ');
                            combined.push_str(t);
                        }
                        if let Some(q) = ca.get("question").and_then(|v| v.as_str()) {
                            combined.push(' ');
                            combined.push_str(q);
                            let set: HashSet<String> = tokenize_query(q).into_iter().collect();
                            if set.len() >= 2 {
                                anchor_sets.push(set);
                            }
                        }
                        if let Some(aliases) = ca.get("aliases").and_then(|v| v.as_array()) {
                            for a in aliases.iter().filter_map(|v| v.as_str()) {
                                combined.push(' ');
                                combined.push_str(a);
                                let set: HashSet<String> = tokenize_query(a).into_iter().collect();
                                if set.len() >= 2 {
                                    anchor_sets.push(set);
                                }
                            }
                        }
                    }
                }
                let tokens = tokenize_query(&combined);
                let mut freqs: HashMap<String, u32> = HashMap::new();
                for tok in &tokens {
                    *freqs.entry(tok.clone()).or_insert(0) += 1;
                }
                for unique_tok in freqs.keys() {
                    *self.doc_freqs.entry(unique_tok.clone()).or_insert(0) += 1;
                }
                let mut title_text = chunk.title.clone();
                if is_curated {
                    if let Some(t) = curated.and_then(|ca| ca.get("title")).and_then(|v| v.as_str()) {
                        title_text.push(' ');
                        title_text.push_str(t);
                    }
                }
                let title_tokens: HashSet<String> = tokenize_query(&title_text).into_iter().collect();
                total_len += tokens.len();
                self.lexical_docs.push(PreparedLexicalChunk {
                    doc_id: doc_id.clone(),
                    chunk_idx: ci,
                    length: tokens.len().max(1),
                    freqs,
                    title_tokens,
                    anchor_sets,
                    is_curated,
                    is_non_answer_personal,
                });
            }
        }

        self.avg_doc_len = if self.lexical_docs.is_empty() {
            1.0
        } else {
            (total_len as f64 / self.lexical_docs.len() as f64).max(1.0)
        };
    }

    /// Ultra-fast (<2ms) local BM25 search, optionally filtered by allowed document IDs.
    pub fn search_fast(
        &self,
        query: &str,
        allowed_doc_ids: Option<&HashSet<String>>,
        limit: usize,
    ) -> Vec<SearchHit> {
        let raw_terms = tokenize_query(query);
        let terms: Vec<String> = {
            let mut seen = HashSet::new();
            raw_terms
                .into_iter()
                .filter(|t| seen.insert(t.clone()))
                .collect()
        };
        if terms.is_empty() || self.lexical_docs.is_empty() {
            return Vec::new();
        }
        let q_set: HashSet<String> = terms.iter().cloned().collect();
        let n_docs = self.lexical_docs.len() as f64;
        let mut scored: Vec<(f64, &PreparedLexicalChunk)> = Vec::new();

        for ldoc in &self.lexical_docs {
            if let Some(allow) = allowed_doc_ids {
                if !allow.contains(&ldoc.doc_id) {
                    continue;
                }
            }
            let mut score = 0.0_f64;
            let mut title_hit = false;
            for term in &terms {
                let Some(&tf) = ldoc.freqs.get(term) else {
                    continue;
                };
                let df = *self.doc_freqs.get(term).unwrap_or(&1) as f64;
                let idf = (1.0 + (n_docs - df + 0.5) / (df + 0.5)).ln();
                let f = tf as f64;
                score += idf * ((f * 2.45) / (f + 1.45 * (0.28 + 0.72 * ldoc.length as f64 / self.avg_doc_len)));
                if ldoc.title_tokens.contains(term) {
                    title_hit = true;
                }
            }
            if score <= 0.0 {
                continue;
            }
            let mut mult = if title_hit { 1.22 } else { 1.0 };
            if !ldoc.anchor_sets.is_empty() && q_set.len() >= 2 {
                let mut best_alias = 0.0_f64;
                for aset in &ldoc.anchor_sets {
                    let hits = q_set.intersection(aset).count();
                    if hits >= 2 {
                        let qc = hits as f64 / q_set.len() as f64;
                        let ac = hits as f64 / aset.len() as f64;
                        let f1 = (2.0 * qc * ac) / (qc + ac).max(1e-6);
                        best_alias = best_alias.max(f1.max(ac * 0.92));
                    }
                }
                if best_alias > 0.0 {
                    mult *= 1.0 + 0.65 * best_alias;
                }
            }
            if ldoc.is_curated {
                mult *= 1.12;
            } else if ldoc.is_non_answer_personal {
                mult *= 0.62;
            }
            scored.push((score * mult, ldoc));
        }

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut out = Vec::with_capacity(limit);
        let mut per_doc: HashMap<&str, usize> = HashMap::new();
        for (score, ldoc) in scored {
            if out.len() >= limit {
                break;
            }
            let max_per_doc = if ldoc.is_curated || ldoc.is_non_answer_personal {
                1
            } else {
                2
            };
            let entry = per_doc.entry(ldoc.doc_id.as_str()).or_insert(0);
            if *entry >= max_per_doc {
                continue;
            }
            if let Some(hit) = self.build_hit(&ldoc.doc_id, ldoc.chunk_idx, score, None, None, false) {
                *entry += 1;
                out.push(hit);
            }
        }
        out
    }

    /// Hybrid BM25 + Dense Cosine RRF search using a precomputed unit-normalized query embedding.
    /// Separates direct primary/alias anchor similarity from `followup` anchor similarity so
    /// follow-up questions retrieve parent cards as context without falsely triggering direct hits.
    pub fn search_hybrid(
        &self,
        query: &str,
        query_vec: Option<&[f32]>,
        allowed_doc_ids: Option<&HashSet<String>>,
        limit: usize,
    ) -> Vec<SearchHit> {
        let lexical = self.search_fast(query, allowed_doc_ids, 60);
        let Some(qvec) = query_vec else {
            return lexical.into_iter().take(limit).collect();
        };
        if qvec.len() < 2 {
            return lexical.into_iter().take(limit).collect();
        }

        // (rank_sem, direct_sem, follow_up_only, doc_id, chunk_idx)
        let mut sem_scored: Vec<(f64, f64, bool, String, usize)> = Vec::new();
        for (doc_id, doc) in &self.state.documents {
            if let Some(allow) = allowed_doc_ids {
                if !allow.contains(doc_id) {
                    continue;
                }
            }
            for (ci, chunk) in doc.chunks.iter().enumerate() {
                let mut best_direct = chunk
                    .unpacked_embedding
                    .as_deref()
                    .filter(|v| v.len() == qvec.len())
                    .map(|v| dot_f32(qvec, v) as f64)
                    .unwrap_or(0.0);
                let mut best_fu_raw = f64::NEG_INFINITY;
                let mut best_fu_weighted = f64::NEG_INFINITY;

                if let Some(anchors) = &chunk.anchor_embeddings {
                    for a in anchors {
                        if let Some(av) = a.unpacked.as_deref() {
                            if av.len() == qvec.len() {
                                let raw_sim = dot_f32(qvec, av) as f64;
                                let is_fu = a.kind.as_deref() == Some("followup");
                                let default_w = if is_fu { 0.82 } else { 1.0 };
                                let w = a
                                    .weight
                                    .filter(|w| w.is_finite())
                                    .map(|w| w as f64)
                                    .unwrap_or(default_w);
                                let weighted = raw_sim * w;
                                if is_fu {
                                    best_fu_raw = best_fu_raw.max(raw_sim);
                                    best_fu_weighted = best_fu_weighted.max(weighted);
                                } else {
                                    best_direct = best_direct.max(weighted);
                                }
                            }
                        }
                    }
                }
                let follow_up_only = best_fu_raw > best_direct + 0.045
                    && (best_fu_weighted > best_direct || best_fu_raw >= 0.88);
                let rank_sem = if follow_up_only {
                    (best_direct * 0.88)
                        .max(best_fu_weighted.min(best_direct * 0.45 + best_fu_raw * 0.36))
                } else {
                    best_direct.max(best_fu_weighted)
                };
                if rank_sem > 0.25 {
                    sem_scored.push((rank_sem, best_direct, follow_up_only, doc_id.clone(), ci));
                }
            }
        }
        sem_scored.sort_by(|a, b| b.0.total_cmp(&a.0));

        // Reciprocal Rank Fusion (0.44 lexical + 0.56 semantic)
        // (rrf_score, rank_sem, direct_sem, follow_up_only, doc_id, chunk_idx)
        type RrfEntry = (f64, Option<f64>, Option<f64>, bool, String, usize);
        let mut rrf: HashMap<String, RrfEntry> = HashMap::new();
        for (rank, hit) in lexical.iter().enumerate() {
            let key = hit.chunk_id.clone();
            let ci = self
                .state
                .documents
                .get(&hit.document_id)
                .and_then(|d| d.chunks.iter().position(|c| c.id == hit.chunk_id))
                .unwrap_or(0);
            rrf.insert(
                key,
                (
                    0.44 / (61.0 + rank as f64),
                    None,
                    None,
                    false,
                    hit.document_id.clone(),
                    ci,
                ),
            );
        }
        for (rank, (rank_sem, direct_sem, follow_up_only, doc_id, ci)) in
            sem_scored.into_iter().take(60).enumerate()
        {
            if let Some(doc) = self.state.documents.get(&doc_id) {
                if let Some(chunk) = doc.chunks.get(ci) {
                    let entry = rrf.entry(chunk.id.clone()).or_insert((
                        0.0,
                        Some(rank_sem),
                        if direct_sem > 0.0 { Some(direct_sem) } else { None },
                        follow_up_only,
                        doc_id.clone(),
                        ci,
                    ));
                    entry.0 += 0.56 / (61.0 + rank as f64);
                    if !follow_up_only && direct_sem >= 0.64 {
                        entry.0 += direct_sem * 0.005;
                    }
                    entry.1 = Some(rank_sem);
                    entry.2 = if direct_sem > 0.0 {
                        Some(direct_sem)
                    } else {
                        entry.2
                    };
                    entry.3 = follow_up_only;
                }
            }
        }

        let mut merged: Vec<RrfEntry> = rrf.into_values().collect();
        merged.sort_by(|a, b| b.0.total_cmp(&a.0));

        // Cap chunks per document so multi-chunk cards/sources never crowd out competing documents
        let mut out = Vec::with_capacity(limit);
        let mut per_doc: HashMap<String, usize> = HashMap::new();
        for (score, sem, direct_sem, follow_up_only, doc_id, ci) in merged {
            if out.len() >= limit {
                break;
            }
            let is_card_doc = self
                .state
                .documents
                .get(&doc_id)
                .map(|d| d.source_type == "personal-card")
                .unwrap_or(false);
            let max_per_doc = if is_card_doc { 1 } else { 2 };
            let count = per_doc.entry(doc_id.clone()).or_insert(0);
            if *count >= max_per_doc {
                continue;
            }
            if let Some(hit) = self.build_hit(&doc_id, ci, score, sem, direct_sem, follow_up_only) {
                *count += 1;
                out.push(hit);
            }
        }
        out
    }

    fn build_hit(
        &self,
        doc_id: &str,
        chunk_idx: usize,
        score: f64,
        semantic_score: Option<f64>,
        direct_semantic_score: Option<f64>,
        follow_up_only_match: bool,
    ) -> Option<SearchHit> {
        let doc = self.state.documents.get(doc_id)?;
        let chunk = doc.chunks.get(chunk_idx)?;
        let curated_answer = doc.metadata.get("curatedAnswer").map(|ca| CuratedAnswerHit {
            card_id: doc_id.strip_prefix("personal-").unwrap_or(doc_id).to_string(),
            title: ca
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&chunk.title)
                .to_string(),
            project: ca
                .get("project")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            question: ca
                .get("question")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            summary: ca
                .get("answer")
                .or_else(|| ca.get("summary"))
                .and_then(|v| v.as_str())
                .unwrap_or(&chunk.content)
                .to_string(),
            spoken_answers: ca
                .get("spokenAnswers")
                .and_then(|v| serde_json::from_value::<SpokenAnswers>(v.clone()).ok()),
            aliases: ca
                .get("aliases")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default(),
            follow_ups: ca
                .get("followUps")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default(),
            kind: ca
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("knowledge")
                .to_string(),
            status: ca
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("ready")
                .to_string(),
            contribution_status: ca
                .get("contributionStatus")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            direct_answer: ca.get("directAnswer").and_then(|v| v.as_bool()),
        });

        Some(SearchHit {
            chunk_id: chunk.id.clone(),
            document_id: doc_id.to_string(),
            document_name: doc.document_name.clone(),
            title: chunk.title.clone(),
            content: chunk.content.clone(),
            source_type: doc.source_type.clone(),
            score,
            semantic_score,
            direct_semantic_score,
            follow_up_only_match,
            curated_answer,
        })
    }

    /// Index a plain-text document (or personal card) into the local index and persist atomically.
    #[allow(clippy::too_many_arguments)]
    pub fn index_text_document(
        &mut self,
        doc_id: String,
        kb_id: Option<String>,
        filename: String,
        text: &str,
        source_type: &str,
        metadata: Value,
        embeddings: Option<Vec<Vec<f32>>>,
        embedding_model: Option<String>,
    ) -> Result<usize> {
        let count = self.stage_text_document(
            doc_id,
            kb_id,
            filename,
            text,
            source_type,
            metadata,
            embeddings,
            embedding_model,
        )?;
        self.rebuild_lexical_cache();
        self.persist()?;
        Ok(count)
    }

    /// Stage a document into memory without rebuilding the lexical cache or writing to disk yet.
    /// Call `commit_staged()` once after batching multiple documents/cards!
    #[allow(clippy::too_many_arguments)]
    pub fn stage_text_document(
        &mut self,
        doc_id: String,
        kb_id: Option<String>,
        filename: String,
        text: &str,
        source_type: &str,
        metadata: Value,
        embeddings: Option<Vec<Vec<f32>>>,
        embedding_model: Option<String>,
    ) -> Result<usize> {
        let pieces = chunk_text(text, &filename);
        if pieces.is_empty() {
            bail!("文档没有生成可检索片段。");
        }
        let mut chunks = Vec::with_capacity(pieces.len());
        for (ord, (title, content)) in pieces.into_iter().enumerate() {
            let mut hasher = Sha256::new();
            hasher.update(content.as_bytes());
            let hash_hex = hex::encode(hasher.finalize());
            let vec_opt = embeddings
                .as_ref()
                .and_then(|vs| vs.get(ord))
                .and_then(|v| normalize_unit_vec(v));
            let packed_val = vec_opt
                .as_ref()
                .map(|v| Value::String(pack_unit_vec_i16(v)))
                .unwrap_or(Value::Null);
            chunks.push(IndexedChunk {
                id: format!("{}:{}:{}", doc_id, &hash_hex[..20], ord),
                knowledge_base_id: kb_id.clone(),
                document_id: doc_id.clone(),
                document_name: filename.clone(),
                title,
                source_path: None,
                content,
                ordinal: ord,
                source_type: source_type.to_string(),
                embedding: packed_val,
                embedding_model: if vec_opt.is_some() {
                    embedding_model.clone()
                } else {
                    None
                },
                anchor_embeddings: None,
                unpacked_embedding: vec_opt,
                extra: Map::new(),
            });
        }
        let count = chunks.len();
        self.state.documents.insert(
            doc_id.clone(),
            IndexedDocument {
                document_id: doc_id,
                knowledge_base_id: kb_id,
                document_name: filename,
                media_type: Some("text/plain".to_string()),
                source_type: source_type.to_string(),
                metadata,
                chunks,
                extra: Map::new(),
            },
        );
        Ok(count)
    }

    pub fn commit_staged(&mut self) -> Result<()> {
        self.rebuild_lexical_cache();
        self.persist()
    }

    pub fn remove_document(&mut self, doc_id: &str) -> Result<()> {
        if self.state.documents.remove(doc_id).is_some() {
            self.rebuild_lexical_cache();
            self.persist()?;
        }
        Ok(())
    }

    /// Stage a PersonalCard into memory without persisting yet.
    pub fn stage_personal_card(&mut self, card: &PersonalCard) -> Result<()> {
        let doc_id = format!("personal-{}", card.id);
        let text = format!(
            "# {} {}\n## {}\n{}\n相关问法：{}\n追问：{}\n标签：{}",
            card.project.as_deref().unwrap_or(""),
            card.title,
            card.question,
            card.summary,
            card.aliases.join("；"),
            card.follow_ups.join("；"),
            card.tags.join("、")
        );
        let meta = serde_json::json!({
            "profileId": card.profile_id,
            "project": card.project,
            "curatedAnswer": {
                "title": card.title,
                "project": card.project.clone().unwrap_or_default(),
                "question": card.question,
                "answer": card.summary,
                "spokenAnswers": card.spoken_answers,
                "aliases": card.aliases,
                "followUps": card.follow_ups,
                "kind": card.kind,
                "status": card.status,
                "contributionStatus": card.contribution_status,
                "directAnswer": card.spoken_answers.is_some(),
            }
        });
        let _ = self.stage_text_document(
            doc_id,
            Some(format!("personal-profile-{}", card.profile_id)),
            card.title.clone(),
            &text,
            "personal-card",
            meta,
            None,
            None,
        )?;
        Ok(())
    }

    /// Upsert a PersonalCard into the searchable index immediately.
    pub fn upsert_personal_card(&mut self, card: &PersonalCard) -> Result<()> {
        self.stage_personal_card(card)?;
        self.commit_staged()
    }
}

/// Resolve the set of indexed document IDs allowed for a live interview or workspace session.
/// Allows documents belonging to `active_profile_id`, `shared_bagu_profile_id`, and general/workspace
/// knowledge bases while excluding unrelated personal profiles (as well as stale cards and deleted sources).
/// Returns `None` when every indexed document is allowed (zero filtering overhead).
pub fn resolve_allowed_document_ids(
    store: &ReplicaDataStore,
    index: &KnowledgeIndex,
    active_profile_id: Option<&str>,
) -> Option<HashSet<String>> {
    if index.state.documents.is_empty() {
        return None;
    }

    let mut allowed_profiles: HashSet<&str> = HashSet::new();
    if let Some(pid) = active_profile_id.filter(|s| !s.trim().is_empty()) {
        allowed_profiles.insert(pid);
    }
    let shared_bagu = store.shared_bagu_profile_id();
    if let Some(ref bagu_id) = shared_bagu {
        allowed_profiles.insert(bagu_id.as_str());
    }
    if allowed_profiles.is_empty() {
        return None;
    }

    let mut kb_to_profile: HashMap<String, &str> = HashMap::new();
    for p in &store.state.personal_library.profiles {
        kb_to_profile.insert(format!("personal-profile-{}", p.id), p.id.as_str());
        if let Some(kb_id) = p
            .extra
            .get("knowledgeBaseId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            kb_to_profile.insert(kb_id.to_string(), p.id.as_str());
        }
    }
    for kb in &store.state.knowledge_bases {
        if let (Some(kb_id), Some(pid)) = (
            kb.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
            kb.get("personalProfileId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty()),
        ) {
            kb_to_profile.insert(kb_id.to_string(), pid);
        }
    }

    let mut active_sources: HashMap<(&str, &str), &str> = HashMap::new();
    let mut source_to_profile: HashMap<String, (&str, bool)> = HashMap::new();
    for src in &store.state.personal_library.sources {
        let active = src.deleted_at.is_none();
        if active {
            active_sources.insert((src.profile_id.as_str(), src.id.as_str()), src.content_hash.as_str());
        }
        source_to_profile.insert(format!("source-{}", src.id), (src.profile_id.as_str(), active));
    }

    let mut card_to_profile: HashMap<String, (&str, bool)> = HashMap::new();
    for card in &store.state.personal_library.cards {
        let source_ok = card.source_id.is_empty()
            || active_sources
                .get(&(card.profile_id.as_str(), card.source_id.as_str()))
                .copied()
                == Some(card.source_hash.as_str());
        let usable = matches!(card.status.as_str(), "ready" | "confirmed") && source_ok;
        card_to_profile.insert(format!("personal-{}", card.id), (card.profile_id.as_str(), usable));
    }

    let mut allowed = HashSet::with_capacity(index.state.documents.len());
    for (doc_id, doc) in &index.state.documents {
        if let Some(&(pid, usable)) = card_to_profile.get(doc_id) {
            if usable && allowed_profiles.contains(pid) {
                allowed.insert(doc_id.clone());
            }
            continue;
        }
        if let Some(&(pid, active)) = source_to_profile.get(doc_id) {
            if active && allowed_profiles.contains(pid) {
                allowed.insert(doc_id.clone());
            }
            continue;
        }

        let owner_profile = doc
            .metadata
            .get("profileId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                doc.knowledge_base_id.as_deref().and_then(|kb| {
                    kb.strip_prefix("personal-profile-")
                        .or_else(|| kb_to_profile.get(kb).copied())
                })
            });

        match owner_profile {
            Some(pid) => {
                if allowed_profiles.contains(pid) {
                    allowed.insert(doc_id.clone());
                }
            }
            None => {
                // General or workspace knowledge base document: always allowed
                allowed.insert(doc_id.clone());
            }
        }
    }

    if allowed.len() == index.state.documents.len() {
        None
    } else {
        Some(allowed)
    }
}

/// Fast-match a verified PersonalCard from the active user profile (or shared bagu profile)
/// directly in memory when the interviewer's question closely matches the card's question or aliases.
pub fn match_verified_card_fast<'a>(
    store: &'a ReplicaDataStore,
    profile_id: Option<&str>,
    question: &str,
    answer_length: &str,
) -> Option<(&'a PersonalCard, String, f64)> {
    let q_tokens: HashSet<String> = tokenize_query(question).into_iter().collect();
    if q_tokens.len() < 2 {
        return None;
    }

    let mut candidate_profile_ids = Vec::new();
    if let Some(pid) = profile_id {
        candidate_profile_ids.push(pid.to_string());
    }
    if let Some(bagu) = store.shared_bagu_profile_id() {
        if !candidate_profile_ids.contains(&bagu) {
            candidate_profile_ids.push(bagu);
        }
    }

    let mut best: Option<(&PersonalCard, f64)> = None;
    for pid in &candidate_profile_ids {
        for card in store.usable_cards_for_profile(pid) {
            let mut phrases = Vec::new();
            if !card.question.trim().is_empty() {
                phrases.push(card.question.as_str());
            }
            if !card.title.trim().is_empty() {
                phrases.push(card.title.as_str());
            }
            for a in &card.aliases {
                phrases.push(a.as_str());
            }
            let mut card_best = 0.0_f64;
            for phrase in phrases {
                let p_tokens: HashSet<String> = tokenize_query(phrase).into_iter().collect();
                if p_tokens.len() < 2 {
                    continue;
                }
                let hits = q_tokens.intersection(&p_tokens).count();
                if hits < 2 {
                    continue;
                }
                let qc = hits as f64 / q_tokens.len() as f64;
                let pc = hits as f64 / p_tokens.len() as f64;
                let f1 = (2.0 * qc * pc) / (qc + pc).max(1e-6);
                card_best = card_best.max(f1);
            }
            if card_best >= 0.56 && best.map(|(_, s)| card_best > s).unwrap_or(true) {
                best = Some((card, card_best));
            }
        }
    }

    best.and_then(|(card, score)| {
        let answer_text = card
            .spoken_answers
            .as_ref()
            .and_then(|sa| sa.pick(answer_length))
            .map(|s| s.to_string())
            .unwrap_or_else(|| card.summary.clone());
        if answer_text.trim().is_empty() {
            None
        } else {
            Some((card, answer_text, score))
        }
    })
}

/// Import a curated knowledge package JSON (`{ version: 1, packageId, sources, cards }`)
/// verifying exact quote & line number provenance against source content.
pub fn import_curated_package(
    store: &mut ReplicaDataStore,
    index: &mut KnowledgeIndex,
    profile_id: &str,
    raw_json: &str,
) -> Result<(usize, usize)> {
    let val: Value = serde_json::from_str(raw_json).context("知识包 JSON 格式无效。")?;
    if val.get("version").and_then(|v| v.as_u64()) != Some(1) {
        bail!("不支持的知识包版本（仅支持 version: 1）。");
    }
    let pkg_id = val
        .get("packageId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("知识包缺少 packageId。"))?;
    let sources_arr = val
        .get("sources")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("知识包缺少 sources 数组。"))?;
    let cards_arr = val
        .get("cards")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("知识包缺少 cards 数组。"))?;

    let now = iso_now();
    // Phase 1: Validate all sources and cards in memory BEFORE mutating store (atomic import!)
    let mut staged_sources: Vec<(String, String, String, PersonalSource)> = Vec::new();
    let mut source_map: HashMap<String, (String, String, String)> = HashMap::new();
    for s in sources_arr {
        let key = s
            .get("key")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("来源缺少 key"))?;
        if source_map.contains_key(key) {
            bail!("知识包包含重复来源标识：{}", key);
        }
        let name = s.get("name").and_then(|v| v.as_str()).unwrap_or(key);
        let content = s
            .get("content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("来源 {} 缺少正文", name))?
            .replace("\r\n", "\n");
        let hash = sha256_hex(content.as_bytes());
        let src_id = Uuid::new_v4().to_string();
        let src_rec = PersonalSource {
            id: src_id.clone(),
            profile_id: profile_id.to_string(),
            name: name.to_string(),
            path: s.get("path").and_then(|v| v.as_str()).map(|x| x.to_string()),
            content_hash: hash.clone(),
            relationship: s
                .get("relationship")
                .and_then(|v| v.as_str())
                .unwrap_or("reference")
                .to_string(),
            char_count: Some(content.chars().count()),
            batch_count: Some(1),
            deleted_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            extra: Map::new(),
        };
        source_map.insert(key.to_string(), (src_id.clone(), hash.clone(), content.clone()));
        staged_sources.push((src_id, hash, content, src_rec));
    }

    let mut imported_cards = Vec::new();
    for c in cards_arr {
        let title = c.get("title").and_then(|v| v.as_str()).unwrap_or("未命名卡片");
        let summary = c
            .get("answer")
            .or_else(|| c.get("summary"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if summary.is_empty() {
            continue;
        }
        let question = c.get("question").and_then(|v| v.as_str()).unwrap_or(title);
        let ev_arr = c
            .get("evidence")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .ok_or_else(|| anyhow!("卡片 {} 缺少 evidence", title))?;

        type PrimaryEvidence = (String, String, String, Option<u32>, Option<u32>);
        let mut primary_ev: Option<PrimaryEvidence> = None;
        for ev in ev_arr {
            let skey = ev
                .get("sourceKey")
                .or_else(|| ev.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow!("卡片 {} evidence 缺少 sourceKey", title))?;
            let (src_id, src_hash, src_content) = source_map
                .get(skey)
                .ok_or_else(|| anyhow!("卡片 {} 引用了不存在的来源 {}", title, skey))?;
            let quote = ev
                .get("quote")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace("\r\n", "\n");
            let start_line = ev.get("startLine").and_then(|v| v.as_u64()).map(|n| n as usize);
            let end_line = ev.get("endLine").and_then(|v| v.as_u64()).map(|n| n as usize);
            let lines: Vec<&str> = src_content.split('\n').collect();
            let quote_valid = if let (Some(sl), Some(el)) = (start_line, end_line) {
                sl >= 1 && el >= sl && el <= lines.len() && lines[sl - 1..el].join("\n").contains(&quote)
            } else {
                src_content.contains(&quote)
            };
            if quote.chars().count() < 12 || !quote_valid {
                bail!("卡片 {} 的原文引用或行号无法在来源中精确匹配。", title);
            }
            if primary_ev.is_none() {
                primary_ev = Some((
                    src_id.clone(),
                    src_hash.clone(),
                    quote,
                    start_line.map(|n| n as u32),
                    end_line.map(|n| n as u32),
                ));
            }
        }
        let (src_id, src_hash, quote, line_start, line_end) = primary_ev.unwrap();

        let card_id = c
            .get("id")
            .and_then(|v| v.as_str())
            .map(|id| sha256_hex(format!("{}:{}:{}", profile_id, pkg_id, id).as_bytes())[..32].to_string())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let spoken_answers = c
            .get("spokenAnswers")
            .and_then(|v| serde_json::from_value::<SpokenAnswers>(v.clone()).ok());
        let card = PersonalCard {
            id: card_id,
            profile_id: profile_id.to_string(),
            source_id: src_id,
            source_hash: src_hash,
            title: title.to_string(),
            summary: summary.to_string(),
            quote,
            question: question.to_string(),
            project: Some(
                c.get("project")
                    .and_then(|v| v.as_str())
                    .unwrap_or(pkg_id)
                    .to_string(),
            ),
            kind: c
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("knowledge")
                .to_string(),
            category: "project".to_string(),
            status: "ready".to_string(),
            contribution_status: c
                .get("contributionStatus")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            relationship: Some("reference".to_string()),
            origin: Some("codex_curated_with_sources".to_string()),
            spoken_answers,
            aliases: json_str_array(c.get("aliases")),
            follow_ups: json_str_array(c.get("followUps")),
            uncertainties: json_str_array(c.get("uncertainties")),
            tags: json_str_array(c.get("tags")),
            evidence: None,
            line_start,
            line_end,
            created_at: now.clone(),
            updated_at: now.clone(),
            extra: Map::new(),
        };
        imported_cards.push(card);
    }

    // Phase 2: All validations passed — persist atomically in ONE store save + ONE index rebuild/save!
    for (src_id, hash, content, src_rec) in staged_sources {
        store.save_personal_source_content(&src_id, &hash, &content)?;
        store.state.personal_library.sources.push(src_rec);
    }
    for card in &imported_cards {
        // Deduplicate deterministic card IDs on package re-import
        store.state.personal_library.cards.retain(|old| old.id != card.id);
        store.state.personal_library.cards.push(card.clone());
    }
    store.save()?;
    for card in &imported_cards {
        let _ = index.stage_personal_card(card);
    }
    index.commit_staged()?;
    Ok((sources_arr.len(), imported_cards.len()))
}

fn json_str_array(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

pub fn tokenize_query(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii = String::new();
    let mut cjk = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        let clean = buf.trim_matches(|c: char| matches!(c, '.' | '_' | '-'));
        if clean.len() >= 2 {
            out.push(clean.to_ascii_lowercase());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, out: &mut Vec<String>| {
        if buf.len() == 1 {
            out.push(buf[0].to_string());
        } else if buf.len() >= 2 {
            for w in buf.windows(2) {
                out.push(w.iter().collect());
            }
        }
        buf.clear();
    };

    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '+' | '.' | '#') {
            if !cjk.is_empty() {
                flush_cjk(&mut cjk, &mut tokens);
            }
            ascii.push(ch);
        } else if matches!(ch as u32, 0x4E00..=0x9FFF) {
            if !ascii.is_empty() {
                flush_ascii(&mut ascii, &mut tokens);
            }
            cjk.push(ch);
        } else {
            if !ascii.is_empty() {
                flush_ascii(&mut ascii, &mut tokens);
            }
            if !cjk.is_empty() {
                flush_cjk(&mut cjk, &mut tokens);
            }
        }
    }
    if !ascii.is_empty() {
        flush_ascii(&mut ascii, &mut tokens);
    }
    if !cjk.is_empty() {
        flush_cjk(&mut cjk, &mut tokens);
    }
    tokens
}

pub fn chunk_text(text: &str, default_title: &str) -> Vec<(String, String)> {
    let chars: Vec<char> = text.trim().chars().collect();
    if chars.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let mut end = (start + MAX_CHUNK_CHARS).min(chars.len());
        if end < chars.len() {
            // Try to break on newline near end
            for back in 0..240 {
                if end - back <= start + 300 {
                    break;
                }
                if chars[end - back] == '\n' {
                    end -= back;
                    break;
                }
            }
        }
        let slice: String = chars[start..end].iter().collect();
        let trimmed = slice.trim().to_string();
        if !trimmed.is_empty() {
            let title = trimmed
                .lines()
                .next()
                .map(|l| l.trim_start_matches('#').trim())
                .filter(|l| !l.is_empty() && l.chars().count() <= 80)
                .unwrap_or(default_title)
                .to_string();
            out.push((title, trimmed));
        }
        if end >= chars.len() {
            break;
        }
        start = end.saturating_sub(OVERLAP_CHARS);
    }
    out
}

pub fn unpack_unit_vec_i16(val: &Value) -> Option<Vec<f32>> {
    if let Some(arr) = val.as_array() {
        let vec: Vec<f32> = arr
            .iter()
            .filter_map(|v| v.as_f64().map(|f| f as f32))
            .collect();
        return if vec.len() >= 2 { Some(vec) } else { None };
    }
    let s = val.as_str()?;
    let b64 = s.strip_prefix(COMPACT_VEC_I16_PREFIX)?;
    let bytes = B64.decode(b64).ok()?;
    let len = bytes.len() / 2;
    if len < 2 {
        return None;
    }
    let mut out = Vec::with_capacity(len);
    for pair in bytes.as_chunks::<2>().0 {
        let v = i16::from_le_bytes(*pair) as f32 / 32767.0;
        out.push(v);
    }
    Some(out)
}

pub fn pack_unit_vec_i16(vec: &[f32]) -> String {
    let mut bytes = Vec::with_capacity(vec.len() * 2);
    for &v in vec {
        let q = (v * 32767.0).round().clamp(-32767.0, 32767.0) as i16;
        bytes.extend_from_slice(&q.to_le_bytes());
    }
    format!("{}{}", COMPACT_VEC_I16_PREFIX, B64.encode(&bytes))
}

pub fn normalize_unit_vec(vec: &[f32]) -> Option<Vec<f32>> {
    if vec.len() < 2 {
        return None;
    }
    let mag = vec.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>().sqrt();
    if !mag.is_finite() || mag <= 1e-9 {
        return None;
    }
    Some(vec.iter().map(|v| (*v as f64 / mag) as f32).collect())
}

fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

fn unpack_all_vectors(state: &mut KnowledgeIndexState) {
    for doc in state.documents.values_mut() {
        for chunk in &mut doc.chunks {
            chunk.unpacked_embedding = unpack_unit_vec_i16(&chunk.embedding);
            if let Some(anchors) = &mut chunk.anchor_embeddings {
                for a in anchors {
                    a.unpacked = unpack_unit_vec_i16(&a.vector);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::OsCryptStore;
    use tempfile::tempdir;

    #[test]
    fn i16_vector_pack_unpack_roundtrip_is_accurate() {
        let orig = normalize_unit_vec(&[0.6, -0.8, 0.0, 0.25]).unwrap();
        let packed = pack_unit_vec_i16(&orig);
        assert!(packed.starts_with("i16:"));
        let unpacked = unpack_unit_vec_i16(&Value::String(packed)).unwrap();
        assert_eq!(orig.len(), unpacked.len());
        for (a, b) in orig.iter().zip(unpacked.iter()) {
            assert!((a - b).abs() < 1e-4);
        }
    }

    #[test]
    fn bm25_and_hybrid_search_rank_relevant_chunks_first() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let cipher = LocalDataCipher::initialize(dir.path().join("key.json"), &crypt).unwrap();
        let mut idx = KnowledgeIndex::initialize(dir.path().join("idx.json"), cipher).unwrap();
        idx.index_text_document(
            "doc-redis".to_string(),
            None,
            "Redis 缓存.md".to_string(),
            "Redis 缓存穿透是指查询一个数据库里根本不存在的 key，每次请求都会穿透缓存打到 DB，常用布隆过滤器或缓存空对象防护。",
            "text",
            Value::Null,
            Some(vec![vec![1.0, 0.0, 0.0, 0.0]]),
            Some("test-emb".to_string()),
        )
        .unwrap();
        idx.index_text_document(
            "doc-tcp".to_string(),
            None,
            "TCP 网络.md".to_string(),
            "TCP 三次握手用来同步双方初始序列号 ISN 并防止历史失效连接请求造成资源浪费。",
            "text",
            Value::Null,
            Some(vec![vec![0.0, 1.0, 0.0, 0.0]]),
            Some("test-emb".to_string()),
        )
        .unwrap();

        let fast = idx.search_fast("Redis 缓存穿透怎么防", None, 5);
        assert_eq!(fast[0].document_id, "doc-redis");

        let hybrid = idx.search_hybrid("TCP 握手原理", Some(&[0.0, 1.0, 0.0, 0.0]), None, 5);
        assert_eq!(hybrid[0].document_id, "doc-tcp");
    }

    #[test]
    fn resolve_allowed_document_ids_isolates_unrelated_profiles_while_keeping_bagu_and_general_kbs() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let replica_dir = dir.path().join("replica-service");
        let cipher = LocalDataCipher::initialize(replica_dir.join("key.json"), &crypt).unwrap();
        let mut store = ReplicaDataStore::initialize(replica_dir.clone(), cipher.clone()).unwrap();
        let mut idx = KnowledgeIndex::initialize(replica_dir.join("idx.json"), cipher).unwrap();

        let p_active = "profile-active".to_string();
        let p_other = "profile-other".to_string();
        let p_bagu = "profile-bagu".to_string();

        let mut other_extra = Map::new();
        other_extra.insert(
            "knowledgeBaseId".to_string(),
            Value::String("legacy-kb-other".to_string()),
        );
        store.state.personal_library.profiles.push(crate::store::PersonalProfile {
            id: p_active.clone(),
            name: "主档案".to_string(),
            ..Default::default()
        });
        store.state.personal_library.profiles.push(crate::store::PersonalProfile {
            id: p_other.clone(),
            name: "其他候选人档案".to_string(),
            extra: other_extra,
            ..Default::default()
        });
        store.state.personal_library.profiles.push(crate::store::PersonalProfile {
            id: p_bagu.clone(),
            name: "通用八股库".to_string(),
            role: Some("shared_bagu".to_string()),
            ..Default::default()
        });

        let active_card = PersonalCard {
            id: "c-active".to_string(),
            profile_id: p_active.clone(),
            title: "我的分布式限流改造".to_string(),
            question: "你在项目里怎么实现分布式限流？".to_string(),
            summary: "令牌桶配合 Redis Lua 脚本实现原子限流。".to_string(),
            status: "ready".to_string(),
            ..Default::default()
        };
        let other_card = PersonalCard {
            id: "c-other".to_string(),
            profile_id: p_other.clone(),
            title: "别人的分布式限流改造".to_string(),
            question: "你在项目里怎么实现分布式限流？".to_string(),
            summary: "来自其他无关档案的限流实现。".to_string(),
            status: "ready".to_string(),
            ..Default::default()
        };
        let bagu_card = PersonalCard {
            id: "c-bagu".to_string(),
            profile_id: p_bagu.clone(),
            title: "Redis 限流通用八股".to_string(),
            question: "Redis 滑动窗口限流怎么做？".to_string(),
            summary: "用 ZSET 存时间戳并按窗口裁剪实现滑动窗口限流。".to_string(),
            status: "ready".to_string(),
            ..Default::default()
        };
        store.state.personal_library.cards.extend([
            active_card.clone(),
            other_card.clone(),
            bagu_card.clone(),
        ]);

        idx.stage_personal_card(&active_card).unwrap();
        idx.stage_personal_card(&other_card).unwrap();
        idx.stage_personal_card(&bagu_card).unwrap();
        // Legacy Electron KB document tied to unrelated profile via knowledgeBaseId
        idx.stage_text_document(
            "legacy-doc-other".to_string(),
            Some("legacy-kb-other".to_string()),
            "other-notes.md".to_string(),
            "其他档案的旧版分布式限流笔记内容。",
            "text",
            Value::Null,
            None,
            None,
        )
        .unwrap();
        // General / workspace knowledge base document (no profile owner)
        idx.stage_text_document(
            "general-doc-1".to_string(),
            Some("general-kb-1".to_string()),
            "系统设计手册.md".to_string(),
            "通用系统设计里的限流熔断降级最佳实践。",
            "text",
            Value::Null,
            None,
            None,
        )
        .unwrap();
        idx.commit_staged().unwrap();

        let allowed = resolve_allowed_document_ids(&store, &idx, Some(&p_active)).unwrap();
        assert!(allowed.contains("personal-c-active"));
        assert!(allowed.contains("personal-c-bagu"));
        assert!(allowed.contains("general-doc-1"));
        assert!(!allowed.contains("personal-c-other"));
        assert!(!allowed.contains("legacy-doc-other"));

        let hits = idx.search_fast("分布式限流", Some(&allowed), 10);
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|h| h.document_id != "personal-c-other" && h.document_id != "legacy-doc-other"));

        // Card whose source was soft-deleted MUST also be excluded even if status is still "ready"
        store.state.personal_library.sources.push(PersonalSource {
            id: "src-deleted".to_string(),
            profile_id: p_active.clone(),
            name: "old.md".to_string(),
            content_hash: "hash-1".to_string(),
            deleted_at: Some("2026-12-20T00:00:00Z".to_string()),
            ..Default::default()
        });
        let stale_source_card = PersonalCard {
            id: "c-deleted-src".to_string(),
            profile_id: p_active.clone(),
            source_id: "src-deleted".to_string(),
            source_hash: "hash-1".to_string(),
            title: "已删除来源的卡片".to_string(),
            question: "已删除来源的分布式限流？".to_string(),
            summary: "旧内容".to_string(),
            status: "ready".to_string(),
            ..Default::default()
        };
        store.state.personal_library.cards.push(stale_source_card.clone());
        idx.stage_personal_card(&stale_source_card).unwrap();
        idx.commit_staged().unwrap();
        let allowed_after = resolve_allowed_document_ids(&store, &idx, Some(&p_active)).unwrap();
        assert!(!allowed_after.contains("personal-c-deleted-src"));
    }

    #[test]
    fn multichunk_v08_curated_card_fuses_lexical_and_semantic_on_answer_chunk_1() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let cipher = LocalDataCipher::initialize(dir.path().join("key.json"), &crypt).unwrap();
        let mut idx = KnowledgeIndex::initialize(dir.path().join("idx.json"), cipher).unwrap();

        let vec_primary = normalize_unit_vec(&[0.99, 0.10, 0.0, 0.0]).unwrap();
        let doc_id = "personal-c-v08".to_string();
        idx.state.documents.insert(
            doc_id.clone(),
            IndexedDocument {
                document_id: doc_id.clone(),
                knowledge_base_id: Some("kb-1".to_string()),
                document_name: "Redis 持久化".to_string(),
                media_type: Some("text/plain".to_string()),
                source_type: "personal-card".to_string(),
                metadata: serde_json::json!({
                    "curatedAnswer": {
                        "title": "Redis RDB 与 AOF 持久化对比",
                        "project": "bagu-redis",
                        "question": "Redis 的 RDB 和 AOF 持久化有什么区别？",
                        "answer": "RDB 是定时全量快照恢复快，AOF 记录每条写命令丢数据少，生产通常开启混合持久化。",
                        "aliases": ["Redis 持久化方式对比"],
                        "spokenAnswers": {
                            "quick": "RDB 全量快照恢复快，AOF 追加写日志丢数据少，线上一般用 RDB 加 AOF 混合持久化。"
                        },
                        "kind": "knowledge",
                        "status": "ready"
                    }
                }),
                chunks: vec![
                    // Chunk 0: v0.8 attribution header (NO embedding, NO anchors)
                    IndexedChunk {
                        id: "personal-c-v08:hdr:0".to_string(),
                        knowledge_base_id: Some("kb-1".to_string()),
                        document_id: doc_id.clone(),
                        document_name: "Redis 持久化".to_string(),
                        title: "来源归属声明".to_string(),
                        source_path: None,
                        content: "材料归属：参考资料，个人卡片头信息。".to_string(),
                        ordinal: 0,
                        source_type: "personal-card".to_string(),
                        embedding: Value::Null,
                        embedding_model: None,
                        anchor_embeddings: None,
                        unpacked_embedding: None,
                        extra: Map::new(),
                    },
                    // Chunk 1: true answer chunk holding embedding + multi-vector anchors!
                    IndexedChunk {
                        id: "personal-c-v08:ans:1".to_string(),
                        knowledge_base_id: Some("kb-1".to_string()),
                        document_id: doc_id.clone(),
                        document_name: "Redis 持久化".to_string(),
                        title: "Redis RDB 与 AOF 持久化对比".to_string(),
                        source_path: None,
                        content: "RDB 是定时全量快照恢复快，AOF 记录每条写命令丢数据少，生产通常开启混合持久化。".to_string(),
                        ordinal: 1,
                        source_type: "personal-card".to_string(),
                        embedding: Value::Null,
                        embedding_model: Some("text-embedding-v4".to_string()),
                        anchor_embeddings: Some(vec![AnchorEmbedding {
                            kind: Some("primary".to_string()),
                            text: None,
                            weight: Some(1.0),
                            vector: Value::Null,
                            unpacked: Some(vec_primary.clone()),
                            extra: Map::new(),
                        }]),
                        unpacked_embedding: Some(vec_primary.clone()),
                        extra: Map::new(),
                    },
                ],
                extra: Map::new(),
            },
        );
        idx.rebuild_lexical_cache();

        // Lexical search MUST return chunk 1 (answer chunk), NOT chunk 0 (attribution header)
        let fast = idx.search_fast("Redis 持久化方式对比", None, 5);
        assert_eq!(fast.len(), 1);
        assert_eq!(fast[0].chunk_id, "personal-c-v08:ans:1");

        // Hybrid search MUST fuse lexical + semantic onto chunk 1 and emit only 1 hit for the curated doc
        let hybrid = idx.search_hybrid("Redis RDB 和 AOF 持久化区别", Some(&vec_primary), None, 5);
        assert_eq!(hybrid.len(), 1);
        assert_eq!(hybrid[0].chunk_id, "personal-c-v08:ans:1");
        assert!(hybrid[0].direct_semantic_score.unwrap() > 0.95);
    }
}
