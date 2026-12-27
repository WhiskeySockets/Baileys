//! `cargo +nightly fuzz run thumbnail -O -s none -- -max_len=60000 -timeout=5` in the folder above, with JPEGs of all
//! kinds and shapes in `corpus/thumbnail`. A file that takes over `MAX_BYTES` of memory or five seconds is a failure too.
#![no_main]

use std::{
    alloc::{GlobalAlloc, Layout, System},
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
};

use libfuzzer_sys::fuzz_target;
use thumbnail::make;

// not as a crate: that one also builds a library for JavaScript, which does not link without a sanitizer
#[path = "../../src/thumbnail.rs"]
mod thumbnail;

const MAX_BYTES: usize = 180 << 20;

/// Has no memory left above `MAX_BYTES`, which ends the process as in WebAssembly.
struct Limited;

static USED: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static ALLOCATOR: Limited = Limited;

unsafe impl GlobalAlloc for Limited {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if USED.fetch_add(layout.size(), Relaxed) + layout.size() > MAX_BYTES {
            return std::ptr::null_mut();
        }
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        USED.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(at, layout) }
    }
}

fuzz_target!(|data: &[u8]| {
    for width in [32, 192, 320] {
        if let Ok(made) = make(data, width, || false) {
            assert!(made.jpeg.starts_with(&[0xff, 0xd8]) && made.jpeg.ends_with(&[0xff, 0xd9]));
            assert!(made.width > 0 && made.height > 0);
        }
    }
});
