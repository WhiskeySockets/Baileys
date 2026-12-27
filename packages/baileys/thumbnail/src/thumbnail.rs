//! Makes a small JPEG of a JPEG. All of this is safe Rust; what crosses into JavaScript is in `lib.rs`.

use std::{
    collections::VecDeque,
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
};

use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::{JpegDecoder, JpegScale, errors::DecodeErrors};

/// Larger pictures are refused. It is the limit of the decoder in jimp too.
const MAX_PIXELS: usize = 100_000_000;
/// A progressive picture stays in memory as coefficients, two bytes for each sample, until its last scan is read. This is
/// enough for 67 megapixels in gray (`MAX_DETAIL_BLOCKS` stops usual ones at 64), 44 with the usual 4:2:0 colours and 22 with colours at full size.
const MAX_COEFFICIENT_BYTES: usize = 128 << 20;
/// Other pictures with a scan for each colour are rare. The decoder keeps their coefficients and also all samples, together
/// four bytes for each. With the file itself this must stay under the 256 MB that the module can have.
const MAX_SPLIT_BYTES: usize = 192 << 20;
/// How often the decoder may report progress. It does so for every `WORK_STEP` blocks, every scan and every part of the
/// headers. A few bytes in the file can make it go over the whole picture again, so the size of the file says little about
/// the work.
const MAX_WORK: usize = 2048;
const WORK_STEP: usize = 4096;
/// How many blocks the scans for details may go over, together and counted as if each had all 63 details. When the data
/// of such a scan ends early, the decoder fills in zeros and can find every detail of every block in them. That takes
/// about 20 times as long as `MAX_WORK` expects, for a few bytes. The usual scans of a photo go over the brightness three
/// times and over each colour twice. Photos with colours reach `MAX_COEFFICIENT_BYTES` before this, gray ones reach this
/// first, at 64 megapixels.
const MAX_DETAIL_BLOCKS: u64 = 3_000_000;
/// The original is decoded with at most four times the width and height of the thumbnail, or at 1/8. So this bounds the
/// work and memory for every shape, also for a narrow original that is 65535 pixels high.
const MAX_NEW_PIXELS: usize = 500_000;
/// Pictures have about ten. More than this and a damaged file is not for another decoder either.
const MAX_DAMAGED_SCANS: usize = 64;
const QUALITY: u8 = 50;

pub struct Thumbnail {
    pub jpeg: Vec<u8>,
    /// The size of the original as it is seen, so after turning it.
    pub width: u32,
    pub height: u32,
}

/// Why there is no thumbnail.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// Not a JPEG, damaged, or of a kind that the decoder does not read.
    Unreadable = 1,
    /// The original or the thumbnail has too many pixels.
    TooLarge = 2,
    /// `MAX_WORK`, `MAX_DETAIL_BLOCKS` or the time was used up. A decoder without a limit could take minutes for this file.
    TooMuchWork = 3,
}

/// A thumbnail `width` pixels wide, upright and with the shape of the original. `is_late` is asked again and again, and
/// ends the work as soon as it says so. The other limits are the same on every machine, but seconds are not.
pub fn make(
    data: &[u8],
    width: usize,
    is_late: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<Thumbnail, Refused> {
    match read(data, width, is_late) {
        // the damage may be in front of thousands of scans, and a decoder that goes on after it would read them all
        Err(Refused::Unreadable) if scans(data).count() > MAX_DAMAGED_SCANS => Err(Refused::TooMuchWork),
        result => result,
    }
}

/// What follows the marker of each scan. Inside the data of a scan, 0xff never comes before 0xda.
fn scans(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    data.windows(2).enumerate().filter(|(_, bytes)| bytes == b"\xff\xda").map(|(at, _)| &data[at + 2..])
}

/// What the scans of a picture say they hold, by the number that the file gives to each component.
struct Contents {
    has_first_scan: [bool; 256],
    /// How many details of each block all scans read together.
    details: [u64; 256],
}

/// A scan starts with its length (two bytes), how many components it has, the number and the tables of each, and the first
/// and the last detail. Detail 0 is the average colour of a block. Scans for the others have only one component.
fn contents(data: &[u8]) -> Contents {
    let mut contents = Contents { has_first_scan: [false; 256], details: [0; 256] };
    for scan in scans(data) {
        let count = scan.get(2).map_or(0, |count| usize::from(*count));
        let (Some(components), Some([first, last])) =
            (scan.get(3..3 + count * 2), scan.get(3 + count * 2..5 + count * 2))
        else {
            continue;
        };
        for component in components.iter().step_by(2).map(|component| usize::from(*component)) {
            if *first == 0 {
                contents.has_first_scan[component] = true;
            } else {
                contents.details[component] += u64::from(last.saturating_sub(*first)) + 1;
            }
        }
    }
    contents
}

/// How many details the scans read in all blocks together. The largest component counts with the most details, and so on:
/// that is never too few, whichever number belongs to which component.
fn all_details(mut details: [u64; 256], mut blocks: [u64; 4]) -> u64 {
    details.sort_unstable_by(|a, b| b.cmp(a));
    blocks.sort_unstable_by(|a, b| b.cmp(a));
    details.iter().zip(blocks).map(|(details, blocks)| details * blocks).sum()
}

fn refuse(error: DecodeErrors) -> Refused {
    match error {
        DecodeErrors::Cancelled => Refused::TooMuchWork,
        _ => Refused::Unreadable,
    }
}

fn read(data: &[u8], width: usize, is_late: impl Fn() -> bool + Send + Sync + 'static) -> Result<Thumbnail, Refused> {
    if width == 0 || width > usize::from(u16::MAX) {
        return Err(Refused::TooLarge);
    }
    let options = DecoderOptions::default()
        .set_strict_mode(true)
        .set_max_width(usize::from(u16::MAX))
        .set_max_height(usize::from(u16::MAX))
        .jpeg_set_max_scans(MAX_WORK)
        .jpeg_set_out_colorspace(ColorSpace::RGB);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(data), options);
    let work = AtomicUsize::new(0);
    decoder.set_cancel(move || work.fetch_add(1, Relaxed) >= MAX_WORK || is_late());
    decoder.set_cancel_interval(WORK_STEP);
    decoder.decode_headers().map_err(refuse)?;
    let info = decoder.info().ok_or(Refused::Unreadable)?;
    let stored = (usize::from(info.width), usize::from(info.height));
    if stored.0 == 0 || stored.1 == 0 {
        return Err(Refused::Unreadable);
    }
    let pixels = stored.0 * stored.1;
    if pixels > MAX_PIXELS {
        return Err(Refused::TooLarge);
    }
    if decoder.buffers_all_coefficients() != Some(false) {
        // colours usually have fewer samples than the brightness
        let planes = decoder.raw_output().layout().ok_or(Refused::TooLarge)?;
        let samples: usize = planes.iter().map(|plane| plane.byte_size).sum();
        let is_too_large =
            if info.sof.is_progressive() { samples * 2 > MAX_COEFFICIENT_BYTES } else { samples * 4 > MAX_SPLIT_BYTES };
        if is_too_large {
            return Err(Refused::TooLarge);
        }
        let contents = contents(data);
        // first, because an unreadable file may go to another decoder, which has no such limit
        if all_details(contents.details, planes.map(|plane| plane.byte_size as u64 / 64)) > MAX_DETAIL_BLOCKS * 63 {
            return Err(Refused::TooMuchWork);
        }
        // the decoder would leave a component gray that never comes, and the thumbnail would have the wrong colours
        if contents.has_first_scan.iter().filter(|has| **has).count() < usize::from(info.components) {
            return Err(Refused::Unreadable);
        }
    }

    let turn = info.exif_data.as_deref().and_then(orientation).unwrap_or(1);
    let on_side = turn >= 5;
    let (full_width, full_height) = if on_side { (stored.1, stored.0) } else { stored };
    let height = ((full_height * width + full_width / 2) / full_width).max(1);
    if height > usize::from(u16::MAX) || width * height > MAX_NEW_PIXELS {
        return Err(Refused::TooLarge);
    }

    // the decoder can leave out details while it reads; twice the new size keeps the result as good as from the full one
    let new_stored = if on_side { (height, width) } else { (width, height) };
    let scale = [(8, JpegScale::Eighth), (4, JpegScale::Quarter), (2, JpegScale::Half)]
        .into_iter()
        .find(|(by, _)| stored.0 / by >= new_stored.0 * 2 && stored.1 / by >= new_stored.1 * 2)
        .map(|(_, scale)| scale);
    decoder.set_options(options.jpeg_set_scale(scale));
    let decoded = decoder.decode().map_err(refuse)?;
    let size = match scale {
        Some(scale) => decoder.scaled_dimensions(scale).ok_or(Refused::Unreadable)?,
        None => stored,
    };
    if decoded.len() != size.0 * size.1 * 3 {
        return Err(Refused::Unreadable);
    }

    let small = resize(&decoded, size, new_stored);
    let upright = turn_upright(&small, new_stored, turn);
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, QUALITY)
        .encode(&upright, width as u16, height as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|_| Refused::Unreadable)?;
    Ok(Thumbnail { jpeg, width: full_width as u32, height: full_height as u32 })
}

/// For each new pixel of a row or column: the first old one it is made of, and the share of each. The shares fall off
/// evenly from the middle, over one new pixel to both sides, or one old pixel when the picture grows.
fn shares(old: usize, new: usize) -> Vec<(usize, Vec<f32>)> {
    let step = old as f32 / new as f32;
    let reach = step.max(1.0);
    (0..new)
        .map(|i| {
            let middle = (i as f32 + 0.5) * step;
            let first = ((middle - reach).max(0.0) as usize).min(old - 1);
            let last = ((middle + reach).ceil() as usize).clamp(first + 1, old);
            let mut weights: Vec<f32> =
                (first..last).map(|at| (1.0 - ((at as f32 + 0.5 - middle) / reach).abs()).max(0.0)).collect();
            let sum: f32 = weights.iter().sum();
            if sum > 0.0 {
                weights.iter_mut().for_each(|weight| *weight /= sum);
            } else {
                weights.truncate(1);
                weights[0] = 1.0;
            }
            (first, weights)
        })
        .collect()
}

fn resize(pixels: &[u8], old: (usize, usize), new: (usize, usize)) -> Vec<u8> {
    let columns = shares(old.0, new.0);
    let rows = shares(old.1, new.1);
    let mut result = Vec::with_capacity(new.0 * new.1 * 3);
    // the new rows that the current old one belongs to, as sums so far; there are never more than a few
    let mut open: VecDeque<Vec<f32>> = VecDeque::new();
    let mut narrow = vec![0f32; new.0 * 3];
    let (mut done, mut next) = (0, 0);
    for (y, row) in pixels.chunks_exact(old.0 * 3).enumerate() {
        narrow.fill(0.0);
        for ((first, weights), out) in columns.iter().zip(narrow.as_chunks_mut::<3>().0) {
            for (pixel, weight) in row[first * 3..].as_chunks::<3>().0.iter().zip(weights) {
                for (sum, value) in out.iter_mut().zip(pixel) {
                    *sum += f32::from(*value) * weight;
                }
            }
        }

        while rows.get(next).is_some_and(|(first, _)| *first <= y) {
            open.push_back(vec![0f32; new.0 * 3]);
            next += 1;
        }
        for ((first, weights), sums) in rows[done..next].iter().zip(&mut open) {
            if let Some(weight) = weights.get(y - first) {
                for (sum, value) in sums.iter_mut().zip(&narrow) {
                    *sum += value * weight;
                }
            }
        }
        while done < next && rows[done].0 + rows[done].1.len() == y + 1 {
            result.extend(open.pop_front().unwrap_or_default().iter().map(|sum| (sum + 0.5) as u8));
            done += 1;
        }
    }
    result
}

/// `size` is the one before turning.
fn turn_upright(pixels: &[u8], (width, height): (usize, usize), orientation: u8) -> Vec<u8> {
    let (new_width, new_height) = if orientation >= 5 { (height, width) } else { (width, height) };
    let mut result = Vec::with_capacity(pixels.len());
    for y in 0..new_height {
        for x in 0..new_width {
            let (from_x, from_y) = match orientation {
                2 => (width - 1 - x, y),
                3 => (width - 1 - x, height - 1 - y),
                4 => (x, height - 1 - y),
                5 => (y, x),
                6 => (y, height - 1 - x),
                7 => (width - 1 - y, height - 1 - x),
                8 => (width - 1 - y, x),
                _ => (x, y),
            };
            let at = (from_y * width + from_x) * 3;
            result.extend_from_slice(&pixels[at..at + 3]);
        }
    }
    result
}

/// How to turn the picture, from 1 (it is upright) to 8, out of the TIFF structure of the EXIF data.
fn orientation(exif: &[u8]) -> Option<u8> {
    let exif = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let is_big_endian = match exif.get(..2)? {
        b"MM" => true,
        b"II" => false,
        _ => return None,
    };
    let short = |at: usize| {
        let bytes = exif.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if is_big_endian { u16::from_be_bytes(bytes) } else { u16::from_le_bytes(bytes) })
    };
    let long = |at: usize| {
        let bytes = exif.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if is_big_endian { u32::from_be_bytes(bytes) } else { u32::from_le_bytes(bytes) } as usize)
    };
    let directory = long(4)?;
    for entry in 0..usize::from(short(directory)?) {
        let at = directory.checked_add(2 + entry * 12)?;
        if short(at)? == 0x0112 {
            return u8::try_from(short(at + 8)?).ok().filter(|value| (1..=8).contains(value));
        }
    }
    None
}
