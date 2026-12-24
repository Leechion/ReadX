//! Esc pressed twice within a second stops the agent.

use std::time::{Duration, Instant};

pub const WINDOW: Duration = Duration::from_millis(1000);

#[derive(Debug, Default)]
pub struct EscEsc {
    last: Option<Instant>,
}

impl EscEsc {
    pub fn new() -> Self {
        Self::default()
    }

    /// Forgets an unpaired press, so each task starts fresh.
    pub fn reset(&mut self) {
        self.last = None;
    }

    /// Records a press. True when it completes a pair; the pair is then spent.
    pub fn press(&mut self, now: Instant) -> bool {
        let fired = self.last.is_some_and(|last| now.duration_since(last) <= WINDOW);
        self.last = if fired { None } else { Some(now) };
        fired
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }

    #[test]
    fn a_single_press_does_nothing() {
        assert!(!EscEsc::new().press(Instant::now()));
    }

    #[test]
    fn a_second_press_within_the_window_fires() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        assert!(esc.press(at(t0, 400)));
    }

    #[test]
    fn a_second_press_exactly_at_the_window_fires() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        assert!(esc.press(at(t0, 1000)));
    }

    #[test]
    fn a_second_press_after_the_window_does_not_fire() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        assert!(!esc.press(at(t0, 1001)));
    }

    #[test]
    fn a_late_press_starts_a_new_pair() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        esc.press(at(t0, 1500));
        assert!(esc.press(at(t0, 1900)));
    }

    #[test]
    fn a_press_before_a_reset_does_not_count() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        esc.reset();
        assert!(!esc.press(at(t0, 300)));
    }

    #[test]
    fn a_third_press_does_not_fire_again() {
        let (mut esc, t0) = (EscEsc::new(), Instant::now());
        esc.press(t0);
        esc.press(at(t0, 200));
        assert!(!esc.press(at(t0, 400)));
    }
}
