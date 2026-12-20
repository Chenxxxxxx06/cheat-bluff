//! Native Windows WASAPI dual-channel audio capture (microphone + system loopback),
//! acoustic loudspeaker-bleed suppression (multi-lag cross-correlation + envelope correlation +
//! reverb-tail gating), and 160ms local PCM early endpointing.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const FRAME_SAMPLES_40MS: usize = 640; // 40ms @ 16kHz
pub const LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS: u64 = 160;
const ACOUSTIC_BLEED_LAGS: &[usize] = &[16, 32, 48, 72, 104, 144, 192, 256, 320, 400, 480];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub label: String,
    pub kind: String, // "microphone" | "system-audio"
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioChannelLevel {
    pub rms: f64,
    pub peak: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StereoLevelFrame {
    pub microphone: AudioChannelLevel,
    pub system_audio: AudioChannelLevel,
    pub correlation: f64,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Default)]
pub struct StereoSpeakerTracker {
    pub last_candidate_speech_at: u64,
    pub last_genuine_candidate_mic_at: u64,
    pub last_interviewer_speech_at: u64,
    pub last_bleed_at: u64,
    pub recent_candidate_peak_rms: f64,
    pub recent_system_rms: f64,
    pub interviewer_currently_speaking: bool,
    pub interviewer_speech_started_at: u64,
    pub interviewer_silence_started_at: u64,
}

#[derive(Debug, Clone)]
pub struct SpeakerActivityClassification {
    pub interviewer_active: bool,
    pub candidate_active: bool,
    pub bleed_suppressed: bool,
    /// True exactly once when interviewer speech transitions from active to >=160ms silence
    pub early_endpoint_fired: bool,
}

/// Analyze interleaved 16kHz signed PCM16 stereo buffer (L = mic, R = system audio).
pub fn analyze_stereo_pcm_level(stereo_pcm: &[u8], now_ms: u64) -> Option<StereoLevelFrame> {
    let frame_count = stereo_pcm.len() / 4;
    if frame_count == 0 {
        return None;
    }

    let mut mic_sq = 0.0_f64;
    let mut sys_sq = 0.0_f64;
    let mut cross = 0.0_f64;
    let mut mic_peak = 0_i32;
    let mut sys_peak = 0_i32;

    const SUB_BLOCKS: usize = 8;
    let sub_len = (frame_count / SUB_BLOCKS).max(1);
    let mut mic_env = [0.0_f64; SUB_BLOCKS];
    let mut sys_env = [0.0_f64; SUB_BLOCKS];

    for frame in 0..frame_count {
        let off = frame * 4;
        let mic = i16::from_le_bytes([stereo_pcm[off], stereo_pcm[off + 1]]) as i32;
        let sys = i16::from_le_bytes([stereo_pcm[off + 2], stereo_pcm[off + 3]]) as i32;
        let mf = mic as f64;
        let sf = sys as f64;
        mic_sq += mf * mf;
        sys_sq += sf * sf;
        cross += mf * sf;
        mic_peak = mic_peak.max(mic.abs());
        sys_peak = sys_peak.max(sys.abs());
        let b = (frame / sub_len).min(SUB_BLOCKS - 1);
        mic_env[b] += mf.abs();
        sys_env[b] += sf.abs();
    }

    let denom = (mic_sq * sys_sq).sqrt();
    let mut correlation = if denom > 0.0 {
        (cross.abs() / denom).min(1.0)
    } else {
        0.0
    };

    // Multi-lag cross-correlation catches 1ms–30ms speaker->air->mic propagation delay
    if denom > 0.0 && correlation < 0.56 && frame_count >= 96 {
        let stride = if frame_count >= 320 { 3 } else { 2 };
        for &lag in ACOUSTIC_BLEED_LAGS {
            if lag >= frame_count.saturating_sub(32) {
                break;
            }
            let mut l_mic = 0.0_f64;
            let mut l_sys = 0.0_f64;
            let mut l_cross = 0.0_f64;
            let mut f = lag;
            while f < frame_count {
                let m_off = f * 4;
                let s_off = (f - lag) * 4 + 2;
                let mic = i16::from_le_bytes([stereo_pcm[m_off], stereo_pcm[m_off + 1]]) as f64;
                let sys = i16::from_le_bytes([stereo_pcm[s_off], stereo_pcm[s_off + 1]]) as f64;
                l_mic += mic * mic;
                l_sys += sys * sys;
                l_cross += mic * sys;
                f += stride;
            }
            let ld = (l_mic * l_sys).sqrt();
            if ld > 0.0 {
                correlation = correlation.max((l_cross.abs() / ld).min(1.0));
            }
        }

        // Sub-block amplitude envelope correlation catches room reverb
        let mic_mean: f64 = mic_env.iter().sum::<f64>() / SUB_BLOCKS as f64;
        let sys_mean: f64 = sys_env.iter().sum::<f64>() / SUB_BLOCKS as f64;
        let mut cov = 0.0_f64;
        let mut m_var = 0.0_f64;
        let mut s_var = 0.0_f64;
        for b in 0..SUB_BLOCKS {
            let dm = mic_env[b] - mic_mean;
            let ds = sys_env[b] - sys_mean;
            cov += dm * ds;
            m_var += dm * dm;
            s_var += ds * ds;
        }
        let env_d = (m_var * s_var).sqrt();
        if env_d > 1e-3 && cov > 0.0 {
            correlation = correlation.max((cov / env_d).min(1.0) * 0.88);
        }
    }

    Some(StereoLevelFrame {
        microphone: AudioChannelLevel {
            rms: ((mic_sq / frame_count as f64).sqrt() / 32768.0).clamp(0.0, 1.0),
            peak: (mic_peak as f64 / 32768.0).clamp(0.0, 1.0),
        },
        system_audio: AudioChannelLevel {
            rms: ((sys_sq / frame_count as f64).sqrt() / 32768.0).clamp(0.0, 1.0),
            peak: (sys_peak as f64 / 32768.0).clamp(0.0, 1.0),
        },
        correlation,
        timestamp: now_ms,
    })
}

pub fn classify_speaker_activity(
    level: &StereoLevelFrame,
    tracker: &mut StereoSpeakerTracker,
    now_ms: u64,
) -> SpeakerActivityClassification {
    let mic_rms = level.microphone.rms;
    let sys_rms = level.system_audio.rms;
    let corr = level.correlation;

    let sys_active = sys_rms >= 0.008;
    let mic_above_floor = mic_rms >= 0.018;
    let mic_to_sys = mic_rms / sys_rms.max(1e-5);
    let since_sys = now_ms.saturating_sub(tracker.last_interviewer_speech_at);
    let since_bleed = now_ms.saturating_sub(tracker.last_bleed_at);

    let in_reverb_tail = !sys_active
        && tracker.last_interviewer_speech_at > 0
        && since_sys <= 260
        && mic_rms < 0.048
        && ((tracker.last_bleed_at > 0
            && since_bleed <= 320
            && mic_rms <= (tracker.recent_system_rms * 0.78).max(0.036))
            || mic_rms < (tracker.recent_system_rms * 0.65).max(0.022).min(0.032));

    let bleed_suppressed = mic_above_floor
        && ((sys_active && ((corr >= 0.48 && mic_to_sys < 1.55) || (mic_to_sys < 1.08 && mic_rms < 0.052)))
            || in_reverb_tail);

    let candidate_active = mic_above_floor && !bleed_suppressed;

    let mut early_endpoint_fired = false;
    if sys_active {
        if !tracker.interviewer_currently_speaking {
            tracker.interviewer_currently_speaking = true;
            tracker.interviewer_speech_started_at = now_ms;
        }
        tracker.interviewer_silence_started_at = 0;
        tracker.last_interviewer_speech_at = now_ms;
        tracker.recent_system_rms = tracker.recent_system_rms * 0.7 + sys_rms * 0.3;
    } else if tracker.interviewer_currently_speaking {
        if tracker.interviewer_silence_started_at == 0 {
            tracker.interviewer_silence_started_at = now_ms;
        } else if now_ms.saturating_sub(tracker.interviewer_silence_started_at)
            >= LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS
        {
            // Interviewer spoke and then paused >= 160ms
            if now_ms.saturating_sub(tracker.interviewer_speech_started_at) >= 240 {
                early_endpoint_fired = true;
            }
            tracker.interviewer_currently_speaking = false;
            tracker.interviewer_silence_started_at = 0;
        }
    }

    if bleed_suppressed {
        tracker.last_bleed_at = now_ms;
    }
    if candidate_active {
        tracker.last_candidate_speech_at = now_ms;
        tracker.last_genuine_candidate_mic_at = now_ms;
        tracker.recent_candidate_peak_rms = tracker.recent_candidate_peak_rms.max(mic_rms);
    }

    SpeakerActivityClassification {
        interviewer_active: sys_active,
        candidate_active,
        bleed_suppressed,
        early_endpoint_fired,
    }
}

/// Extract mono 16kHz PCM16 channel ("left" = mic, "right" = system audio).
pub fn extract_mono_channel(stereo_pcm: &[u8], channel: &str) -> Vec<u8> {
    let frames = stereo_pcm.len() / 4;
    let offset = if channel == "left" { 0 } else { 2 };
    let mut out = Vec::with_capacity(frames * 2);
    for f in 0..frames {
        let idx = f * 4 + offset;
        out.push(stereo_pcm[idx]);
        out.push(stereo_pcm[idx + 1]);
    }
    out
}

/// Attenuate left (mic) channel when acoustic speaker bleed is detected.
pub fn attenuate_left_channel(stereo_pcm: &mut [u8], scale: f32) {
    let frames = stereo_pcm.len() / 4;
    for f in 0..frames {
        let off = f * 4;
        let sample = i16::from_le_bytes([stereo_pcm[off], stereo_pcm[off + 1]]);
        let atten = ((sample as f32) * scale).round().clamp(-32768.0, 32767.0) as i16;
        let bytes = atten.to_le_bytes();
        stereo_pcm[off] = bytes[0];
        stereo_pcm[off + 1] = bytes[1];
    }
}

pub struct DualAudioCaptureHandle {
    stop_flag: Arc<AtomicBool>,
}

impl DualAudioCaptureHandle {
    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
    }
}

impl Drop for DualAudioCaptureHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(windows)]
mod wasapi_impl {
    use super::*;
    use anyhow::{anyhow, Result};
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice,
        IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE_ACTIVE, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantClear;

    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    fn pwstr_to_string(p: PWSTR) -> String {
        if p.0.is_null() {
            return String::new();
        }
        unsafe {
            let mut len = 0;
            while *p.0.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(p.0, len);
            let s = String::from_utf16_lossy(slice);
            CoTaskMemFree(Some(p.0 as *const _));
            s
        }
    }

    fn device_friendly_name(dev: &IMMDevice) -> String {
        unsafe {
            if let Ok(store) = dev.OpenPropertyStore(STGM_READ) {
                if let Ok(mut pv) = store.GetValue(&PKEY_Device_FriendlyName) {
                    let s = pv.to_string();
                    let _ = PropVariantClear(&mut pv);
                    if !s.is_empty() {
                        return s;
                    }
                }
            }
            "Audio Device".to_string()
        }
    }

    pub fn list_devices() -> Vec<AudioDeviceInfo> {
        let mut out = Vec::new();
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            let should_uninit = hr.is_ok();
            if let Ok(enumerator) =
                CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
            {
                for (flow, kind) in [(eCapture, "microphone"), (eRender, "system-audio")] {
                    let default_id = enumerator
                        .GetDefaultAudioEndpoint(flow, eConsole)
                        .ok()
                        .and_then(|d| d.GetId().ok())
                        .map(pwstr_to_string)
                        .unwrap_or_default();

                    if let Ok(collection) =
                        enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)
                    {
                        let count = collection.GetCount().unwrap_or(0);
                        for i in 0..count {
                            if let Ok(dev) = collection.Item(i) {
                                let id = dev
                                    .GetId()
                                    .ok()
                                    .map(pwstr_to_string)
                                    .unwrap_or_default();
                                if id.is_empty() {
                                    continue;
                                }
                                let label = device_friendly_name(&dev);
                                out.push(AudioDeviceInfo {
                                    is_default: id == default_id,
                                    id,
                                    label,
                                    kind: kind.to_string(),
                                });
                            }
                        }
                    }
                }
            }
            if should_uninit {
                CoUninitialize();
            }
        }
        out
    }

    fn resolve_device(
        enumerator: &IMMDeviceEnumerator,
        flow: windows::Win32::Media::Audio::EDataFlow,
        device_id: &str,
    ) -> Result<IMMDevice> {
        unsafe {
            if !device_id.is_empty() && device_id != "system-default" {
                let wide: Vec<u16> = device_id.encode_utf16().chain(std::iter::once(0)).collect();
                if let Ok(dev) = enumerator.GetDevice(PCWSTR(wide.as_ptr())) {
                    return Ok(dev);
                }
            }
            enumerator
                .GetDefaultAudioEndpoint(flow, eConsole)
                .map_err(|e| anyhow!("no default audio endpoint: {e}"))
        }
    }

    #[derive(Clone, Copy)]
    pub(crate) struct MixSpec {
        pub(crate) sample_rate: u32,
        pub(crate) channels: u16,
        pub(crate) bits_per_sample: u16,
        pub(crate) is_float: bool,
    }

    fn inspect_mix_format(ptr: *const WAVEFORMATEX) -> MixSpec {
        unsafe {
            let wf = &*ptr;
            let mut is_float = wf.wFormatTag == WAVE_FORMAT_IEEE_FLOAT;
            if wf.wFormatTag == WAVE_FORMAT_EXTENSIBLE && wf.cbSize >= 22 {
                let ext = &*(ptr as *const WAVEFORMATEXTENSIBLE);
                // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {00000003-0000-0010-8000-00aa00389b71}
                if ext.SubFormat.data1 == 3 {
                    is_float = true;
                }
            }
            MixSpec {
                sample_rate: wf.nSamplesPerSec.max(8000),
                channels: wf.nChannels.max(1),
                bits_per_sample: wf.wBitsPerSample.max(8),
                is_float,
            }
        }
    }

    const MAX_RING_SAMPLES: usize = FRAME_SAMPLES_40MS * 4; // 160ms cap prevents mic/loopback drift

    /// Downmix interleaved WASAPI capture buffer to mono f32 [-1.0, 1.0],
    /// then anti-aliased decimate / linearly resample to 16kHz i16.
    pub(crate) struct MonoResampler {
        spec: MixSpec,
        phase: f64,
        last_sample: f32,
    }

    impl MonoResampler {
        pub(crate) fn new(spec: MixSpec) -> Self {
            Self {
                spec,
                phase: 0.0,
                last_sample: 0.0,
            }
        }

        pub(crate) fn push_raw(&mut self, data: &[u8], frames: usize, out: &mut VecDeque<i16>) {
            let ch = self.spec.channels as usize;
            let bytes_per_sample = (self.spec.bits_per_sample / 8) as usize;
            let frame_bytes = ch * bytes_per_sample;
            if frame_bytes == 0 || data.len() < frames * frame_bytes {
                return;
            }
            let mut mono = Vec::with_capacity(frames);
            for f in 0..frames {
                let base = f * frame_bytes;
                let mut sum = 0.0_f32;
                for c in 0..ch {
                    let off = base + c * bytes_per_sample;
                    let s = if self.spec.is_float && bytes_per_sample == 4 {
                        f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
                    } else if bytes_per_sample == 2 {
                        i16::from_le_bytes([data[off], data[off + 1]]) as f32 / 32768.0
                    } else if bytes_per_sample == 3 {
                        // Signed 24-bit little-endian PCM sign-extended to i32
                        let sign = if (data[off + 2] & 0x80) != 0 { 0xFF } else { 0x00 };
                        let v = i32::from_le_bytes([data[off], data[off + 1], data[off + 2], sign]);
                        v as f32 / 8_388_608.0
                    } else if bytes_per_sample == 4 {
                        i32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
                            as f32
                            / 2147483648.0
                    } else {
                        0.0
                    };
                    sum += s;
                }
                mono.push((sum / ch as f32).clamp(-1.0, 1.0));
            }
            if mono.is_empty() {
                return;
            }

            let ratio = self.spec.sample_rate as f64 / TARGET_SAMPLE_RATE as f64;
            let mut pos = self.phase;
            let avg_span = if ratio > 1.25 {
                ratio.floor().max(2.0) as usize
            } else {
                1
            };

            while (pos as usize) < mono.len() {
                let idx = pos as usize;
                let sample = if avg_span > 1 {
                    // Boxcar low-pass averaging window over decimation span suppresses >8kHz aliasing
                    let half = avg_span / 2;
                    let start = idx.saturating_sub(half);
                    let end = (start + avg_span).min(mono.len());
                    let mut acc = 0.0_f32;
                    for &v in &mono[start..end] {
                        acc += v;
                    }
                    (acc / (end - start).max(1) as f32).clamp(-1.0, 1.0)
                } else {
                    let frac = (pos - idx as f64) as f32;
                    let a = if idx == 0 {
                        self.last_sample
                    } else {
                        mono[idx - 1]
                    };
                    let b = mono[idx];
                    (a + (b - a) * frac).clamp(-1.0, 1.0)
                };
                out.push_back((sample * 32767.0).round() as i16);
                pos += ratio;
            }
            self.last_sample = *mono.last().unwrap_or(&0.0);
            self.phase = pos - mono.len() as f64;
            while out.len() > MAX_RING_SAMPLES {
                out.pop_front();
            }
        }
    }

    fn spawn_channel_capture(
        is_loopback: bool,
        device_id: String,
        ring: Arc<Mutex<VecDeque<i16>>>,
        stop_flag: Arc<AtomicBool>,
    ) {
        thread::spawn(move || {
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                let should_uninit = hr.is_ok();
                // Auto-recover on device hot-swap / AUDCLNT_E_DEVICE_INVALIDATED
                while !stop_flag.load(Ordering::Relaxed) {
                    let res = (|| -> Result<()> {
                        let enumerator: IMMDeviceEnumerator =
                            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                        let flow = if is_loopback { eRender } else { eCapture };
                        let device = resolve_device(&enumerator, flow, &device_id)?;
                        let audio_client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                        let mix_ptr = audio_client.GetMixFormat()?;
                        let spec = inspect_mix_format(mix_ptr);
                        let flags = if is_loopback {
                            AUDCLNT_STREAMFLAGS_LOOPBACK
                        } else {
                            0
                        };
                        let init_res = audio_client.Initialize(
                            AUDCLNT_SHAREMODE_SHARED,
                            flags,
                            1_000_000,
                            0,
                            mix_ptr,
                            None,
                        );
                        CoTaskMemFree(Some(mix_ptr as *const _));
                        init_res?;

                        let capture_client: IAudioCaptureClient = audio_client.GetService()?;
                        audio_client.Start()?;

                        let mut resampler = MonoResampler::new(spec);
                        while !stop_flag.load(Ordering::Relaxed) {
                            let mut packet_frames = match capture_client.GetNextPacketSize() {
                                Ok(n) => n,
                                Err(e) => {
                                    let _ = audio_client.Stop();
                                    return Err(anyhow!("GetNextPacketSize failed (device changed?): {e}"));
                                }
                            };
                            if packet_frames == 0 {
                                thread::sleep(Duration::from_millis(8));
                                continue;
                            }
                            while packet_frames > 0 && !stop_flag.load(Ordering::Relaxed) {
                                let mut data_ptr = std::ptr::null_mut();
                                let mut num_frames = 0u32;
                                let mut buf_flags = 0u32;
                                match capture_client.GetBuffer(
                                    &mut data_ptr,
                                    &mut num_frames,
                                    &mut buf_flags,
                                    None,
                                    None,
                                ) {
                                    Ok(()) => {
                                        let n = num_frames as usize;
                                        // AUDCLNT_BUFFERFLAGS_SILENT = 0x2
                                        if (buf_flags & 0x2) != 0 || data_ptr.is_null() {
                                            let out_samples = ((n as f64)
                                                * TARGET_SAMPLE_RATE as f64
                                                / spec.sample_rate as f64)
                                                .round()
                                                as usize;
                                            if let Ok(mut q) = ring.lock() {
                                                for _ in 0..out_samples {
                                                    q.push_back(0);
                                                }
                                                while q.len() > MAX_RING_SAMPLES {
                                                    q.pop_front();
                                                }
                                            }
                                        } else {
                                            let byte_len = n
                                                * (spec.channels as usize)
                                                * ((spec.bits_per_sample / 8) as usize);
                                            let slice = std::slice::from_raw_parts(data_ptr, byte_len);
                                            if let Ok(mut q) = ring.lock() {
                                                resampler.push_raw(slice, n, &mut q);
                                            }
                                        }
                                        let _ = capture_client.ReleaseBuffer(num_frames);
                                    }
                                    Err(e) => {
                                        let _ = audio_client.Stop();
                                        return Err(anyhow!("GetBuffer failed: {e}"));
                                    }
                                }
                                packet_frames = match capture_client.GetNextPacketSize() {
                                    Ok(n) => n,
                                    Err(e) => {
                                        let _ = audio_client.Stop();
                                        return Err(anyhow!("GetNextPacketSize failed: {e}"));
                                    }
                                };
                            }
                        }
                        let _ = audio_client.Stop();
                        Ok(())
                    })();

                    if stop_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Err(err) = res {
                        tracing::warn!(
                            "WASAPI {} stream interrupted ({}), reconnecting in 350ms",
                            if is_loopback { "loopback" } else { "microphone" },
                            err
                        );
                        thread::sleep(Duration::from_millis(350));
                    }
                }
                if should_uninit {
                    CoUninitialize();
                }
            }
        });
    }

    /// Start simultaneous WASAPI capture of microphone (L) + system loopback (R),
    /// emitting 40ms stereo 16kHz PCM16 packets (2,560 bytes each) into `tx`.
    pub fn start_dual_capture(
        input_device_id: String,
        output_device_id: String,
        capture_mic: bool,
        tx: mpsc::Sender<Vec<u8>>,
    ) -> DualAudioCaptureHandle {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let mic_ring = Arc::new(Mutex::new(VecDeque::<i16>::with_capacity(4096)));
        let sys_ring = Arc::new(Mutex::new(VecDeque::<i16>::with_capacity(4096)));

        if capture_mic {
            spawn_channel_capture(false, input_device_id, mic_ring.clone(), stop_flag.clone());
        }
        spawn_channel_capture(true, output_device_id, sys_ring.clone(), stop_flag.clone());

        let mixer_stop = stop_flag.clone();
        thread::spawn(move || {
            let interval = Duration::from_millis(40);
            let mut next_tick = std::time::Instant::now() + interval;
            while !mixer_stop.load(Ordering::Relaxed) {
                let now = std::time::Instant::now();
                if next_tick > now {
                    thread::sleep(next_tick - now);
                }
                next_tick += interval;
                // Clamp drift so OS sleep/scheduling hiccups never trigger a burst of empty packets
                let after = std::time::Instant::now();
                if next_tick + interval < after {
                    next_tick = after + interval;
                }
                let mut pcm = Vec::with_capacity(FRAME_SAMPLES_40MS * 4);
                let mut mic_q = mic_ring.lock().unwrap();
                let mut sys_q = sys_ring.lock().unwrap();
                for _ in 0..FRAME_SAMPLES_40MS {
                    let l = mic_q.pop_front().unwrap_or(0);
                    let r = sys_q.pop_front().unwrap_or(0);
                    pcm.extend_from_slice(&l.to_le_bytes());
                    pcm.extend_from_slice(&r.to_le_bytes());
                }
                drop(mic_q);
                drop(sys_q);
                if tx.blocking_send(pcm).is_err() {
                    mixer_stop.store(true, Ordering::SeqCst);
                    break;
                }
            }
        });

        DualAudioCaptureHandle { stop_flag }
    }

    pub fn now_epoch_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}

#[cfg(not(windows))]
mod wasapi_impl {
    use super::*;
    pub fn list_devices() -> Vec<AudioDeviceInfo> {
        Vec::new()
    }
    pub fn start_dual_capture(
        _input_device_id: String,
        _output_device_id: String,
        _capture_mic: bool,
        _tx: mpsc::Sender<Vec<u8>>,
    ) -> DualAudioCaptureHandle {
        DualAudioCaptureHandle {
            stop_flag: Arc::new(AtomicBool::new(true)),
        }
    }
    pub fn now_epoch_ms() -> u64 {
        0
    }
}

pub use wasapi_impl::{list_devices, now_epoch_ms, start_dual_capture};

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_stereo(frames: usize, mic_fn: impl Fn(usize) -> i16, sys_fn: impl Fn(usize) -> i16) -> Vec<u8> {
        let mut buf = Vec::with_capacity(frames * 4);
        for i in 0..frames {
            buf.extend_from_slice(&mic_fn(i).to_le_bytes());
            buf.extend_from_slice(&sys_fn(i).to_le_bytes());
        }
        buf
    }

    #[test]
    fn suppresses_delayed_loudspeaker_bleed_and_detects_160ms_early_endpoint() {
        let mut tracker = StereoSpeakerTracker::default();
        // Interviewer talking loudly on system audio; mic picks up 5ms (80-sample) delayed attenuated bleed
        let bleed_frame = synth_stereo(
            640,
            |i| {
                if i >= 72 {
                    (((i - 72) as f32 * 0.14).sin() * 1400.0) as i16
                } else {
                    0
                }
            },
            |i| ((i as f32 * 0.14).sin() * 4200.0) as i16,
        );
        let lvl = analyze_stereo_pcm_level(&bleed_frame, 1000).unwrap();
        let act = classify_speaker_activity(&lvl, &mut tracker, 1000);
        assert!(act.interviewer_active);
        assert!(act.bleed_suppressed, "expected delayed bleed to be suppressed (corr={})", lvl.correlation);
        assert!(!act.candidate_active);

        // Keep speaking through 1320ms
        let lvl2 = analyze_stereo_pcm_level(&bleed_frame, 1320).unwrap();
        let _ = classify_speaker_activity(&lvl2, &mut tracker, 1320);

        // Now silence for 200ms -> should fire 160ms early endpoint once!
        let silent = vec![0u8; 640 * 4];
        let s1 = analyze_stereo_pcm_level(&silent, 1360).unwrap();
        assert!(!classify_speaker_activity(&s1, &mut tracker, 1360).early_endpoint_fired);
        let s2 = analyze_stereo_pcm_level(&silent, 1540).unwrap();
        assert!(classify_speaker_activity(&s2, &mut tracker, 1540).early_endpoint_fired);
        // Should not double-fire
        let s3 = analyze_stereo_pcm_level(&silent, 1600).unwrap();
        assert!(!classify_speaker_activity(&s3, &mut tracker, 1600).early_endpoint_fired);
    }

    #[test]
    #[cfg(windows)]
    fn wasapi_enumerates_audio_devices() {
        let devices = list_devices();
        for d in &devices {
            assert!(!d.id.is_empty());
            assert!(!d.label.trim().is_empty());
        }
    }

    #[test]
    #[cfg(windows)]
    fn resampler_decimates_48khz_with_anti_aliasing_decodes_24bit_and_caps_ring() {
        use std::collections::VecDeque;
        // 48 kHz mono 24-bit PCM: constant +0.5 amplitude (0x400000 in 24-bit signed LE = [0x00, 0x00, 0x40])
        let spec = wasapi_impl::MixSpec {
            sample_rate: 48_000,
            channels: 1,
            bits_per_sample: 24,
            is_float: false,
        };
        let mut resampler = wasapi_impl::MonoResampler::new(spec);
        let mut raw = Vec::with_capacity(4800 * 3);
        for _ in 0..4800 {
            raw.extend_from_slice(&[0x00, 0x00, 0x40]);
        }
        let mut out = VecDeque::new();
        resampler.push_raw(&raw, 4800, &mut out);
        assert_eq!(out.len(), 1600);
        assert!((out[100] - 16384).abs() <= 4, "24-bit +0.5 sample decoded as {}", out[100]);

        // Pushing 1 second of 48kHz audio must stay strictly bounded to MAX_RING_SAMPLES (160ms = 2560 samples)
        let mut big = Vec::with_capacity(48_000 * 3);
        for _ in 0..48_000 {
            big.extend_from_slice(&[0x00, 0x00, 0x20]);
        }
        resampler.push_raw(&big, 48_000, &mut out);
        assert_eq!(out.len(), FRAME_SAMPLES_40MS * 4);
    }
}
