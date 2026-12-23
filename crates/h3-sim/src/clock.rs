//! Fractional input seconds are accumulated in tick space. Converting the
//! f32 input to f64 before multiplying avoids rounding on every addition.
pub const TICK_HZ: f32 = 30.0;
pub const DT: f32 = 1.0 / TICK_HZ;

#[derive(Default, Clone, Debug)]
pub struct Clock {
    tick: u64,
    remainder: f64,
}

impl Clock {
    pub fn tick(&self) -> u64 {
        self.tick
    }

    #[inline]
    pub fn remainder(&self) -> f64 {
        self.remainder
    }

    pub(crate) fn commit_network_frame(&mut self, ticks: u32, leftover: f32) {
        self.tick += u64::from(ticks);
        self.remainder = f64::from(leftover);
    }

    pub fn reset(&mut self) {
        self.tick = 0;
        self.remainder = 0.0;
    }

    /// Return whole steps due. Reject invalid deltas without losing time
    /// already accumulated or wrapping the return value.
    pub fn advance(&mut self, seconds: f32) -> u32 {
        if !seconds.is_finite() || seconds <= 0.0 {
            return 0;
        }
        let total = self.remainder + f64::from(seconds) * f64::from(TICK_HZ);
        if total >= f64::from(u32::MAX) + 1.0 {
            return 0;
        }
        let due = total as u32;
        self.remainder = total - f64::from(due);
        self.tick += u64::from(due);
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thirty_sixty_and_144_hz() {
        for hz in [30, 60, 144] {
            let mut clock = Clock::default();
            let mut steps = 0;
            for second in 1..=720 {
                for _ in 0..hz {
                    steps += clock.advance(1.0 / hz as f32);
                }
                assert_eq!(steps, second * 30);
                assert_eq!(clock.tick(), u64::from(steps));
            }
        }
    }

    #[test]
    fn no_steps_lost_on_invalid_input() {
        let mut clock = Clock::default();
        assert_eq!(clock.advance(DT * 0.5), 0);
        for d in [0.0, -DT, f32::INFINITY, f32::NAN, f32::MAX] {
            assert_eq!(clock.advance(d), 0);
        }
        assert_eq!(clock.advance(DT * 2.5), 3);
        assert_eq!(clock.tick(), 3);
    }
}
