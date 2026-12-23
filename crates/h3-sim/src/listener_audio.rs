//! Per-listener sound state. The game advances CHUD latches and zoom changes
//! at 30 Hz. The mixer consumes impulses once and reconciles live loop handles.
use crate::game::{AudioEvent, Simulation};

extern "C" {
    fn h3_listener_zoom(previous: i32, desired: i32, levels: i32, scale: *mut f32) -> i32;
    fn h3_listener_shields(
        previous: f32,
        current: f32,
        active: i32,
        enabled: i32,
        damage_flags: i32,
        handles: *mut i32,
        latched: *mut u16,
    ) -> i32;
}

#[derive(Debug, Clone)]
pub struct Listener {
    handles: [i32; 4],
    latched: u16,
    pub loops: i32,
}

impl Default for Listener {
    fn default() -> Self {
        Self {
            handles: [-1; 4],
            latched: 0,
            loops: 0,
        }
    }
}

impl Listener {
    fn shield(&mut self, last: f32, now: f32, alive: bool, enabled: bool, flags: i32) -> bool {
        let sounds = unsafe {
            h3_listener_shields(
                last,
                now,
                alive.into(),
                enabled.into(),
                flags,
                self.handles.as_mut_ptr(),
                &mut self.latched,
            )
        };
        self.loops = sounds & !2;
        sounds & 2 != 0
    }
}

impl Simulation {
    pub(crate) fn update_listener(&mut self, before: (i8, usize), shield: f32, was_alive: bool) {
        let unit = &self.units[self.local];
        let alive = unit.alive && !self.match_over;
        let mut emit = |key: String| {
            self.audio_events.push(AudioEvent {
                source_id: None,
                key,
                pos: None,
                gain: 1.0,
            })
        };
        if self.listener.shield(
            if was_alive { shield } else { -1.0 },
            unit.vit.shield,
            alive,
            unit.vit.has_shields(),
            unit.vit.shield_damage_flags as i32,
        ) {
            emit("shield_hit".into());
        }
        if alive && was_alive && self.guest_view().is_none() {
            self.listener_zoom(before, (unit.zoom.level, unit.primary.weapon_idx));
        }
    }

    pub(crate) fn listener_zoom(&mut self, before: (i8, usize), current: (i8, usize)) {
        if let Some(key) = self.zoom_cue(before, current) {
            self.audio_events.push(AudioEvent {
                source_id: None,
                key,
                pos: None,
                gain: 1.,
            });
        }
    }

    fn zoom_cue(&self, before: (i8, usize), current: (i8, usize)) -> Option<String> {
        let zoom = current.0;
        let index = if zoom < 0 { before.1 } else { current.1 };
        let weapon = &self.sandbox.weapons[index];
        // All shipped zoom sounds have zero gain/pitch modifiers. The
        // calculated scale is a tag input (not a linear volume multiplier).
        let mut scale = 0.0;
        let cue = unsafe {
            h3_listener_zoom(
                before.0.into(),
                zoom.into(),
                weapon.zoom_levels.into(),
                &mut scale,
            )
        };
        match cue {
            1 => Some(format!("zoom/{}/in", weapon.id)),
            2 => Some(format!("zoom/{}/out", weapon.id)),
            3 => Some("binocs_in_click".into()),
            4 => Some("binocs_out_click".into()),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chud_latches_hits_and_owns_exactly_the_active_shield_loops() {
        let mut s = Listener::default();
        for &(last, now, alive, enabled, flags, hit, loops) in &[
            (-1.0, 0.0, true, true, 0, false, 0),
            (1.0, 0.25, true, true, 0, true, 0),
            (0.25, 0.24, true, true, 0, false, 4),
            (0.24, 0.24, true, true, 0, false, 4),
            (0.24, 0.0, true, true, 0, true, 8),
            (0.0, 0.0, true, true, 0, false, 8),
            (0.0, 0.08, true, true, 0x400, false, 5),
            (0.08, 0.5, true, true, 0x400, false, 1),
            (0.5, 1.0, true, true, 0, false, 0),
            (1.0, 0.0, false, true, 0, false, 0),
            (1.0, 0.0, true, false, 0, false, 0),
        ] {
            assert_eq!(s.shield(last, now, alive, enabled, flags), hit);
            assert_eq!(s.loops, loops);
        }
    }

    #[test]
    fn zoom_in_click_on_each_magnification() {
        let mut scale = -1.;
        for &(from, to, levels, id, expected) in &[
            (-1, 0, 2, 1, 0.),
            (0, 1, 2, 1, 1.),
            (1, 1, 2, 0, 0.),
            (1, -1, 2, 2, 1.),
            (-1, 0, 1, 1, 1.),
            (-1, 0, 0, 3, 1.),
            (0, -1, 0, 4, 1.),
        ] {
            assert_eq!(
                unsafe { h3_listener_zoom(from, to, levels, &mut scale) },
                id
            );
            assert_eq!(scale, expected);
        }
    }
}

extern "C" {
    fn h3_weapon_audio_scale(
        which: i32,
        since_shot: i32,
        heat: f32,
        overheated: i32,
        recovery: f32,
        charge: i32,
        duration: i32,
        seconds: f32,
        tick_length: f32,
    ) -> f32;
}

/// Serialize attachment states, not a fresh start event for each projectile.
/// A client may present the same tick repeatedly or present several ticks at once.
#[derive(serde::Serialize)]
pub(crate) struct Playing {
    key: &'static str,
    id: u32,
    pos: Option<[f32; 3]>,
    scale: f32,
}

impl Simulation {
    pub(crate) fn weapon_sounds(&self) -> Vec<Playing> {
        use crate::clock::{DT, TICK_HZ};
        let mut sounds = Vec::new();
        for u in self.units.iter().filter(|u| u.alive) {
            let (u, tick) = if u.id == self.local {
                self.guest_view().map_or((u, self.sim_tick), |p| {
                    (p.unit.as_ref().unwrap(), p.through_tick)
                })
            } else {
                (u, self.sim_tick)
            };
            for (hand, w) in std::iter::once(&u.primary).chain(u.dual.iter()).enumerate() {
                let def = &self.sandbox.weapons[w.weapon_idx];
                let p = u.body.pos;
                let pos = (u.id != self.local).then_some([
                    p.x,
                    p.y,
                    p.z + u.body.eye_height(&self.sandbox.biped),
                ]);
                let voice_id = (u.id * 2 + hand) as u32;
                let age = w
                    .audio_shot_tick
                    .map_or(i32::MAX, |t| tick.saturating_sub(t) as i32);

                match &*def.id {
                    "energy_blade" if u.ride.is_none() && w.has_ammo(def) => {
                        sounds.push(Playing { key: "energy_blade_loop", id: voice_id, pos, scale: 1.0 });
                        continue;
                    }
                    "beam_rifle" if w.overheated => {
                        sounds.push(Playing { key: "beam_rifle_overheat", id: voice_id, pos, scale: 1.0 });
                        continue;
                    }
                    "flamethrower" if u.ride.is_none() => {
                        if age <= 2 {
                            sounds.push(Playing { key: "flamethrower_fire", id: voice_id, pos, scale: 1.0 });
                        }
                        if w.overheated {
                            sounds.push(Playing { key: "flamethrower_overheat", id: voice_id, pos, scale: 1.0 });
                        } else if w.has_ammo(def) {
                            sounds.push(Playing { key: "flamethrower_pilot", id: voice_id, pos, scale: 1.0 });
                        }
                        continue;
                    }
                    "machinegun_turret" if u.ride.is_none() && age <= 3 => {
                        sounds.push(Playing { key: "turret_chain_spin", id: voice_id, pos, scale: 1.0 });
                        sounds.push(Playing { key: "turret_ammo_rattle", id: voice_id, pos, scale: 1.0 });
                        continue;
                    }
                    _ => {}
                }

                let entries: &[(i32, &str)] = match &*def.id {
                    "sentinel_gun" => &[(1, "sentinel_gun_fire"), (2, "sentinel_overheat")],
                    "plasma_pistol" if u.charging_audio[hand].is_some() => {
                        &[(3, "plasma_pistol_charge")]
                    }
                    _ => continue,
                };
                let seconds = def.triggers.first().map_or(0., |t| t.charging_time);
                for &(which, key) in entries {
                    let scale = unsafe {
                        h3_weapon_audio_scale(
                            which,
                            age,
                            w.heat,
                            w.overheated.into(),
                            def.heat_recovery_threshold,
                            w.charge_ticks.into(),
                            (seconds * TICK_HZ).round() as i32,
                            seconds,
                            DT,
                        )
                    };
                    if scale > 0. {
                        sounds.push(Playing {
                            key,
                            id: voice_id,
                            pos,
                            scale,
                        });
                    }
                }
            }
        }
        for e in self
            .equipments
            .iter()
            .filter(|e| e.alive && e.turret_emitting)
        {
            sounds.push(Playing {
                key: "autoturret_fire",
                id: e.id,
                pos: Some([e.pos.x, e.pos.y, e.pos.z]),
                scale: 1.,
            });
        }
        for p in self.projectiles.iter().filter(|p| p.alive) {
            let path = self.sandbox.projectiles[p.def_idx].path.as_str();
            let key = if path.ends_with(r"\plasma_pistol_charged_bolt.projectile") {
                "plasma_charge_projectile"
            } else if path.ends_with(r"\rocket.projectile") {
                "rocket_proj"
            } else if path.ends_with(r"\missile_pod_missile.projectile") {
                "missile_proj"
            } else if path.ends_with(r"\plasma_grenade.projectile") {
                "plas_proj"
            } else if path.ends_with(r"\firebomb_grenade.projectile") {
                "firebomb_loop"
            } else if path.ends_with(r"\flak_bolt.projectile") {
                "flak_proj"
            } else if path.ends_with(r"\brute_shot\projectiles\grenade\grenade.projectile") {
                "brute_shot_proj"
            } else {
                continue;
            };
            sounds.push(Playing {
                key,
                id: p.id,
                pos: Some([p.pos.x, p.pos.y, p.pos.z]),
                scale: 1.,
            });
        }
        sounds
    }
}
