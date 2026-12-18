//! Notices when the host resumes from a pause or sleep. Every socket opened
//! before a resume is dead: the peer dropped it while the host was frozen,
//! and a heartbeat would only find out many seconds later.

use std::time::{Duration, Instant, SystemTime};

use tokio::sync::watch;

const CHECK_INTERVAL: Duration = Duration::from_secs(1);
/// Clock drift between two checks beyond which the host counts as resumed.
/// NTP slews far slower; a pause or sleep moves the clocks apart by its whole
/// length.
const RESUME_GAP: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct ClockSample {
    monotonic: Instant,
    wall: SystemTime,
}

impl ClockSample {
    fn now() -> Self {
        Self {
            monotonic: Instant::now(),
            wall: SystemTime::now(),
        }
    }
}

/// Whether the host was paused or asleep between two checks taken
/// `interval` apart. A restored VM snapshot or a woken laptop resumes the
/// monotonic clock where it stopped, and the wall clock jumps when it is
/// resynced; where the monotonic clock counts the suspension instead, the
/// check itself comes late.
fn resumed_between(previous: ClockSample, current: ClockSample, interval: Duration) -> bool {
    let monotonic = current
        .monotonic
        .saturating_duration_since(previous.monotonic);
    let wall = current
        .wall
        .duration_since(previous.wall)
        .unwrap_or(Duration::ZERO);
    wall.saturating_sub(monotonic) > RESUME_GAP || monotonic.saturating_sub(interval) > RESUME_GAP
}

/// Aborts its task when dropped.
pub struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Counts resumes of the host until the returned guard is dropped.
pub fn watch_resumes() -> (watch::Receiver<u64>, AbortOnDrop) {
    let (resumed, receiver) = watch::channel(0u64);
    let task = tokio::spawn(async move {
        let mut ticks = tokio::time::interval(CHECK_INTERVAL);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticks.tick().await;
        let mut previous = ClockSample::now();
        loop {
            ticks.tick().await;
            let current = ClockSample::now();
            if resumed_between(previous, current, CHECK_INTERVAL) {
                resumed.send_modify(|count| *count += 1);
            }
            previous = current;
            if resumed.is_closed() {
                return;
            }
        }
    });
    (receiver, AbortOnDrop(task))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_a_resume_from_the_clocks() {
        let start = ClockSample::now();
        let after = |monotonic: u64, wall: u64| ClockSample {
            monotonic: start.monotonic + Duration::from_millis(monotonic),
            wall: start.wall + Duration::from_millis(wall),
        };
        let interval = Duration::from_secs(1);
        assert!(!resumed_between(start, after(1_000, 1_000), interval));
        assert!(!resumed_between(start, after(1_000, 5_900), interval));
        // A restored snapshot: the monotonic clock stood still, then the
        // wall clock was stepped forward by the pause.
        assert!(resumed_between(start, after(1_000, 120_000), interval));
        // A monotonic clock that counts the suspension: the check is late.
        assert!(resumed_between(start, after(90_000, 90_000), interval));
        assert!(!resumed_between(start, after(5_900, 5_900), interval));
        // Stepping the wall clock back is no resume.
        assert!(!resumed_between(
            after(0, 60_000),
            after(1_000, 1_000),
            interval
        ));
    }
}
