//! A single-threaded `wacore::runtime::Runtime` over the JS event loop.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures::future::{AbortHandle as FutAbort, Abortable};
use wacore::runtime::{AbortHandle, Runtime};

pub struct JsRuntime;

#[async_trait::async_trait(?Send)]
impl Runtime for JsRuntime {
    fn spawn(&self, future: Pin<Box<dyn Future<Output = ()> + 'static>>) -> AbortHandle {
        let (handle, registration) = FutAbort::new_pair();
        wasm_bindgen_futures::spawn_local(async move {
            let _ = Abortable::new(future, registration).await;
        });
        AbortHandle::new(move || handle.abort())
    }

    fn spawn_detached(&self, future: Pin<Box<dyn Future<Output = ()> + 'static>>) {
        wasm_bindgen_futures::spawn_local(future);
    }

    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()>>> {
        let ms = u32::try_from(duration.as_millis()).unwrap_or(u32::MAX);
        Box::pin(gloo_timers::future::TimeoutFuture::new(ms))
    }

    fn spawn_blocking(&self, f: Box<dyn FnOnce() + 'static>) -> Pin<Box<dyn Future<Output = ()>>> {
        f();
        Box::pin(async {})
    }

    fn yield_now(&self) -> Option<Pin<Box<dyn Future<Output = ()>>>> {
        Some(Box::pin(gloo_timers::future::TimeoutFuture::new(0)))
    }

    fn yield_frequency(&self) -> u32 {
        1
    }
}
