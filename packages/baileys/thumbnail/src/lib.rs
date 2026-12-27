//! The WebAssembly side: JavaScript copies a file in, asks for a thumbnail and copies it out.
//!
//! There is no state between two calls but the last result, and a new instance is as good as an old one.

use std::cell::RefCell;

pub mod thumbnail;

#[link(wasm_import_module = "baileys")]
unsafe extern "C" {
    /// 1 if the time for this picture is over. WebAssembly has no clock of its own.
    safe fn is_late() -> u32;
}

struct Files {
    input: Vec<u8>,
    output: Vec<u8>,
    size: (u32, u32),
}

thread_local! {
    static FILES: RefCell<Files> = const { RefCell::new(Files { input: Vec::new(), output: Vec::new(), size: (0, 0) }) };
}

/// Makes room for a file and says where to put it.
#[unsafe(no_mangle)]
pub extern "C" fn open(length: usize) -> *mut u8 {
    FILES.with_borrow_mut(|files| {
        files.input = vec![0; length];
        files.input.as_mut_ptr()
    })
}

/// Makes the thumbnail. 0 if there is one, otherwise why there is none, see `Refused`.
#[unsafe(no_mangle)]
pub extern "C" fn make(width: usize) -> u32 {
    FILES.with_borrow_mut(|files| {
        let input = std::mem::take(&mut files.input);
        match thumbnail::make(&input, width, || is_late() != 0) {
            Ok(made) => {
                files.output = made.jpeg;
                files.size = (made.width, made.height);
                0
            }
            Err(refused) => {
                files.output = Vec::new();
                files.size = (0, 0);
                refused as u32
            }
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn thumbnail() -> *const u8 {
    FILES.with_borrow(|files| files.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn thumbnail_length() -> usize {
    FILES.with_borrow(|files| files.output.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn width() -> u32 {
    FILES.with_borrow(|files| files.size.0)
}

#[unsafe(no_mangle)]
pub extern "C" fn height() -> u32 {
    FILES.with_borrow(|files| files.size.1)
}
