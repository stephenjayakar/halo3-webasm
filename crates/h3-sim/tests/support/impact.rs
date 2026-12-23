//! Read the same impulse IDs and embedded snd! parts the browser receives.
use h3_sim::{sandbox::CompiledSandbox, surface_hits::SurfaceHit};
use std::sync::OnceLock;

pub fn cues(sandbox: &CompiledSandbox, hits: &[SurfaceHit]) -> Vec<&'static str> {
    static PACK: OnceLock<serde_json::Value> = OnceLock::new();
    let pack = PACK.get_or_init(|| {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let path = root.join("../../web/assets/impact_audio/runtime.json");
        serde_json::from_slice(&std::fs::read(path).expect("run tools/impact_audio.py")).unwrap()
    });
    let mut keys = Vec::new();
    for hit in hits {
        if hit.flags & 1 != 0 { continue; }
        for &id in &hit.impulses {
            if id == 0 { break; }
            keys.push(pack["impulses"][id as usize].as_str().expect("missing impact sound index"));
        }
        if hit.effect == u32::MAX { continue; }
        let path = sandbox.impact_materials.effect_path(hit.effect as u16).unwrap();
        if let Some(events) = pack["effects"][path]["events"].as_array() {
            for event in events {
                for key in event["sounds"].as_array().unwrap() {
                    keys.push(key.as_str().expect("missing embedded sound"));
                }
            }
        }
    }
    keys
}
