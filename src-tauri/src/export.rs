//! Clean, XSS-safe local export for interview records (Printable HTML / Markdown / JSON)
//! including a blank review worksheet.

use crate::store::InterviewRecord;
use chrono::Utc;

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn build_interview_export_html(record: &InterviewRecord) -> String {
    let title = escape_html(if record.title.trim().is_empty() {
        "面试记录"
    } else {
        record.title.trim()
    });
    let exported_at = Utc::now().format("%Y-%m-%d %H:%M UTC").to_string();

    let mut transcript_html = String::new();
    for t in &record.transcripts {
        let speaker = if t.source == "mic" {
            "我的语音转写"
        } else {
            "面试官 / 系统音频转写"
        };
        transcript_html.push_str(&format!(
            "<article><h3>{}</h3><p class=\"meta\">{}</p><div class=\"content\">{}</div></article>",
            escape_html(speaker),
            escape_html(&t.created_at),
            escape_html(&t.content)
        ));
    }
    if transcript_html.is_empty() {
        transcript_html.push_str("<p class=\"meta\">本次没有保存的语音转写。</p>");
    }

    let mut answers_html = String::new();
    for a in &record.answers {
        if a.role != "user" && a.role != "assistant" {
            continue;
        }
        let label = if a.role == "user" {
            "提问"
        } else {
            "AI 参考回答"
        };
        let mut meta = a.created_at.clone();
        if a.include_screenshot {
            meta.push_str(" · 包含截图（导出仅保留文字）");
        }
        if !a.evidence_ids.is_empty() {
            meta.push_str(&format!(" · 引用：{}", a.evidence_ids.join("、")));
        }
        answers_html.push_str(&format!(
            "<article><h3>{}</h3><p class=\"meta\">{}</p><div class=\"content\">{}</div></article>",
            escape_html(label),
            escape_html(&meta),
            escape_html(&a.content)
        ));
    }
    if answers_html.is_empty() {
        answers_html.push_str("<p class=\"meta\">本次没有保存的 AI 参考回答。</p>");
    }

    let notes_section = record
        .review_notes
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        .map(|n| {
            format!(
                "<h2>我的复盘笔记</h2><div class=\"content\">{}</div>",
                escape_html(n)
            )
        })
        .unwrap_or_default();

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>{title}</title>
  <style>
    @page {{ size: A4; margin: 18mm 17mm 20mm; }}
    * {{ box-sizing: border-box; }}
    body {{ margin: 0 auto; max-width: 820px; padding: 28px 24px; color: #1d1d1f; font: 11pt/1.7 -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif; }}
    h1 {{ font-size: 22pt; margin: 0 0 8px; }}
    h2 {{ font-size: 14pt; margin-top: 28px; border-bottom: 1px solid #dcdce1; padding-bottom: 6px; }}
    h3 {{ font-size: 10.5pt; margin: 14px 0 3px; color: #005bb5; }}
    .meta {{ font-size: 9pt; color: #66666e; margin: 2px 0 8px; }}
    .content {{ white-space: pre-wrap; overflow-wrap: anywhere; }}
    .note {{ padding: 12px 14px; background: #f2f2f7; border-left: 3px solid #007aff; font-size: 9.5pt; margin: 16px 0; }}
    .writing {{ height: 84px; border-bottom: 1px solid #dcdce1; margin-bottom: 8px; }}
  </style>
</head>
<body>
  <h1>{title}</h1>
  <p class="meta">开始：{} · 结束：{} · 导出：{}</p>
  <p class="note">语音转写可能存在识别误差；AI 参考回答不是本人当时的实际发言，也不是已核实的个人经历。可直接用浏览器打印保存为 PDF。</p>
  <h2>一、面试转写</h2>
  {transcript_html}
  <h2>二、提问与 AI 参考回答</h2>
  {answers_html}
  {notes_section}
  <h2>三、面试复盘清单</h2>
  <h3>哪些问题答得好？</h3><div class="writing"></div>
  <h3>哪些问题需要补充证据或重新练习？</h3><div class="writing"></div>
  <h3>需要更新哪些项目材料或知识卡片？</h3><div class="writing"></div>
  <h3>下次面试前要完成什么？</h3><div class="writing"></div>
</body>
</html>"#,
        escape_html(&record.start_at),
        escape_html(record.end_at.as_deref().unwrap_or("未记录")),
        escape_html(&exported_at),
    )
}

pub fn build_interview_export_markdown(record: &InterviewRecord) -> String {
    let mut md = format!("# {}\n\n", record.title);
    md.push_str(&format!(
        "- 开始：{}\n- 结束：{}\n- 状态：{}\n\n",
        record.start_at,
        record.end_at.as_deref().unwrap_or("未记录"),
        record.status
    ));
    md.push_str("## 一、面试转写\n\n");
    for t in &record.transcripts {
        let who = if t.source == "mic" { "我" } else { "面试官" };
        md.push_str(&format!("**{}** ({})\n\n{}\n\n", who, t.created_at, t.content));
    }
    md.push_str("## 二、提问与 AI 参考回答\n\n");
    for a in &record.answers {
        let who = if a.role == "user" { "提问" } else { "AI 参考回答" };
        md.push_str(&format!("### {} ({})\n\n{}\n\n", who, a.created_at, a.content));
    }
    if let Some(notes) = &record.review_notes {
        if !notes.trim().is_empty() {
            md.push_str(&format!("## 三、复盘笔记\n\n{}\n", notes));
        }
    }
    md
}
