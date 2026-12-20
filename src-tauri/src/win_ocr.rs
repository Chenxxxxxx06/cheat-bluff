//! Native Windows WinRT offline OCR (`Windows.Media.Ocr.OcrEngine`).
//! Zero bundled Python/PaddlePaddle runtime (0 MB overhead), instant <80ms recognition,
//! supports Simplified Chinese (`zh-Hans-CN`) and English natively on Windows 10/11.

use anyhow::{anyhow, Result};

#[cfg(windows)]
mod win_ocr_impl {
    use super::*;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    fn create_best_engine() -> Result<OcrEngine> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        // Prefer Simplified Chinese engine (recognizes both Chinese and English cleanly)
        for tag in ["zh-Hans-CN", "zh-CN", "zh-Hans", "en-US", "en-GB"] {
            if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(tag)) {
                if OcrEngine::IsLanguageSupported(&lang).unwrap_or(false) {
                    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                        return Ok(engine);
                    }
                }
            }
        }
        OcrEngine::TryCreateFromUserProfileLanguages()
            .map_err(|e| anyhow!("Windows OCR engine unavailable: {e}"))
    }

    pub fn list_ocr_languages() -> Vec<String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let mut out = Vec::new();
        if let Ok(langs) = OcrEngine::AvailableRecognizerLanguages() {
            if let Ok(size) = langs.Size() {
                for i in 0..size {
                    if let Ok(lang) = langs.GetAt(i) {
                        if let Ok(tag) = lang.LanguageTag() {
                            out.push(tag.to_string());
                        }
                    }
                }
            }
        }
        out
    }

    pub fn recognize_bgra(bgra: &[u8], width: u32, height: u32) -> Result<String> {
        if width == 0 || height == 0 || bgra.len() < (width as usize) * (height as usize) * 4 {
            return Err(anyhow!("invalid BGRA buffer for OCR"));
        }
        let engine = create_best_engine()?;
        let writer = DataWriter::new().map_err(|e| anyhow!("DataWriter::new failed: {e}"))?;
        writer
            .WriteBytes(bgra)
            .map_err(|e| anyhow!("DataWriter::WriteBytes failed: {e}"))?;
        let ibuf = writer
            .DetachBuffer()
            .map_err(|e| anyhow!("DataWriter::DetachBuffer failed: {e}"))?;
        let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &ibuf,
            BitmapPixelFormat::Bgra8,
            width as i32,
            height as i32,
            BitmapAlphaMode::Premultiplied,
        )
        .map_err(|e| anyhow!("SoftwareBitmap create failed: {e}"))?;

        let op = engine
            .RecognizeAsync(&bitmap)
            .map_err(|e| anyhow!("OcrEngine::RecognizeAsync failed: {e}"))?;
        let result = op.get().map_err(|e| anyhow!("OCR recognition failed: {e}"))?;

        let mut lines_out = Vec::new();
        if let Ok(lines) = result.Lines() {
            if let Ok(count) = lines.Size() {
                for i in 0..count {
                    if let Ok(line) = lines.GetAt(i) {
                        if let Ok(text) = line.Text() {
                            let s = text.to_string();
                            let trimmed = clean_cjk_ocr_spaces(&s);
                            if !trimmed.is_empty() {
                                lines_out.push(trimmed);
                            }
                        }
                    }
                }
            }
        }
        if lines_out.is_empty() {
            if let Ok(t) = result.Text() {
                return Ok(clean_cjk_ocr_spaces(&t.to_string()));
            }
        }
        Ok(lines_out.join("\n"))
    }
}

#[cfg(not(windows))]
mod win_ocr_impl {
    use super::*;
    pub fn list_ocr_languages() -> Vec<String> {
        Vec::new()
    }
    pub fn recognize_bgra(_bgra: &[u8], _width: u32, _height: u32) -> Result<String> {
        Err(anyhow!("WinRT OCR is only available on Windows"))
    }
}

pub use win_ocr_impl::{list_ocr_languages, recognize_bgra};

/// WinRT OCR inserts spaces between adjacent Chinese characters (e.g. "数 据 库").
/// Collapse spaces between CJK characters while keeping ASCII word spaces intact.
pub fn clean_cjk_ocr_spaces(input: &str) -> String {
    let chars: Vec<char> = input.trim().chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == ' ' && i > 0 && i + 1 < chars.len() {
            let prev = chars[i - 1];
            let next = chars[i + 1];
            if is_cjk(prev) && is_cjk(next) {
                i += 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x4E00..=0x9FFF
            | 0x3400..=0x4DBF
            | 0x3000..=0x303F
            | 0xFF00..=0xFFEF
    )
}

/// Decode an encoded image (PNG/JPEG/BMP/WebP/GIF) and run native Windows WinRT OCR on it.
pub fn recognize_image_bytes(bytes: &[u8]) -> Result<String> {
    const MAX_PIXELS: u64 = 20_000_000;
    let img = image::load_from_memory(bytes)
        .map_err(|e| anyhow!("图片解码失败: {e}"))?;
    let (w, h) = (img.width(), img.height());
    if (w as u64) * (h as u64) > MAX_PIXELS || w == 0 || h == 0 {
        return Err(anyhow!("图片尺寸超过安全限制（最多 2000 万像素）。"));
    }
    let rgba = img.to_rgba8();
    let mut bgra = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for px in rgba.as_raw().as_chunks::<4>().0 {
        bgra.push(px[2]);
        bgra.push(px[1]);
        bgra.push(px[0]);
        bgra.push(px[3]);
    }
    recognize_bgra(&bgra, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_winrt_cjk_spaces_but_preserves_english() {
        assert_eq!(
            clean_cjk_ocr_spaces("两 数 之 和 LeetCode 1 Two Sum 输 入 : nums"),
            "两数之和 LeetCode 1 Two Sum 输入 : nums"
        );
    }

    #[test]
    #[cfg(windows)]
    fn windows_ocr_detects_installed_languages() {
        let langs = list_ocr_languages();
        assert!(!langs.is_empty(), "Expected at least one Windows OCR language pack");
    }
}
