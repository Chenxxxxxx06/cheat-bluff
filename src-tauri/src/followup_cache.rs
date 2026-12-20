//! Follow-up hot cache slots:
//! Asynchronously pre-warms likely follow-up questions in memory (isolated by `parent_message_id`)
//! so follow-up hits or chip clicks resolve in <5ms with zero API round-trip.

use crate::knowledge::tokenize_query;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotFollowUpSlot {
    pub id: String,
    pub parent_message_id: String,
    pub question: String,
    pub micro_hint: String,
    pub answer_quick: String,
    pub answer_standard: String,
    pub answer_deep: String,
    pub terms: HashSet<String>,
}

#[derive(Default)]
pub struct FollowUpHotCache {
    slots: Vec<HotFollowUpSlot>,
}

impl FollowUpHotCache {
    pub fn clear(&mut self) {
        self.slots.clear();
    }

    pub fn set_slots(&mut self, parent_message_id: &str, new_slots: Vec<HotFollowUpSlot>) {
        // Keep only slots for current parent turn plus up to 1 previous turn (max 6 slots)
        self.slots.retain(|s| s.parent_message_id == parent_message_id);
        for slot in new_slots {
            if !self.slots.iter().any(|s| s.question == slot.question) {
                self.slots.push(slot);
            }
        }
        if self.slots.len() > 6 {
            let excess = self.slots.len() - 6;
            self.slots.drain(..excess);
        }
    }

    /// Match a new interviewer question against hot slots scoped to `expected_parent_id`.
    /// Strict `parent_message_id` isolation prevents stale cross-topic hijacking!
    pub fn match_slot(
        &self,
        question: &str,
        expected_parent_id: Option<&str>,
        answer_length: &str,
    ) -> Option<(String, String)> {
        let trimmed = question.trim();
        if trimmed.is_empty() {
            return None;
        }
        let pick_text = |slot: &HotFollowUpSlot| -> (String, String) {
            let text = match answer_length {
                "quick" if !slot.answer_quick.is_empty() => slot.answer_quick.clone(),
                "deep" if !slot.answer_deep.is_empty() => slot.answer_deep.clone(),
                _ if !slot.answer_standard.is_empty() => slot.answer_standard.clone(),
                _ => slot.answer_quick.clone(),
            };
            (slot.question.clone(), text)
        };

        // Fast exact match (e.g. clicking a follow-up chip that sends the full untruncated question)
        for slot in &self.slots {
            if let Some(pid) = expected_parent_id {
                if slot.parent_message_id != pid {
                    continue;
                }
            }
            if slot.question.trim() == trimmed {
                return Some(pick_text(slot));
            }
        }

        let q_terms: HashSet<String> = tokenize_query(trimmed).into_iter().collect();
        if q_terms.len() < 2 {
            return None;
        }
        let mut best: Option<(&HotFollowUpSlot, f64)> = None;
        for slot in &self.slots {
            if let Some(pid) = expected_parent_id {
                if slot.parent_message_id != pid {
                    continue;
                }
            }
            if slot.terms.len() < 2 {
                continue;
            }
            let hits = q_terms.intersection(&slot.terms).count();
            if hits < 2 {
                continue;
            }
            let qc = hits as f64 / q_terms.len() as f64;
            let sc = hits as f64 / slot.terms.len() as f64;
            let f1 = (2.0 * qc * sc) / (qc + sc).max(1e-6);
            if f1 >= 0.52 && best.map(|(_, b)| f1 > b).unwrap_or(true) {
                best = Some((slot, f1));
            }
        }
        best.map(|(slot, _)| pick_text(slot))
    }

    pub fn list_hints(&self, parent_message_id: &str) -> Vec<HashMap<String, String>> {
        self.slots
            .iter()
            .filter(|s| s.parent_message_id == parent_message_id)
            .take(3)
            .map(|s| {
                let mut m = HashMap::new();
                m.insert("question".to_string(), s.question.clone());
                m.insert("hint".to_string(), s.micro_hint.clone());
                m
            })
            .collect()
    }
}

pub fn compact_micro_hint(raw: &str, max_chars: usize) -> String {
    let clean = raw
        .replace('`', "")
        .trim()
        .trim_end_matches(['？', '?', '。', '！', '!', '；', ';'])
        .to_string();
    let chars: Vec<char> = clean.chars().collect();
    if chars.len() <= max_chars {
        clean
    } else {
        let prefix: String = chars[..max_chars.saturating_sub(1)].iter().collect();
        format!("{}…", prefix.trim_end())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_parent_message_id_isolation_and_hits_matching_followup() {
        let mut cache = FollowUpHotCache::default();
        let q = "布隆过滤器为什么不支持直接删除元素？";
        let slot = HotFollowUpSlot {
            id: "s1".to_string(),
            parent_message_id: "msg-parent-1".to_string(),
            question: q.to_string(),
            micro_hint: compact_micro_hint(q, 24),
            answer_quick: "因为多个 key 可能哈希映射到同一个 bit 位，直接置 0 会误删别的 key。".to_string(),
            answer_standard: "标准回答".to_string(),
            answer_deep: "深度回答".to_string(),
            terms: tokenize_query(q).into_iter().collect(),
        };
        cache.set_slots("msg-parent-1", vec![slot]);

        // Matching parent -> instant hit
        let hit = cache.match_slot("布隆过滤器为啥不能直接删除？", Some("msg-parent-1"), "quick");
        assert!(hit.is_some());
        assert!(hit.unwrap().1.contains("误删"));

        // Different parent -> isolated miss
        let miss = cache.match_slot("布隆过滤器为啥不能直接删除？", Some("msg-parent-2"), "quick");
        assert!(miss.is_none());
    }
}
