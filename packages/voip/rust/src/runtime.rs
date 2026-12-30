//! A single-threaded `wacore::runtime::Runtime` over the JS event loop.
//!
//! All `sleep()` futures across every active call share one JS `setTimeout` and one reusable
//! `wasm_bindgen::Closure`, instead of allocating a new closure and JS timer handle on every
//! 20 ms playout tick.

use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

#[cfg(target_arch = "wasm32")]
use futures::future::{AbortHandle as FutAbort, Abortable};
#[cfg(target_arch = "wasm32")]
use wacore::runtime::{AbortHandle, Runtime};

#[cfg(target_arch = "wasm32")]
mod host {
    use wasm_bindgen::prelude::*;

    pub type Handle = JsValue;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_name = setTimeout)]
        fn set_timeout(handler: &js_sys::Function, timeout: i32) -> JsValue;

        #[wasm_bindgen(js_name = clearTimeout)]
        pub fn clear(id: JsValue);

        #[wasm_bindgen(js_namespace = performance, js_name = now)]
        pub fn now() -> f64;

        #[wasm_bindgen(thread_local_v2, js_namespace = performance, js_name = timeOrigin)]
        static ORIGIN: f64;
    }

    pub fn fallback_ms() -> f64 {
        ORIGIN.with(|origin| js_sys::Date::now() - origin)
    }

    pub fn arm(delay: i32) -> Handle {
        thread_local! {
            static CALLBACK: Closure<dyn FnMut()> = Closure::new(super::on_timer_fire);
        }
        CALLBACK.with(|cb| set_timeout(cb.as_ref().unchecked_ref(), delay))
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod host {
    pub type Handle = i32;
    pub fn now() -> f64 {
        0.0
    }
    pub fn fallback_ms() -> f64 {
        123.0
    }
    pub fn arm(_: i32) -> Handle {
        1
    }
    pub fn clear(_: Handle) {}
}

fn now_us() -> u64 {
    clock_us(host::now())
}

fn clock_us(ms: f64) -> u64 {
    // A broken performance.now() must not freeze the queue or restart it at zero.
    let ms = if ms.is_finite() {
        ms
    } else {
        host::fallback_ms()
    };
    (ms.max(0.0) * 1_000.0) as u64
}

struct TimerEntry {
    deadline_us: u64,
    id: u64,
    waker: Waker,
}

/// Pure deadline queue shared across all `sleep()` futures in one WASM instance.
/// Keeps entries sorted descending by `(deadline_us, id)` so the earliest deadline is at the back
/// (O(1) peek/pop) with zero `BTreeMap` code-size overhead.
struct TimerWheelCore<T> {
    next_id: u64,
    /// Pending sleeps sorted descending by `(deadline_us, id)` (earliest at `last()`).
    entries: Vec<TimerEntry>,
    /// Currently armed timer as `(deadline_us, timer_id)`.
    armed: Option<(u64, T)>,
}

impl<T> TimerWheelCore<T> {
    const fn new() -> Self {
        Self {
            next_id: 0,
            entries: Vec::new(),
            armed: None,
        }
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1);
        id
    }

    fn insert(&mut self, deadline_us: u64, id: u64, waker: Waker) {
        // Keep descending order so the earliest deadline sits at the end.
        let pos = self
            .entries
            .partition_point(|e| (e.deadline_us, e.id) > (deadline_us, id));
        self.entries.insert(
            pos,
            TimerEntry {
                deadline_us,
                id,
                waker,
            },
        );
    }

    fn earliest_deadline(&self) -> Option<u64> {
        self.entries.last().map(|e| e.deadline_us)
    }

    fn reschedule<Arm, Clear>(&mut self, now: u64, arm: Arm, clear: Clear)
    where
        Arm: FnOnce(i32) -> T,
        Clear: FnOnce(T),
    {
        let Some(earliest) = self.earliest_deadline() else {
            if let Some((_, tid)) = self.armed.take() {
                clear(tid);
            }
            return;
        };

        if self
            .armed
            .as_ref()
            .is_some_and(|(deadline, _)| *deadline == earliest)
        {
            return;
        }
        if let Some((_, tid)) = self.armed.take() {
            clear(tid);
        }

        let delay_ms = earliest
            .saturating_sub(now)
            .div_ceil(1_000)
            .min(i32::MAX as u64) as i32;
        let tid = arm(delay_ms);
        self.armed = Some((earliest, tid));
    }

    fn drain_ready(&mut self, now: u64) -> Vec<Waker> {
        self.armed = None;
        let mut ready = Vec::new();
        while let Some(entry) = self.entries.last() {
            if entry.deadline_us > now {
                break;
            }
            ready.push(self.entries.pop().unwrap().waker);
        }
        ready
    }

    fn position(&self, deadline_us: u64, id: u64) -> Option<usize> {
        self.entries
            .binary_search_by(|entry| (deadline_us, id).cmp(&(entry.deadline_us, entry.id)))
            .ok()
    }

    fn remove<Arm, Clear>(
        &mut self,
        deadline_us: u64,
        id: u64,
        now: u64,
        arm: Arm,
        clear: Clear,
    ) -> Option<Waker>
    where
        Arm: FnOnce(i32) -> T,
        Clear: FnOnce(T),
    {
        let pos = self.position(deadline_us, id)?;
        let removed = self.entries.remove(pos);
        self.reschedule(now, arm, clear);
        Some(removed.waker)
    }
}

thread_local! {
    static WHEEL: RefCell<TimerWheelCore<host::Handle>> = const { RefCell::new(TimerWheelCore::new()) };
}

fn on_timer_fire() {
    let ready = WHEEL.with(|cell| {
        let mut wheel = cell.borrow_mut();
        let now = now_us();
        let ready = wheel.drain_ready(now);
        wheel.reschedule(now, host::arm, host::clear);
        ready
    });
    // Wake outside the RefCell borrow so re-entrant poll()/drop() calls can add or cancel timers.
    for waker in ready {
        waker.wake();
    }
}

struct WheelSleep {
    deadline_us: u64,
    id: u64,
    registered: bool,
}

impl WheelSleep {
    fn new(duration: Duration) -> Self {
        let delay_us = u64::try_from(duration.as_micros()).unwrap_or(u64::MAX);
        let deadline_us = now_us().saturating_add(delay_us);
        let id = WHEEL.with(|cell| cell.borrow_mut().alloc_id());
        Self {
            deadline_us,
            id,
            registered: false,
        }
    }
}

impl Future for WheelSleep {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        // Only the timer callback completes a sleep. Even a zero-duration yield must
        // return control to JS, including when another future polls us again first.
        if self.registered {
            let mut waker = cx.waker().clone();
            self.registered = WHEEL.with(|cell| {
                let mut wheel = cell.borrow_mut();
                let Some(pos) = wheel.position(self.deadline_us, self.id) else {
                    return false;
                };
                // Drop the old waker after releasing the borrow.
                std::mem::swap(&mut wheel.entries[pos].waker, &mut waker);
                true
            });
            return if self.registered {
                Poll::Pending
            } else {
                Poll::Ready(())
            };
        }

        let waker = cx.waker().clone();
        WHEEL.with(|cell| {
            let mut wheel = cell.borrow_mut();
            wheel.insert(self.deadline_us, self.id, waker);
            wheel.reschedule(now_us(), host::arm, host::clear);
        });
        self.registered = true;
        Poll::Pending
    }
}

impl Drop for WheelSleep {
    fn drop(&mut self) {
        if self.registered {
            let now = now_us();
            WHEEL.with(|cell| {
                cell.borrow_mut()
                    .remove(self.deadline_us, self.id, now, host::arm, host::clear)
            });
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub struct JsRuntime;

#[cfg(target_arch = "wasm32")]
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
        Box::pin(WheelSleep::new(duration))
    }

    fn spawn_blocking(&self, f: Box<dyn FnOnce() + 'static>) -> Pin<Box<dyn Future<Output = ()>>> {
        f();
        Box::pin(async {})
    }

    fn yield_now(&self) -> Option<Pin<Box<dyn Future<Output = ()>>>> {
        Some(Box::pin(WheelSleep::new(Duration::ZERO)))
    }

    fn yield_frequency(&self) -> u32 {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::Wake;

    struct CounterWaker(AtomicUsize);
    impl Wake for CounterWaker {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn orders_deadlines_and_clears_when_empty() {
        let mut wheel = TimerWheelCore::new();
        let mut next_tid = 10;
        let mut armed_delays = Vec::new();
        let mut cleared = Vec::new();

        let w1 = Arc::new(CounterWaker(AtomicUsize::new(0)));
        let w2 = Arc::new(CounterWaker(AtomicUsize::new(0)));

        let id1 = wheel.alloc_id();
        wheel.insert(50_000, id1, w1.clone().into());
        wheel.reschedule(
            0,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert_eq!(armed_delays, vec![50]);
        assert!(cleared.is_empty());

        let id2 = wheel.alloc_id();
        wheel.insert(20_000, id2, w2.clone().into());
        wheel.reschedule(
            0,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert_eq!(armed_delays, vec![50, 20]);
        assert_eq!(cleared, vec![11]);

        let ready = wheel.drain_ready(20_000);
        wheel.reschedule(
            20_000,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert_eq!(ready.len(), 1);
        ready[0].wake_by_ref();
        assert_eq!(w2.0.load(Ordering::SeqCst), 1);
        assert_eq!(w1.0.load(Ordering::SeqCst), 0);
        assert_eq!(armed_delays, vec![50, 20, 30]);

        wheel.remove(
            50_000,
            id1,
            25_000,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert!(wheel.armed.is_none());
        assert_eq!(cleared, vec![11, 13]);
    }

    #[test]
    fn cancelling_earliest_rearms_for_next_deadline() {
        let mut wheel = TimerWheelCore::new();
        let mut next_tid = 0;
        let mut armed_delays = Vec::new();
        let mut cleared = Vec::new();

        let w = Arc::new(CounterWaker(AtomicUsize::new(0)));
        let id1 = wheel.alloc_id();
        let id2 = wheel.alloc_id();
        wheel.insert(10_000, id1, w.clone().into());
        wheel.insert(80_000, id2, w.into());
        wheel.reschedule(
            0,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert_eq!(armed_delays, vec![10]);

        wheel.remove(
            10_000,
            id1,
            2_000,
            |d| {
                armed_delays.push(d);
                next_tid += 1;
                next_tid
            },
            |id| cleared.push(id),
        );
        assert_eq!(cleared, vec![1]);
        assert_eq!(armed_delays, vec![10, 78]);
        assert_eq!(wheel.armed, Some((80_000, 2)));
    }

    #[test]
    fn zero_waits_for_a_timer_turn_and_uses_the_latest_waker() {
        let mut sleep = Box::pin(WheelSleep::new(Duration::ZERO));
        let first = Arc::new(CounterWaker(AtomicUsize::new(0)));
        let last = Arc::new(CounterWaker(AtomicUsize::new(0)));
        for counter in [&first, &last] {
            let waker = Waker::from(counter.clone());
            assert!(
                sleep
                    .as_mut()
                    .poll(&mut Context::from_waker(&waker))
                    .is_pending()
            );
        }
        on_timer_fire();
        assert_eq!(first.0.load(Ordering::SeqCst), 0);
        assert_eq!(last.0.load(Ordering::SeqCst), 1);
        assert!(
            sleep
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_ready()
        );
    }

    #[test]
    fn early_and_chunked_timeouts_keep_the_original_deadline() {
        let mut wheel = TimerWheelCore::new();
        let deadline = i32::MAX as u64 * 1000 + 100;
        wheel.insert(deadline, 0, Waker::noop().clone());
        wheel.reschedule(
            0,
            |ms| {
                assert_eq!(ms, i32::MAX);
                1
            },
            |_| unreachable!(),
        );
        let early = deadline - 100;
        assert!(wheel.drain_ready(early).is_empty());
        wheel.reschedule(
            early,
            |ms| {
                assert_eq!(ms, 1);
                2
            },
            |_| unreachable!(),
        );
        assert_eq!(wheel.drain_ready(deadline).len(), 1);
    }

    #[test]
    fn wakes_can_register_and_cancel_sleeps() {
        struct Reentrant;
        impl Wake for Reentrant {
            fn wake(self: Arc<Self>) {
                let mut sleep = Box::pin(WheelSleep::new(Duration::MAX));
                assert!(
                    sleep
                        .as_mut()
                        .poll(&mut Context::from_waker(Waker::noop()))
                        .is_pending()
                );
            }
        }
        let mut sleep = Box::pin(WheelSleep::new(Duration::ZERO));
        let waker = Waker::from(Arc::new(Reentrant));
        assert!(
            sleep
                .as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
        );
        on_timer_fire();
        WHEEL.with(|cell| assert!(cell.borrow().armed.is_none()));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn invalid_clock_readings_do_not_reset_pending_sleeps_to_the_time_origin() {
        assert_eq!(clock_us(f64::NAN), 123_000);
    }
}
