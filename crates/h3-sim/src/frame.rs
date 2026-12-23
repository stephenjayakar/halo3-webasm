//! H3RF v8 wire format. Sections contain no padding, and every offset is
//! measured in four-byte words from the beginning of the frame.
pub const HEADER: usize = 24;
pub const MAGIC: u32 = u32::from_le_bytes(*b"H3RF");
pub const UNIT_STRIDE: usize = 30;
pub const PROJECTILE_STRIDE: usize = 17;
pub const VERSION: u32 = 8;
// 20 observer/weapon values plus 10 animation channels. Fields 30..34 are
// world vertical FOV, first-person vertical FOV, camera pitch offset and direction error.
pub const CAMERA_STRIDE: usize = 34;
pub const PICKUP_STRIDE: usize = 15;

pub struct RenderFrame<'a> {
    pub tick: u32,
    pub match_over: bool,
    pub camera: &'a [f32; CAMERA_STRIDE],
    pub units: &'a [[f32; UNIT_STRIDE]],
    pub pickups: &'a [[f32; PICKUP_STRIDE]],
    pub projectiles: &'a [[f32; PROJECTILE_STRIDE]],
    pub equipment: &'a [[f32; 10]],
    pub vfx: &'a [[f32; 13]],
    pub scenery: &'a [[f32; 2]],
    pub vehicles: &'a [[f32; crate::vehicles::STRIDE]],
    // [20,21] nine drive/acceleration channels per visible chassis, same order.
    pub channels: &'a [[f32; 9]],
    // [22,23] sparse motor tasks. Unit, link, state, elapsed frames, source
    // position/yaw, transition flag and action start tick.
    pub transits: &'a [[f32; 10]],
}

impl RenderFrame<'_> {
    pub fn pack(&self, buffer: &mut Vec<f32>) -> Result<(), &'static str> {
        let sections = [
            (self.units.len(), self.units.as_flattened()),
            (self.pickups.len(), self.pickups.as_flattened()),
            (self.projectiles.len(), self.projectiles.as_flattened()),
            (self.equipment.len(), self.equipment.as_flattened()),
            (self.vfx.len(), self.vfx.as_flattened()),
            (self.scenery.len(), self.scenery.as_flattened()),
            (self.vehicles.len(), self.vehicles.as_flattened()),
            (self.channels.len(), self.channels.as_flattened()),
            (self.transits.len(), self.transits.as_flattened()),
        ];
        let mut header = [0u32; HEADER];
        header[..3].copy_from_slice(&[MAGIC, VERSION, HEADER as u32]);
        let mut len = HEADER + self.camera.len();
        for (index, (count, rows)) in sections.iter().enumerate() {
            let h = if index < 5 {3 + index * 2} else {16 + (index - 5) * 2};
            header[h] = *count as u32;
            header[h+1] = len as u32;
            len = len
                .checked_add(rows.len())
                .filter(|&n| n <= u32::MAX as usize)
                .ok_or("H3RF frame too large")?;
        }
        header[13..16].copy_from_slice(&[len as u32, self.tick, u32::from(self.match_over)]);
        buffer
            .try_reserve(len.saturating_sub(buffer.len()))
            .map_err(|_| "H3RF allocation failed")?;
        buffer.clear();
        buffer.extend(header.map(f32::from_bits));
        buffer.extend_from_slice(self.camera);
        for (_, rows) in sections {
            buffer.extend_from_slice(rows);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_bits_offsets_and_reuse() {
        let mut buf = Vec::new();
        let mut frame = RenderFrame {
            tick: 0x7fc00001,
            match_over: true,
            camera: &[1.0; CAMERA_STRIDE],
            units: &[[2.0; UNIT_STRIDE]; 2],
            pickups: &[[3.0; PICKUP_STRIDE]],
            projectiles: &[[4.0; PROJECTILE_STRIDE]],
            equipment: &[[5.0; 10]],
            vfx: &[[6.0; 13]; 3],
            scenery: &[[7.0; 2]; 1],
            vehicles: &[[8.0; crate::vehicles::STRIDE]; 2],
            channels: &[[9.; 9]; 2],
            transits: &[[10.; 10]],
        };
        frame.pack(&mut buf).unwrap();
        let header: [u32; HEADER] = std::array::from_fn(|i| buf[i].to_bits());
        assert_eq!(
            header,
            [0x46523348, VERSION, 24, 2, 58, 1, 118, 1, 133, 1, 150, 3, 160, 325, 0x7fc00001, 1, 1, 199, 2, 201, 2, 297, 1, 315]
        );
        assert_eq!(buf.len(), 325);
        assert_eq!(
            [24, 58, 118, 133, 150, 160, 199, 201, 297, 315].map(|i| buf[i]),
            [1., 2., 3., 4., 5., 6., 7., 8., 9., 10.]
        );
        frame.vfx = &[];
        frame.pack(&mut buf).unwrap();
        assert_eq!(buf.len(), 286);
        assert_eq!(buf[11].to_bits(), 0);
        assert_eq!(buf[13].to_bits(), 286);
    }
}
