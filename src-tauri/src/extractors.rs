//! Pure Rust document & folder text extraction (zero Python/Node native addons).
//! Supports PDF, DOCX, PPTX, XLSX, HTML, Markdown, Code/Text (UTF-8 / UTF-16 / GB18030),
//! and Images (via native Windows WinRT OCR).

use crate::win_ocr;
use anyhow::{anyhow, bail, Result};
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

const MAX_FILE_BYTES: usize = 30 * 1024 * 1024;
const MAX_OFFICE_XML_BYTES: u64 = 50 * 1024 * 1024;
const MAX_EXTRACTED_CHARS: usize = 25_000_000;
const MAX_FOLDER_FILES: usize = 1_000;
const MAX_FOLDER_CHARS: usize = 12_000_000;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    ".idea",
    ".vscode",
    "vendor",
];

const UNSUPPORTED_BINARY: &[&str] = &[
    ".doc", ".ppt", ".xls", ".xlsm", ".epub", ".mobi", ".rtf", ".exe", ".dll", ".pdb", ".so",
    ".dylib", ".zip", ".rar", ".7z", ".tar", ".gz", ".mp3", ".mp4", ".wav", ".avi", ".mkv", ".mov",
    ".ttf", ".otf", ".woff", ".woff2", ".bin", ".dat", ".db", ".sqlite", ".pyc", ".class", ".o",
    ".obj", ".lib", ".a",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedDocument {
    pub title: String,
    pub text: String,
    pub media_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedFolderFile {
    pub relative_path: String,
    pub name: String,
    pub text: String,
    pub media_type: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedFolderResult {
    pub root_name: String,
    pub files: Vec<ScannedFolderFile>,
    pub skipped_count: usize,
    pub truncated: bool,
}

pub fn extract_document_bytes(
    bytes: &[u8],
    filename: &str,
    content_type: Option<&str>,
) -> Result<ExtractedDocument> {
    if bytes.is_empty() || bytes.len() > MAX_FILE_BYTES {
        bail!("知识库文件为空或超过 30 MB 限制。");
    }
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    let mime = content_type
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_ascii_lowercase();

    let (raw_text, media_type) = if ext == ".pdf" || mime == "application/pdf" {
        let text = pdf_extract::extract_text_from_mem(bytes)
            .map_err(|e| anyhow!("PDF 文本提取失败（如果是纯图片扫描版，请另存为图片导入以使用系统 OCR）: {e}"))?;
        (text, "application/pdf".to_string())
    } else if matches!(ext.as_str(), ".docx" | ".pptx" | ".xlsx") {
        let text = extract_office_ooxml(bytes, &ext)?;
        (
            text,
            "application/vnd.openxmlformats-officedocument".to_string(),
        )
    } else if matches!(
        ext.as_str(),
        ".png" | ".jpg" | ".jpeg" | ".bmp" | ".webp" | ".gif"
    ) || mime.starts_with("image/")
    {
        let text = win_ocr::recognize_image_bytes(bytes)?;
        let mt = if mime.starts_with("image/") {
            mime
        } else {
            "image/*".to_string()
        };
        (text, mt)
    } else if UNSUPPORTED_BINARY.contains(&ext.as_str()) {
        bail!(
            "暂不支持旧版或二进制封装格式 {}；请转换为 PDF、DOCX、Markdown 或纯文本后重试。",
            ext
        );
    } else {
        let decoded = decode_text_smart(bytes);
        let text = if ext == ".html" || ext == ".htm" || mime == "text/html" {
            strip_html_tags(&decoded)
        } else {
            decoded
        };
        (text, "text/plain".to_string())
    };

    let normalized = raw_text.replace('\0', "").trim().to_string();
    if normalized.len() > MAX_EXTRACTED_CHARS {
        bail!("提取后的文本超过安全索引限制。");
    }
    if normalized.is_empty() {
        bail!("没有从文件中提取到可检索文本。");
    }

    Ok(ExtractedDocument {
        title: if filename.trim().is_empty() {
            "未命名文档".to_string()
        } else {
            filename.trim().to_string()
        },
        text: normalized,
        media_type,
    })
}

fn extract_office_ooxml(bytes: &[u8], ext: &str) -> Result<String> {
    let reader = Cursor::new(bytes);
    let mut archive = ZipArchive::new(reader).map_err(|e| anyhow!("Office 文档无法解压: {e}"))?;
    let mut names: Vec<String> = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|name| {
            let lower = name.to_ascii_lowercase();
            match ext {
                ".docx" => {
                    lower == "word/document.xml"
                        || (lower.starts_with("word/header") && lower.ends_with(".xml"))
                        || (lower.starts_with("word/footer") && lower.ends_with(".xml"))
                        || lower == "word/comments.xml"
                }
                ".pptx" => {
                    (lower.starts_with("ppt/slides/slide") && lower.ends_with(".xml"))
                        || (lower.starts_with("ppt/notesslides/notesslide")
                            && lower.ends_with(".xml"))
                }
                ".xlsx" => {
                    lower == "xl/sharedstrings.xml"
                        || (lower.starts_with("xl/worksheets/sheet") && lower.ends_with(".xml"))
                }
                _ => false,
            }
        })
        .collect();
    names.sort();

    let mut total_bytes: u64 = 0;
    let mut sections = Vec::new();
    for name in names {
        let mut entry = archive.by_name(&name)?;
        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_OFFICE_XML_BYTES {
            bail!("Office 文档解压后的 XML 内容超过安全限制。");
        }
        let mut xml = String::new();
        entry.read_to_string(&mut xml)?;
        let text = extract_xml_text(&xml);
        if !text.is_empty() {
            sections.push(text);
        }
    }
    Ok(sections.join("\n\n"))
}

fn extract_xml_text(xml: &str) -> String {
    let mut reader = Reader::from_str(xml);
    let mut out = String::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.unescape() {
                    out.push_str(&t);
                }
            }
            Ok(Event::Empty(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if local == "br" || local == "tab" {
                    out.push('\n');
                }
            }
            Ok(Event::End(e)) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if matches!(local.as_str(), "p" | "row" | "si" | "comment" | "tr") {
                    out.push('\n');
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    normalize_whitespace(&out)
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut skip_block = false;
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !in_tag && bytes[i] == b'<' {
            if lower[i..].starts_with("<script") || lower[i..].starts_with("<style") {
                skip_block = true;
            } else if lower[i..].starts_with("</script") || lower[i..].starts_with("</style") {
                skip_block = false;
            }
            in_tag = true;
            out.push(' ');
            i += 1;
            continue;
        }
        if in_tag {
            if bytes[i] == b'>' {
                in_tag = false;
            }
            i += 1;
            continue;
        }
        if !skip_block {
            if let Some(ch) = html[i..].chars().next() {
                out.push(ch);
                i += ch.len_utf8();
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    normalize_whitespace(&out)
}

fn decode_text_smart(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.into_owned()
}

fn normalize_whitespace(s: &str) -> String {
    let mut lines = Vec::new();
    let mut empty_run = 0;
    for raw_line in s.replace('\u{00A0}', " ").lines() {
        let clean: String = raw_line.split_whitespace().collect::<Vec<_>>().join(" ");
        if clean.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            empty_run = 0;
            lines.push(clean);
        }
    }
    lines.join("\n").trim().to_string()
}

/// Safely scan a local directory with symlink rejection, ignored-dir filtering,
/// file count & character budgets, and native extraction.
pub fn scan_folder_safe(root_dir: &Path) -> Result<ScannedFolderResult> {
    let canonical_root = fs::canonicalize(root_dir)?;
    let ignored: HashSet<&str> = IGNORED_DIRS.iter().copied().collect();
    let mut files = Vec::new();
    let mut skipped_count = 0usize;
    let mut total_chars = 0usize;
    let mut truncated = false;

    let mut stack: Vec<PathBuf> = vec![canonical_root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => {
                skipped_count += 1;
                continue;
            }
        };
        let mut children: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            let meta = match fs::symlink_metadata(&p) {
                Ok(m) => m,
                Err(_) => {
                    skipped_count += 1;
                    continue;
                }
            };
            if meta.file_type().is_symlink() {
                skipped_count += 1;
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if meta.is_dir() {
                if ignored.contains(name.as_str()) || name.starts_with('.') {
                    continue;
                }
                children.push(p);
            } else if meta.is_file() {
                if files.len() >= MAX_FOLDER_FILES || total_chars >= MAX_FOLDER_CHARS {
                    truncated = true;
                    break;
                }
                let ext = p
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| format!(".{}", e.to_ascii_lowercase()))
                    .unwrap_or_default();
                if UNSUPPORTED_BINARY.contains(&ext.as_str()) || meta.len() == 0 || meta.len() > MAX_FILE_BYTES as u64 {
                    skipped_count += 1;
                    continue;
                }
                let canonical_file = match fs::canonicalize(&p) {
                    Ok(cf) if cf.starts_with(&canonical_root) => cf,
                    _ => {
                        skipped_count += 1;
                        continue;
                    }
                };
                match fs::read(&canonical_file)
                    .ok()
                    .and_then(|b| extract_document_bytes(&b, &name, None).ok())
                {
                    Some(extracted) => {
                        let rel = canonical_file
                            .strip_prefix(&canonical_root)
                            .unwrap_or(&canonical_file)
                            .to_string_lossy()
                            .replace('\\', "/");
                        total_chars += extracted.text.len();
                        files.push(ScannedFolderFile {
                            relative_path: rel,
                            name,
                            text: extracted.text,
                            media_type: extracted.media_type,
                            size_bytes: meta.len(),
                        });
                    }
                    None => skipped_count += 1,
                }
            }
        }
        children.sort();
        children.reverse();
        stack.extend(children);
    }

    let root_name = canonical_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("folder")
        .to_string();
    Ok(ScannedFolderResult {
        root_name,
        files,
        skipped_count,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn extracts_markdown_and_rejects_legacy_binary() {
        let doc = extract_document_bytes("Redis 缓存穿透与布隆过滤器\n".as_bytes(), "notes.md", None).unwrap();
        assert!(doc.text.contains("布隆过滤器"));
        assert!(extract_document_bytes(b"binary", "old.doc", None).is_err());
    }

    #[test]
    fn extracts_docx_xml_paragraphs() {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("word/document.xml", opts).unwrap();
            zw.write_all(br#"<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:p><w:r><w:t>World</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
            zw.finish().unwrap();
        }
        let doc = extract_document_bytes(&cursor.into_inner(), "resume.docx", None).unwrap();
        assert!(doc.text.contains("Hello"));
        assert!(doc.text.contains("World"));
    }
}
