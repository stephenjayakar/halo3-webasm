//! Readers for the project's local JSON exports. Heterogeneous tag payloads
//! are preserved verbatim as Values. Absent numeric fields stay absent.
use crate::math::Vec3;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

pub use crate::collision::{decode_h3c1, load_h3c1};

type Rows<T> = BTreeMap<String, T>;
pub type DamageTable = Rows<Rows<f32>>;

#[derive(Debug, Deserialize)]
pub struct Spawn {
    pub kind: String,
    pub team: i32,
    pub position: Vec3,
    pub yaw: f32,
    #[serde(default)]
    pub engines: u32,
    #[serde(default)]
    pub symmetry: i32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Placement {
    pub id: String,
    pub position: Vec3,
    pub rotation: Vec3,
    pub scale: f32,
    pub respawn: i32,
    pub spawn_flags: u32,
    pub team: i32,
    #[serde(default)]
    pub fields: Vec<Field>,
    #[serde(flatten)]
    pub extra: Rows<Value>,
}

impl Placement {
    pub fn included(&self, variant: Option<&crate::swat::SwatVariant>) -> bool {
        let engines = self.extra.get("engines").and_then(Value::as_u64).unwrap_or(0);
        let symmetry = self.extra.get("symmetry").and_then(Value::as_i64).unwrap_or(0);
        crate::objectives::included(engines as u32, symmetry as i32, variant)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Field {
    #[serde(default)]
    pub vehicles: bool,
    pub kind: String,
    pub shape: Value,
    pub phantom: Value,
    pub derived_world: WorldField,
    pub geometry: crate::map_phantom::Geometry,
    #[serde(default)]
    pub planes: Vec<Plane>,
    #[serde(default)]
    pub vectors: Vec<Value>,
    #[serde(default)]
    pub markers: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Plane {
    #[serde(rename = "plane equations")]
    pub normal: Vec3,
    #[serde(rename = "havok w plane equations")]
    pub w: f32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WorldField {
    pub marker: Vec3,
    pub direction: Vec3,
    pub direction_cap_vector: Vec3,
    pub center: Vec3,
    pub axes: [Vec3; 3],
    pub half_extents: Vec3,
}

#[derive(Debug, Deserialize)]
pub struct ObjectCollider {
    pub instance: u32,
    pub shield: bool,
}

#[derive(Debug, Deserialize)]
pub struct GuardianMeta {
    #[serde(default)]
    pub object_colliders: Vec<ObjectCollider>,
    #[serde(default)]
    pub object_models: Vec<String>,
    #[serde(default)]
    pub map: String,
    #[serde(default)]
    pub scenario: String,
    #[serde(default)]
    pub contact_table: Option<ContactTable>,
    #[serde(default)]
    pub map_materials: Option<crate::impact_materials::MapMaterialRow>,
    pub bounds: [Vec3; 2],
    pub kill_drop: Value,
    pub kill_drop_top_z: f32,
    pub spawns: Vec<Spawn>,
    #[serde(default)]
    pub multiplayer_objects: Vec<crate::objectives::Placement>,
    #[serde(default)]
    pub safe_zones: Vec<crate::objectives::Trigger>,
    #[serde(default)]
    pub kill_zones: Vec<crate::objectives::Trigger>,
    #[serde(default)]
    pub starting_weapons: [Option<String>; 2],
    pub lifts: Vec<Placement>,
    pub weapons: Vec<Placement>,
    pub equipment: Vec<Placement>,
    #[serde(default)]
    pub(crate) swat_map: Option<crate::playlist_map::Playlist>,
    pub crates: Vec<Placement>,
    #[serde(default)]
    pub vehicles: Vec<Placement>,
    #[serde(default)]
    pub budget: f32,
    pub collision_materials: Vec<String>,
}

impl GuardianMeta {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let mut m: Self = serde_json::from_slice(bytes).map_err(|e| format!("map metadata: {e}"))?;
        if m.spawns.is_empty() {
            return Err("no spawns in map metadata".into());
        }
        let [lo, hi] = m.bounds;
        if !(lo.x < hi.x && lo.y < hi.y && lo.z < hi.z && m.kill_drop_top_z.is_finite()) {
            return Err("invalid map bounds or kill plane".into());
        }
        for p in &m.lifts {
            for f in &p.fields {
                if !f.geometry.valid() || !matches!(f.kind.as_str(),"polyhedra"|"boxes") {
                    return Err(format!("{}: invalid phantom hull", p.id));
                }
                if f.kind == "polyhedra" && (f.planes.is_empty() || f.geometry.triangles.is_empty()) {
                    return Err(format!("{}: missing polyhedron planes", p.id));
                }
            }
        }
        for p in m.weapons.iter_mut().chain(&mut m.equipment).chain(&mut m.vehicles) {
            // Browser JSON.stringify canonicalizes negative zero. Do so at the
            // scenario boundary to keep saved variants bit-stable through edit/undo.
            p.rotation = crate::source::placement_rotation(p.rotation) + Vec3::ZERO;
        }
        if let Some(mut playlist) = m.swat_map.take() {
            if playlist.resolve(&m)? {
                m.swat_map = Some(playlist);
            }
        }
        Ok(m)
    }

    pub fn placements(&self) -> impl Iterator<Item = &Placement> {
        self.weapons
            .iter()
            .chain(&self.equipment)
            .chain(&self.lifts)
            .chain(&self.crates)
    }
}

#[derive(Debug, Deserialize)]
pub struct Model {
    pub mesh: u16,
    pub source: String,
    pub triangles: u32,
    pub sections: Vec<u16>,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    models: Rows<Model>,
}

#[derive(Debug, Deserialize)]
pub struct Armor {
    #[serde(rename = "parent name")]
    pub parent: Option<String>,
    #[serde(rename = "general armor")]
    pub general: Option<String>,
    #[serde(rename = "specific armor")]
    pub specific: Option<String>,
}

// havok_shapes.cpp::c_collision_surface_shape::get_global_material_type.
// Binding the H3C1 material at the leaf lets Havok use the original pair
// combine rule for both linear friction and restitution.
#[derive(Debug,Deserialize)]
pub struct ContactTable {
    pub pairs:Vec<[f32;2]>,
    default_pair:usize,
    slots:Vec<Option<usize>>,
    slip_pairs:Vec<Option<usize>>,
    instance_overrides:BTreeMap<u32,BTreeMap<u16,usize>>,
}

impl ContactTable {
    pub fn index(&self,tri:&crate::bvh::CollisionTri)->usize {
        let slot=tri.material_id;
        let base=if slot==255 { self.default_pair } else {
            self.instance_overrides.get(&tri.instance).and_then(|r|r.get(&slot)).copied()
              .or_else(|| self.slots.get(slot as usize).copied().flatten())
              .unwrap_or(self.default_pair)
        };
        // havok_component.cpp::update_contact_point_properties, slip bit.
        if tri.flags&0x4000!=0 {
            self.slip_pairs.get(base).copied().flatten().unwrap_or(base)
        }else{base}
    }
}

#[derive(Debug, Deserialize)]
pub struct SandboxData {
    pub swat: crate::swat::SwatPack,
    #[serde(default)]
    pub match_events: crate::match_events::Pack,
    pub impact_materials: crate::impact_materials::ImpactMaterialsData,
    pub projectile_effects: crate::projectile_effects::Pack,
    pub burst_effects: std::collections::BTreeMap<String, Vec<String>>,
    pub assault_bomb_damage: String,
    #[serde(default)]
    pub contacts:Rows<ContactTable>,
    pub motion_sensor:crate::jammer::MotionSensorChudConfig,
    pub biped_camera: crate::seat_camera::Track,
    pub player_look: crate::player_controls::Profile,
    pub seat_clips: crate::boarding::ClipLibrary,
    #[serde(default)]
    pub weapon_selections: Vec<(String, f32)>,
    #[serde(default)]
    pub mounts: Rows<Value>,
    #[serde(default)]
    pub vehicle_defs: Vec<crate::vehicles::Definition>,
    pub weapons: Rows<Value>,
    #[serde(default)]
    pub objective_weapons: Rows<Value>,
    pub grenades: Rows<Value>,
    pub equipment: Rows<Value>,
    pub biped: Value,
    pub globals: Value,
    pub damage_table: Vec<DamageTable>,
    pub armor: Rows<Armor>,
    pub traits: Rows<Value>,
    pub slayer: Value,
    pub tags: Rows<Value>,
    pub enums: Value,
    pub material_response_columns: Vec<String>,
    #[serde(default)]
    pub unresolved: Vec<String>,
    #[serde(skip)]
    pub models: Rows<Model>,
}

impl SandboxData {
    pub fn parse(bytes: &[u8], models: &[u8]) -> Result<Self, String> {
        let Manifest { models } =
            serde_json::from_slice(models).map_err(|e| format!("model manifest: {e}"))?;
        let mut used = vec![false; models.len()];
        for (name, m) in &models {
            let slot = used
                .get_mut(usize::from(m.mesh))
                .ok_or_else(|| format!("mesh out of range for {name}"))?;
            if *slot || m.triangles == 0 {
                return Err(format!("duplicate or empty mesh for {name}"));
            }
            *slot = true;
        }
        let mut s: Self = serde_json::from_slice(bytes).map_err(|e| format!("sandbox: {e}"))?;
        if s.weapons.is_empty() {
            return Err("no weapons in sandbox".into());
        }
        for req in ["assault_rifle", "battle_rifle", "magnum"] {
            if !s.weapons.contains_key(req) {
                return Err(format!("missing required base weapon: {req}"));
            }
        }
        s.models = models;
        for (name, row) in s.weapons.iter().chain(&s.grenades).chain(&s.equipment) {
            if s.row_mesh(row).is_none() {
                return Err(format!("unresolved model for {name}"));
            }
        }
        if s.row_mesh(&s.biped).is_none() {
            return Err("unresolved biped model".into());
        }
        for name in s.armor.keys() {
            if s.armor_selectors(name).is_none() {
                return Err(format!("broken armor hierarchy at {name}"));
            }
        }
        Ok(s)
    }

    pub fn mesh(&self, model_id: &str) -> Option<u16> {
        Some(self.models.get(model_id)?.mesh)
    }

    pub fn row_mesh(&self, row: &Value) -> Option<u16> {
        self.mesh(row.get("model")?.as_str()?)
    }

    pub fn player_information(&self) -> Option<&Value> {
        self.globals.get("@player information")?.as_array()?.first()
    }

    /// Return the nearest specific and general selectors separately. The
    /// file does not prescribe a default multiplier for missing table rows.
    pub fn armor_selectors(&self, name: &str) -> Option<(Option<&str>, Option<&str>)> {
        let mut current = self.armor.get(name)?;
        let (mut specific, mut general) = (None, None);
        // Bound traversal even for malformed cyclic input.
        for _ in 0..self.armor.len() {
            specific = specific.or(current.specific.as_deref());
            general = general.or(current.general.as_deref());
            match current.parent.as_ref() {
                Some(parent) => current = self.armor.get(parent)?,
                None => return Some((specific, general)),
            }
        }
        None
    }

    pub fn multiplier(&self, table: usize, category: &str, selector: &str) -> Option<f32> {
        self.damage_table
            .get(table)?
            .get(category)?
            .get(selector)
            .copied()
    }
}
