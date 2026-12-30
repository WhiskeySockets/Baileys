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

use futures::future::{AbortHandle as FutAbort, Abortable};
use wacore::runtime::{AbortHandle, Runtime};
use wasm_bindgen::JsCast;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = setTimeout)]
    fn js_set_timeout(handler: &js_sys::Function, timeout: i32) -> i32;

    #[wasm_bindgen(js_name = clearTimeout)]
    fn js_clear_timeout(id: i32);

    #[wasm_bindgen(js_namespace = performance, js_name = now)]
    fn performance_now() -> f64;
}

fn now_us() -> u64 {
    (performance_now().max(0.0) * 1_000.0) as u64
}

struct TimerEntry {
    deadline_us: u64,
    id: u64,
    waker: Waker,
}

/// Pure deadline queue shared across all `sleep()` futures in one WASM instance.
/// Keeps entries sorted descending by `(deadline_us, id)` so the earliest deadline is at the back
/// (O(1) peek/pop) with zero `BTreeMap` code-size overhead.
struct TimerWheelCore {
    next_id: u64,
    /// Pending sleeps sorted descending by `(deadline_us, id)` (earliest at `last()`).
    entries: Vec<TimerEntry>,
    /// Currently armed timer as `(deadline_us, timer_id)`.
    armed: Option<(u64, i32)>,
}

impl TimerWheelCore {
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
        if let Some(entry) = self
            .entries
            .iter_mut()
            .find(|e| e.id == id && e.deadline_us == deadline_us)
        {
            entry.waker = waker;
            return;
        }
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
        Arm: FnOnce(i32) -> i32,
        Clear: FnOnce(i32),
    {
        let Some(earliest) = self.earliest_deadline() else {
            if let Some((_, tid)) = self.armed.take() {
                clear(tid);
            }
            return;
        };

        if let Some((armed_deadline, tid)) = self.armed {
            // Existing timer already fires at or before the earliest deadline.
            if armed_deadline <= earliest {
                return;
            }
            clear(tid);
            self.armed = None;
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

    fn remove<Arm, Clear>(&mut self, deadline_us: u64, id: u64, now: u64, arm: Arm, clear: Clear)
    where
        Arm: FnOnce(i32) -> i32,
        Clear: FnMut(i32),
    {
        let mut clear = clear;
        if let Some(pos) = self
            .entries
            .iter()
            .position(|e| e.id == id && e.deadline_us == deadline_us)
        {
            self.entries.remove(pos);
        }
        if self.entries.is_empty() {
            if let Some((_, tid)) = self.armed.take() {
                clear(tid);
            }
            return;
        }
        if let Some((armed_deadline, tid)) = self.armed
            && armed_deadline == deadline_us
            && self
                .earliest_deadline()
                .is_some_and(|earliest| earliest > armed_deadline)
        {
            clear(tid);
            self.armed = None;
            self.reschedule(now, arm, clear);
        }
    }
}

struct JsTimerWheel {
    core: TimerWheelCore,
    /// Single reusable callback invoked by `setTimeout`.
    callback: Option<Closure<dyn FnMut()>>,
}

impl JsTimerWheel {
    const fn new() -> Self {
        Self {
            core: TimerWheelCore::new(),
            callback: None,
        }
    }

    fn reschedule(&mut self, now: u64) {
        let cb = self
            .callback
            .get_or_insert_with(|| Closure::new(on_timer_fire));
        let func: &js_sys::Function = cb.as_ref().unchecked_ref();
        self.core
            .reschedule(now, |delay_ms| js_set_timeout(func, delay_ms), js_clear_timeout);
    }

    fn remove(&mut self, deadline_us: u64, id: u64, now: u64) {
        let cb = self
            .callback
            .get_or_insert_with(|| Closure::new(on_timer_fire));
        let func: &js_sys::Function = cb.as_ref().unchecked_ref();
        self.core.remove(
            deadline_us,
            id,
            now,
            |delay_ms| js_set_timeout(func, delay_ms),
            js_clear_timeout,
        );
    }
}

thread_local! {
    static WHEEL: RefCell<JsTimerWheel> = const { RefCell::new(JsTimerWheel::new()) };
}

fn on_timer_fire() {
    let ready = WHEEL.with(|cell| {
        let mut wheel = cell.borrow_mut();
        let now = now_us();
        let ready = wheel.core.drain_ready(now);
        wheel.reschedule(now);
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
        let id = WHEEL.with(|cell| cell.borrow_mut().core.alloc_id());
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
        let now = now_us();
        if now >= self.deadline_us {
            if self.registered {
                self.registered = false;
                WHEEL.with(|cell| cell.borrow_mut().remove(self.deadline_us, self.id, now));
            }
            return Poll::Ready(());
        }

        WHEEL.with(|cell| {
            let mut wheel = cell.borrow_mut();
            wheel.core.insert(self.deadline_us, self.id, cx.waker().clone());
            wheel.reschedule(now);
        });
        self.registered = true;
        Poll::Pending
    }
}

impl Drop for WheelSleep {
    fn drop(&mut self) {
        if self.registered {
            let now = now_us();
            WHEEL.with(|cell| cell.borrow_mut().remove(self.deadline_us, self.id, now));
        }
    }
}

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
}
