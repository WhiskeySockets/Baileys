//! The audio and video endpoints one call exchanges with JS.
//!
//! Audio is PCM (s16, mono, 16 kHz, 960-sample frames) both ways; in a group call the engine mixes
//! every participant into the one speaker stream. Video is H.264 Annex-B access units: JS pushes
//! them with a 90 kHz timestamp and pulls the peer's reassembled ones.

use std::cell::Cell;
use std::sync::Arc;

use wacore::voip_control::{
    AudioSink, AudioSource, TimedVideoFrame, VideoFrame, VideoSink, VideoSource,
};
use whatsapp_rust::voip::direct::{DirectAudio, DirectVideo};

/// Frames of microphone PCM buffered ahead of the engine (60 ms each).
const MIC_CAPACITY: usize = 16;
/// Frames of decoded PCM buffered for the app before the oldest is dropped.
const SPEAKER_CAPACITY: usize = 32;
/// Access units buffered ahead of the engine. Small, so a forced IDR goes out quickly.
const VIDEO_IN_CAPACITY: usize = 8;
/// Received access units buffered for the app.
const VIDEO_OUT_CAPACITY: usize = 64;
/// 90 kHz ticks per frame at the 15 fps WhatsApp starts video at.
pub const DEFAULT_VIDEO_STRIDE: u32 = 90_000 / 15;

struct PcmSource(async_channel::Receiver<Vec<i16>>);
impl AudioSource for PcmSource {
    fn frames(&self) -> async_channel::Receiver<Vec<i16>> {
        self.0.clone()
    }
}

struct PcmSink(async_channel::Sender<Vec<i16>>);
impl AudioSink for PcmSink {
    fn playout(&self) -> async_channel::Sender<Vec<i16>> {
        self.0.clone()
    }
}

/// Access units pushed from JS with their own timestamps. `frames()` is the untimed path the
/// engine only uses when `timed_frames()` is `None`, so it stays empty.
pub struct JsVideoSource {
    untimed: async_channel::Receiver<Vec<u8>>,
    timed: async_channel::Receiver<TimedVideoFrame>,
    stride: u32,
}

impl VideoSource for JsVideoSource {
    fn frames(&self) -> async_channel::Receiver<Vec<u8>> {
        self.untimed.clone()
    }

    fn timed_frames(&self) -> Option<async_channel::Receiver<TimedVideoFrame>> {
        Some(self.timed.clone())
    }

    fn rtp_timestamp_stride(&self) -> u32 {
        self.stride
    }
}

pub struct JsVideoSink(async_channel::Sender<VideoFrame>);
impl VideoSink for JsVideoSink {
    fn playout(&self) -> async_channel::Sender<VideoFrame> {
        self.0.clone()
    }
}

/// Both directions of one call's media. The video channels live as long as the call, so a video
/// stream started, stopped and resumed later reuses them.
pub struct CallPorts {
    pub mic: async_channel::Sender<Vec<i16>>,
    pub speaker: async_channel::Receiver<Vec<i16>>,
    audio: Option<DirectAudio>,
    pub video_in: async_channel::Sender<TimedVideoFrame>,
    video_in_rx: async_channel::Receiver<TimedVideoFrame>,
    /// Never sent on; keeps `JsVideoSource::frames()` open.
    _untimed_tx: async_channel::Sender<Vec<u8>>,
    untimed_rx: async_channel::Receiver<Vec<u8>>,
    video_out_tx: async_channel::Sender<VideoFrame>,
    pub video_out: async_channel::Receiver<VideoFrame>,
    stride: Cell<u32>,
}

impl CallPorts {
    pub fn new() -> Self {
        let (mic, mic_rx) = async_channel::bounded(MIC_CAPACITY);
        let (speaker_tx, speaker) = async_channel::bounded(SPEAKER_CAPACITY);
        let (video_in, video_in_rx) = async_channel::bounded(VIDEO_IN_CAPACITY);
        let (untimed_tx, untimed_rx) = async_channel::bounded(1);
        let (video_out_tx, video_out) = async_channel::bounded(VIDEO_OUT_CAPACITY);
        CallPorts {
            mic,
            speaker,
            audio: Some(DirectAudio::Pcm {
                source: Arc::new(PcmSource(mic_rx)),
                sink: Arc::new(PcmSink(speaker_tx)),
            }),
            video_in,
            video_in_rx,
            _untimed_tx: untimed_tx,
            untimed_rx,
            video_out_tx,
            video_out,
            stride: Cell::new(DEFAULT_VIDEO_STRIDE),
        }
    }

    /// The PCM endpoints for the engine. Only the first call gets them.
    pub fn take_audio(&mut self) -> DirectAudio {
        self.audio.take().expect("audio endpoints handed out twice")
    }

    /// Sets the 90 kHz frame stride from a frame rate; 0 keeps the current one.
    pub fn set_fps(&self, fps: f64) {
        if fps.is_finite() && fps > 0.0 {
            let stride = (90_000.0 / fps).round().clamp(1.0, u32::MAX as f64) as u32;
            self.stride.set(stride);
        }
    }

    /// A source over the shared input channel. Drops access units queued while no source was
    /// attached, so a resumed stream does not start with stale, undecodable frames.
    pub fn video_source(&self) -> JsVideoSource {
        while self.video_in_rx.try_recv().is_ok() {}
        JsVideoSource {
            untimed: self.untimed_rx.clone(),
            timed: self.video_in_rx.clone(),
            stride: self.stride.get(),
        }
    }

    pub fn video_sink(&self) -> JsVideoSink {
        JsVideoSink(self.video_out_tx.clone())
    }

    pub fn direct_video(&self) -> DirectVideo {
        DirectVideo {
            source: Arc::new(self.video_source()),
            sink: Arc::new(self.video_sink()),
        }
    }
}
