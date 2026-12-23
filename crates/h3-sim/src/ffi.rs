//! Allocation, local pack validation, and v4 WASM ABI for a WebAssembly host.
use crate::data::{load_h3c1, GuardianMeta, SandboxData};
use crate::game::{Simulation, BTN_PICKUP};
use crate::physics::{
    BTN_CROUCH, BTN_DUAL_WIELD, BTN_EQUIP, BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_JUMP,
    BTN_MELEE, BTN_RELOAD, BTN_RELOAD_LEFT, BTN_SWITCH_WEAPON, BTN_ZOOM,
};
use std::cell::RefCell;
use std::ptr;

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
    static SIM: RefCell<Option<Simulation>> = const { RefCell::new(None) };
    static GROUPS:RefCell<Vec<[f32;4]>>=const {RefCell::new(Vec::new())};
    static SURFACE: RefCell<Vec<crate::math::Vec3>> = const { RefCell::new(Vec::new()) };
    static SIGHT_RANGE: std::cell::Cell<f32> = const { std::cell::Cell::new(-1.) };
    static SIGHT_POINTS: RefCell<Vec<crate::math::Vec3>> = const { RefCell::new(Vec::new()) };
    static PHANTOM_SHAPE: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static PHANTOM: RefCell<crate::map_phantom::Query> = RefCell::new(Default::default());
}

/// Publish each level phantom once for Havok's shape proximity queries.
/// Points are in world axes relative to the origin, with a separate skin
/// radius. The scratch slice remains valid until the next shape request.
#[no_mangle]
pub extern "C" fn sim_phantom_shape(index: u32) -> *const f32 {
    SIM.with_borrow(|slot| {
        let Some(field) = slot.as_ref().and_then(|sim| {
            sim.lifts.iter().flat_map(|lift| &lift.fields).nth(index as usize)
        }) else { return ptr::null() };
        PHANTOM_SHAPE.with_borrow_mut(|out| {
            let origin = if field.is_polyhedron {field.lift_pos} else {field.center};
            out.clear();
            out.extend([field.geometry.vertices.len() as f32, field.geometry.radius,
                        origin.x, origin.y, origin.z]);
            let [x, y, z] = field.axes;
            for v in &field.geometry.vertices {
                let p = x * v.x + y * v.y + z * v.z;
                out.extend([p.x, p.y, p.z]);
            }
            out.as_ptr()
        })
    })
}

/// Active equipment uses negative field ids. Emit the exact transformed
/// capsule used for bipeds/projectiles, in equipment update order.
#[no_mangle]
pub extern "C" fn sim_phantom_devices() -> *const f32 {
    use crate::map_phantom::Device;
    SIM.with_borrow(|slot| {
        let Some(sim) = slot else { return ptr::null() };
        PHANTOM_SHAPE.with_borrow_mut(|out| {
            out.clear();
            out.push(0.);
            for (i, e) in sim.equipments.iter().enumerate() {
                let Some(device) = Device::active(e, &sim.sandbox, sim.sim_tick) else { continue };
                let crate::map_phantom::Capsule {a,b,radius} = device.area;
                out.extend([-1. - i as f32, a.x, a.y, a.z, b.x, b.y, b.z, radius]);
                out[0] += 1.;
            }
            if out[0] == 0. {ptr::null()} else {out.as_ptr()}
        })
    })
}

/// Begin a rigid body update. The host supplies only the contact list,
/// body data and previous-contact bits. Velocity (words 0..3) and flags
/// (word 12) update in place during each sim_phantom_apply.
#[no_mangle]
pub extern "C" fn sim_phantom_query(x:f32,y:f32,z:f32, dx:f32,dy:f32,dz:f32,
    mass:f32,kind:i32,size:i32,flags:u32) -> *const crate::map_phantom::Query {
    use crate::math::Vec3;
    let q = crate::map_phantom::Query::new(Vec3::new(x,y,z), Vec3::new(dx,dy,dz),
        kind,flags).rigid(size,mass,kind==0);
    PHANTOM.with(|out| {out.replace(q); out.as_ptr()})
}

#[no_mangle]
pub extern "C" fn sim_phantom_apply(index: i32) -> bool {
    use crate::map_phantom::Device;
    SIM.with_borrow(|slot| {
        let Some(sim) = slot else {return false};
        PHANTOM.with_borrow_mut(|q| {
            if index >= 0 {
                sim.lifts.iter().flat_map(|l| &l.fields).nth(index as usize)
                    .is_some_and(|f| q.push(&f.force))
            } else {
                sim.equipments.get((!index) as usize)
                    .and_then(|e| Device::active(e, &sim.sandbox, sim.sim_tick))
                    .is_some_and(|d| q.push(&d.force))
            }
        })
    })
}

/// H3C1 is decoded once. Export the same triangles to the browser's Havok
/// world, with destructible pieces in separate bodies for remove/respawn.
/// -1 = level, >= 0 = scenery index, -2 releases the staging allocation.
#[no_mangle]
pub extern "C" fn sim_surface_vertices(part: i32) -> usize {
    SURFACE.with_borrow_mut(|vertices| GROUPS.with_borrow_mut(|groups| {
        vertices.clear();
        groups.clear();
        if part == -2 {
            vertices.shrink_to_fit();
            groups.shrink_to_fit();
            return 0;
        }
        SIM.with_borrow(|slot| {
            let Some(sim) = slot else { return 0 };
            let tris = &sim.world.tris;
            let mut buckets=vec![Vec::new();sim.contacts.pairs.len()];
            let mut insert=|i:usize|buckets[sim.contacts.index(&tris[i])].push(i);
            if part == -1 {
                let mut exclude = vec![false; tris.len()];
                for object in &sim.scenery {
                    for &i in &object.triangles { exclude[i] = true; }
                }
                vertices.reserve(3 * tris.len());
                for (i,t) in tris.iter().enumerate() {
                    if !exclude[i] && t.flags & crate::bvh::TRI_FLAG_SOLID != 0 {insert(i);}
                }
            } else if let Some(object)=sim.scenery.get(part as usize) {
                for &i in &object.triangles {insert(i);}
            }
            for (bucket,&[friction,restitution]) in buckets.iter().zip(&sim.contacts.pairs) {
                if bucket.is_empty(){continue;}
                groups.push([vertices.len() as f32,(3*bucket.len()) as f32,friction,restitution]);
                for &i in bucket {
                    let t=&tris[i];
                    vertices.extend_from_slice(&[t.a,t.b,t.c]);
                }
            }
            vertices.len()
        })
    }))
}

#[no_mangle]
pub extern "C" fn sim_surface_group_count()->usize {GROUPS.with_borrow(|v| v.len())}

#[no_mangle]
pub extern "C" fn sim_surface_groups()->*const [f32;4] {GROUPS.with_borrow(|v| v.as_ptr())}

#[no_mangle]
pub extern "C" fn sim_surface_ptr() -> *const crate::math::Vec3 {
    SURFACE.with_borrow(|v| v.as_ptr())
}

#[no_mangle]
pub extern "C" fn sim_gravity() -> f32 { crate::sandbox::GRAVITY }

#[no_mangle]
pub extern "C" fn sim_corpse_ticks(player:bool)->i32 {
    unsafe {crate::source::h3_corpse_ticks(player)}
}

// Dynamic collision bodies are refreshed at physics tick boundaries. They
// participate in the projectile sweep independently of player vitality.
#[no_mangle]
pub extern "C" fn sim_clear_dynamic() {
    SIM.with_borrow_mut(|slot| if let Some(sim)=slot {
        sim.world.dynamic.clear();
        sim.world.corpses.clear();
    });
}

// A stale body may outlive the frame that consumed it. Never move a new
// pickup just because it occupies the same slot in the packed frame.
#[no_mangle]
pub extern "C" fn sim_update_pickup(handle: u32, x: f32, y: f32, z: f32) -> bool {
    if ![x, y, z].into_iter().all(f32::is_finite) { return false; }
    SIM.with_borrow_mut(|slot| {
        let Some(sim) = slot else { return false };
        let Some(p) = sim.pickups.iter_mut().find(|p| p.active && p.handle == handle)
            else { return false };
        p.pos = crate::math::Vec3::new(x, y, z);
        p.release_hand = 0;
        p.release_velocity = crate::math::Vec3::ZERO;
        true
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_add_corpse(
    corpse_id: u32, team: i32,
    cx: f32, cy: f32, cz: f32,
    vx: f32, vy: f32, vz: f32,
    mx: f32, my: f32, mz: f32,
    ux: f32, uy: f32, uz: f32,
    min_x: f32, min_y: f32, min_z: f32,
    max_x: f32, max_y: f32, max_z: f32,
    at_rest: u32, has_contacts: u32, any_active: u32,
    relaxation_state: i32, rigid_body_count: u32,
) {
    SIM.with_borrow_mut(|slot| if let Some(sim) = slot {
        if [cx, cy, cz, vx, vy, vz, mx, my, mz, ux, uy, uz, min_x, min_y, min_z, max_x, max_y, max_z]
            .iter().all(|v| v.is_finite())
        {
            sim.world.corpses.push(crate::corpse_response::CorpseRecord {
                corpse_id, team,
                pelvis_com: [cx, cy, cz], pelvis_vel: [vx, vy, vz],
                body_marker_pos: [mx, my, mz], body_marker_up: [ux, uy, uz],
                bounds_min: [min_x, min_y, min_z], bounds_max: [max_x, max_y, max_z],
                at_rest: at_rest != 0, has_contacts: has_contacts != 0,
                any_body_active: any_active != 0,
                relaxation_state: relaxation_state as i8,
                rigid_body_count: rigid_body_count.clamp(1, 64) as u8,
            });
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_add_dynamic(handle:u32,x:f32,y:f32,z:f32,bx:f32,by:f32,bz:f32,
    radius:f32,scale:f32,biped:bool,corpse_id:u32) {
    use crate::math::Vec3;
    SIM.with_borrow_mut(|slot| if let Some(sim)=slot {
        if radius>0.0 && [x,y,z,bx,by,bz,radius,scale].iter().all(|v|v.is_finite()) {
            sim.world.dynamic.push(crate::rigid::Proxy{handle,a:Vec3::new(x,y,z),b:Vec3::new(bx,by,bz),
                radius,scale:if biped {sim.sandbox.biped.acceleration_scale} else {scale},biped,corpse_id,chassis:None});
        }
    });
}

// Like sim_update_pickup, use generation handles, never row indices, across
// the JS/WASM boundary. Reject partial or stale samples as a unit.
#[no_mangle]
pub extern "C" fn sim_update_vehicle(handle:u32,body:u32,x:f32,y:f32,z:f32,
    yaw:f32,pitch:f32,roll:f32,vx:f32,vy:f32,vz:f32,wx:f32,wy:f32,wz:f32,contact:u32)->bool {
    use crate::math::Vec3;
    if ![x,y,z,yaw,pitch,roll,vx,vy,vz,wx,wy,wz].iter().all(|v|v.is_finite()) {return false;}
    SIM.with_borrow_mut(|slot|{
        let Some(sim)=slot else {return false};
        let Some(v)=sim.vehicles.iter_mut().find(|v|v.active() && v.handle==handle) else {return false};
        let d=&sim.vehicle_defs[v.class];
        v.previous=v.pos;
        v.previous_rot=v.rot;
        v.pos=Vec3::new(x,y,z);
        v.rot=Vec3::new(yaw,pitch,roll);
        v.velocity=Vec3::new(vx,vy,vz);
        v.angular=Vec3::new(wx,wy,wz);
        v.flip.grounded=contact!=0;
        let mut riders=0u32;
        for (i,u) in sim.units.iter_mut().enumerate() {
            if !u.ride.is_some_and(|r|r.handle==v.handle) {continue}
            if i<32 {riders|=1<<i;}
            u.body.pos=sim.seat_clips.rider_position(u,v,d,sim.sim_tick);
            u.body.vel=v.velocity;
        }
        sim.world.dynamic.push(v.collision_proxy(d, body, riders));
        true
    })
}

#[no_mangle]
pub extern "C" fn sim_vehicle_parent(handle:u32)->u32 {
    SIM.with_borrow(|slot|slot.as_ref().and_then(|sim|{
        let link=sim.vehicles.iter().find(|v|v.handle==handle)?.spawn_parent?;
        sim.vehicles.get(link.parent).filter(|v|v.active()).map(|v|v.handle)
    }).unwrap_or(0))
}

// Called after the base has published its current Havok pose. Only fixed
// child vehicle bodies use this query. Copy the result before the next call.
#[no_mangle]
pub extern "C" fn sim_vehicle_attachment(handle:u32)->*const crate::math::Vec3 {
    use crate::math::Vec3;
    thread_local! {
        static POSE: std::cell::Cell<[Vec3;4]> =
            const {std::cell::Cell::new([Vec3::ZERO;4])};
    }
    SIM.with_borrow(|slot| {
        let Some(sim)=slot.as_ref() else{return std::ptr::null()};
        let Some(pose)=sim.vehicles.iter().find(|v|v.handle==handle && v.active())
            .and_then(|v|v.spawn_parent)
            .and_then(|a|a.follow(&sim.vehicles,&sim.vehicle_defs))
        else {return std::ptr::null()};
        POSE.with(|p|{p.set(pose); p.as_ptr().cast::<Vec3>()})
    })
}

#[no_mangle]
pub extern "C" fn sim_vehicle_contact_override(class:usize,driver:bool)->bool {
    unsafe extern "C" {
        fn h3_vehicle_contact_override(flags:u32,kind:i32,driver:bool,unit_flags:u32)->bool;
    }
    SIM.with_borrow(|slot|slot.as_ref().and_then(|sim|sim.vehicle_defs.get(class)).is_some_and(|d|{
        // No remote-control unit flag is set on a normally driven chassis.
        unsafe {h3_vehicle_contact_override(d.vehicle_flags,d.physics_type(),driver,0)}
    }))
}

#[no_mangle]
pub extern "C" fn sim_vehicle_camera() {
    let alpha=sim_display_fraction();
    SIM.with_borrow_mut(|slot|{
        let Some(sim)=slot else {return};
        let o=crate::frame::HEADER;
        if sim.render_buf.len()<o+5 {return;}
        // The packed rows preceded the Havok step. Publish the mounted units
        // from the same endpoints as their chassis, including the first frame
        // of a new tick on displays not running at multiples of 30 Hz.
        let units=o+crate::frame::CAMERA_STRIDE;
        for (index,u) in sim.units.iter().enumerate() {
            if u.ride.is_none(){continue;}
            let p=u.body.prev_pos.lerp(u.body.pos,alpha);
            let start=units+index*crate::frame::UNIT_STRIDE;
            sim.render_buf[start..start+3].copy_from_slice(&[p.x,p.y,p.z]);
        }
        sim.present_ride_camera();
    });
}

#[no_mangle]
pub extern "C" fn sim_impulse_count() -> usize {
    SIM.with_borrow(|slot|slot.as_ref().map_or(0, |s|s.impulses.len()))
}

#[no_mangle]
pub extern "C" fn sim_impulses_ptr() -> *const f32 {
    SIM.with_borrow(|slot|slot.as_ref().map_or(ptr::null(), |s|s.impulses.as_ptr().cast()))
}

#[no_mangle]
pub extern "C" fn sim_corpse_command_count() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, |s| s.corpse_cmds.len()))
}

#[no_mangle]
pub extern "C" fn sim_corpse_commands_ptr() -> *const f32 {
    SIM.with_borrow(|slot| slot.as_ref().map_or(ptr::null(), |s| s.corpse_cmds.as_ptr().cast()))
}

#[no_mangle]
pub extern "C" fn sim_biped_radius() -> f32 {
    SIM.with_borrow(|slot|slot.as_ref().map_or(0., |s|s.sandbox.biped.radius))
}

#[no_mangle]
pub extern "C" fn sim_biped_height(crouch:f32) -> f32 {
    SIM.with_borrow(|slot|slot.as_ref().map_or(0., |s|{
        let b=&s.sandbox.biped;
        b.standing_height+(b.crouching_height-b.standing_height)*crouch
    }))
}

#[no_mangle]
pub extern "C" fn sim_display_fraction() -> f32 {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0.0, |s| crate::source::display_fraction(s.clock.remainder())))
}

#[no_mangle]
pub extern "C" fn sim_dead_camera_look(dyaw:f32,dpitch:f32) {
    if !dyaw.is_finite()||!dpitch.is_finite() {return}
    SIM.with_borrow_mut(|slot| {
        if let Some(s)=slot.as_mut() {
            if let Some(cam)=s.dead_camera.as_mut() {
                cam.relative_look=Some([dyaw,dpitch]);
                s.controls.consume_orbit_delta();
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_dead_camera_focus(x: f32, y: f32, z: f32) {
    if !x.is_finite() || !y.is_finite() || !z.is_finite() { return; }
    let alpha = sim_display_fraction();
    SIM.with_borrow_mut(|slot| {
        let Some(s) = slot else { return };
        let Some(cam) = s.dead_camera.as_mut() else { return };
        if s.units[s.local].alive { return; }
        cam.sample_root(s.sim_tick, alpha, crate::math::Vec3::new(x, y, z), s.meta.kill_drop_top_z);
        let (p, yaw, pitch) = cam.present(s.sim_tick, alpha, &s.units, &s.sandbox.camera, &s.world);
        let offset = crate::frame::HEADER;
        if let Some(view) = s.render_buf.get_mut(offset..offset + 5) {
            view.copy_from_slice(&[p.x, p.y, p.z, yaw, pitch]);
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_alloc(len: usize) -> *mut u8 {
    let mut bytes = Vec::<u8>::new();
    if len == 0 || bytes.try_reserve_exact(len).is_err() {
        return ptr::null_mut();
    }
    bytes.resize(len, 0);
    Box::into_raw(bytes.into_boxed_slice()) as *mut u8
}

/// # Safety
/// Pass null or a live pointer returned by sim_alloc with its original length.
/// All host views of the allocation become invalid on return.
#[no_mangle]
pub unsafe extern "C" fn sim_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        unsafe { drop(Box::from_raw(ptr::slice_from_raw_parts_mut(ptr, len))) }
    }
}

/// UTF-8 bytes valid until the next validation/init call on this thread.
#[no_mangle]
pub extern "C" fn sim_last_error_ptr() -> *const u8 {
    LAST_ERROR.with_borrow(|s| s.as_ptr())
}

#[no_mangle]
pub extern "C" fn sim_last_error_len() -> usize {
    LAST_ERROR.with_borrow(|s| s.len())
}

fn validate(packs: [&[u8]; 4], max_faces: usize) -> Result<(), String> {
    let [collision, metadata, sandbox, models] = packs;
    let meta = GuardianMeta::parse(metadata)?;
    let data = SandboxData::parse(sandbox, models)?;
    for row in meta.placements() {
        if data.mesh(&row.id).is_none() && !meta.object_models.contains(&row.id) {
            return Err(format!("unknown placement model: {}", row.id));
        }
    }
    let world = load_h3c1(collision, max_faces)?;
    if world.tris.is_empty() {
        return Err("empty H3C1 world".into());
    }
    if world.tris.iter().any(|t| {
        t.material_id != 255 && usize::from(t.material_id) >= meta.collision_materials.len()
    }) {
        return Err("unresolved H3C1 material".into());
    }
    Ok(())
}

/// Check the four local asset packs. Returns 1 on success or 0 on failure.
///
/// # Safety
/// Each non-null input must be readable for its paired length throughout
/// this call. The host retains ownership of all four buffers.
#[no_mangle]
pub unsafe extern "C" fn sim_validate_assets(
    coll_ptr: *const u8,
    coll_len: usize,
    meta_ptr: *const u8,
    meta_len: usize,
    sandbox_ptr: *const u8,
    sandbox_len: usize,
    models_ptr: *const u8,
    models_len: usize,
    max_faces: usize,
) -> i32 {
    let inputs = [
        (coll_ptr, coll_len),
        (meta_ptr, meta_len),
        (sandbox_ptr, sandbox_len),
        (models_ptr, models_len),
    ];
    let result = if inputs
        .iter()
        .any(|&(p, n)| p.is_null() || n == 0 || n > isize::MAX as usize)
    {
        Err("invalid input buffer".into())
    } else {
        // SAFETY: the caller guarantees lifetime and readable size.
        let packs = inputs.map(|(p, n)| unsafe { std::slice::from_raw_parts(p, n) });
        validate(packs, max_faces)
    };
    let success = result.is_ok();
    LAST_ERROR.with_borrow_mut(|s| *s = result.err().unwrap_or_default());
    i32::from(success)
}

/// Initialize the thread-local Guardian simulation. Returns 0 on success or -1 on error.
///
/// # Safety
/// Each non-null input must be readable for its paired length throughout this call.
#[no_mangle]
pub unsafe extern "C" fn sim_init(
    coll_ptr: *const u8,
    coll_len: usize,
    meta_ptr: *const u8,
    meta_len: usize,
    sandbox_ptr: *const u8,
    sandbox_len: usize,
    models_ptr: *const u8,
    models_len: usize,
    bot_count: u32,
    mode: u32,
    seed: u32,
) -> i32 {
    let inputs = [
        (coll_ptr, coll_len),
        (meta_ptr, meta_len),
        (sandbox_ptr, sandbox_len),
        (models_ptr, models_len),
    ];
    let result = if inputs
        .iter()
        .any(|&(p, n)| p.is_null() || n == 0 || n > isize::MAX as usize)
    {
        Err("invalid input buffer".into())
    } else {
        // SAFETY: the caller guarantees lifetime and readable size.
        let [coll, meta, sandbox, models] =
            inputs.map(|(p, n)| unsafe { std::slice::from_raw_parts(p, n) });
        Simulation::from_packs(coll, meta, sandbox, models, bot_count, mode, seed)
    };
    match result {
        Ok(sim) => {
            SIM.with_borrow_mut(|slot| *slot = Some(sim));
            LAST_ERROR.with_borrow_mut(|s| s.clear());
            0
        }
        Err(err) => {
            LAST_ERROR.with_borrow_mut(|s| *s = err);
            -1
        }
    }
}

#[no_mangle]
pub extern "C" fn sim_set_centered_crosshair(centered:bool) {
    SIM.with_borrow_mut(|slot| {
        if let Some(sim)=slot {sim.centered_crosshair=centered;}
    })
}

// Tick of the last completed round reset. Havok discards the previous
// round's rigid bodies once, even during multi-tick catch-up.
#[no_mangle]
pub extern "C" fn sim_round_start_tick() -> i32 {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, |sim| sim.script.round.start_tick))
}

#[no_mangle]
pub extern "C" fn sim_reset_match(bot_count: u32, mode: u32, seed: u32) -> i32 {
    SIM.with_borrow_mut(|slot| {
        if let Some(sim) = slot.as_mut() {
            sim.editor=None;
            sim.reset_match(bot_count, mode, seed);
            0
        } else {
            LAST_ERROR.with_borrow_mut(|s| *s = "simulation not initialized".into());
            -1
        }
    })
}

/// # Safety
/// Data must point to a readable allocation made with sim_alloc.
#[no_mangle]
pub unsafe extern "C" fn sim_reset_variant(bot_count:u32, mode:u32, seed:u32, data:*const u8, len:usize) -> i32 {
    if data.is_null() || len == 0 || len > 4096 {
        return edit_result(Err("Invalid game variant size"));
    }
    let encoded = unsafe { std::slice::from_raw_parts(data, len) };
    let Ok(rules) = serde_json::from_slice::<crate::variant_editor::Rules>(encoded) else {
        return edit_result(Err("Invalid game variant"));
    };
    edit_result(SIM.with_borrow_mut(|slot| {
        let sim = slot.as_mut().ok_or("Simulation not initialized")?;
        sim.start_variant(bot_count, mode, seed, &rules)
    }))
}

// Standalone browser editor actions. Map variants are validated against
// the trusted definitions, limits and collision scene on every load.
use crate::forge::Editor;

/// # Safety
/// The setup must name a readable allocation made with sim_alloc.
#[no_mangle]
pub unsafe extern "C" fn sim_network_start(data: *const u8, len: usize) -> i32 {
    if data.is_null() || len == 0 || len > 8192 {
        return edit_result(Err("Invalid multiplayer setup"));
    }
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    let Ok(setup) = serde_json::from_slice(bytes) else {
        return edit_result(Err("Invalid multiplayer setup"));
    };
    edit_result(SIM.with_borrow_mut(|slot| {
        slot.as_mut().ok_or("Simulation not initialized")?.start_online(setup)
    }))
}

/// # Safety
/// The packet must name a readable allocation made with sim_alloc.
#[no_mangle]
pub unsafe extern "C" fn sim_network_receive(sender: usize, data: *const u8, len: usize) -> bool {
    if data.is_null() || len == 0 || len > 4090 { return false; }
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    SIM.with_borrow_mut(|slot| slot.as_mut().is_some_and(|s|s.receive_packet(sender, bytes)))
}

#[no_mangle]
pub extern "C" fn sim_network_dispatch(now_ms: u32) {
    SIM.with_borrow_mut(|slot| { if let Some(s) = slot { s.dispatch_input(now_ms); } })
}

// Simulation coordinates for the browser's shared Havok world. This must not
// re-run camera, animation, presentation or network clock updates.
#[no_mangle]
pub extern "C" fn sim_network_unit_rows() -> *const f32 {
    SIM.with_borrow_mut(|slot| {
        let Some(sim) = slot.as_mut().filter(|s| s.online.is_some()) else { return ptr::null() };
        for (i, u) in sim.units.iter().enumerate() {
            let row = sim.unit_row(u, 1.);
            sim.online.as_mut().unwrap().rows[i] = row;
        }
        sim.online.as_ref().unwrap().rows.as_ptr().cast()
    })
}

#[no_mangle]
pub extern "C" fn sim_network_view_changed() -> bool {
    SIM.with_borrow(|slot|slot.as_ref().and_then(|s|s.online.as_ref()?.prediction.as_ref()).is_some_and(|p|p.changed))
}

#[no_mangle]
pub extern "C" fn sim_network_queued() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, Simulation::updates_queued))
}

#[no_mangle]
pub extern "C" fn sim_network_failed() -> bool {
    SIM.with_borrow(|slot| slot.as_ref().is_some_and(Simulation::network_failed))
}

// The transport copies the packet synchronously before acknowledging it.
#[no_mangle]
pub extern "C" fn sim_network_packet_ptr() -> *const u8 {
    SIM.with_borrow(|slot| slot.as_ref().and_then(Simulation::packet_front)
        .map_or(ptr::null(), <[u8]>::as_ptr))
}
#[no_mangle]
pub extern "C" fn sim_network_packet_len() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().and_then(Simulation::packet_front)
        .map_or(0, <[u8]>::len))
}
#[no_mangle]
pub extern "C" fn sim_network_sent() {
    SIM.with_borrow_mut(|slot| { if let Some(s) = slot { s.take_packet(); } });
}

fn edit_result(result:Result<(),&'static str>)->i32 {
    let status=if result.is_ok(){0}else{-1};
    LAST_ERROR.with_borrow_mut(|s|*s=result.err().unwrap_or_default().to_owned());
    status
}

fn in_editor<T>(action:impl FnOnce(&mut Editor,&mut Simulation)->Result<T,&'static str>)->Result<T,&'static str>{
    SIM.with_borrow_mut(|slot|{
        let sim=slot.as_mut().ok_or("Simulation not ready")?;
        let mut editor=sim.editor.take().ok_or("Forge not open")?;
        let result=action(&mut editor,sim);
        sim.editor=Some(editor);
        result
    })
}

/// # Safety
/// The caller supplies a readable catalog or variant buffer for this call.
#[no_mangle]
pub unsafe extern "C" fn sim_forge_load(ptr:*const u8,len:usize,variant:bool)->i32{
    if ptr.is_null()||len==0||len>1024*1024{return edit_result(Err("Invalid variant size"));}
    // SAFETY: caller guarantees the allocation, borrowed only until return.
    let data=unsafe{std::slice::from_raw_parts(ptr,len)};
    edit_result(if variant{
        in_editor(|editor,sim|{
            if !editor.active{return Err("Switch to editor mode first");}
            editor.load(sim,data)?;
            editor.render(sim);
            Ok(())
        })
    }else{
        SIM.with_borrow_mut(|slot|{
            let sim=slot.as_mut().ok_or("Simulation not ready")?;
            let catalog=serde_json::from_slice(data).map_err(|_|"Invalid editor catalog")?;
            let editor=Box::new(Editor::new(catalog,sim)?);
            editor.render(sim);
            sim.editor=Some(editor);
            Ok(())
        })
    })
}

#[no_mangle]
pub extern "C" fn sim_forge_command(cmd:u32,param:u32)->i32{
    edit_result(in_editor(|editor,sim|{
        if !editor.active{return Err("Switch to editor mode first");}
        let result=editor.command(sim,cmd,param);
        editor.render(sim);
        result
    }))
}

#[no_mangle]
pub extern "C" fn sim_forge_toggle(bots:u32,seed:u32)->i32{
    edit_result(in_editor(|editor,sim|{
        if editor.active {editor.play(sim,bots,seed)}
        else {
            editor.resume(sim);
            sim.reset_match(0,0,seed);
            editor.render(sim);
            Ok(())
        }
    }))
}

#[no_mangle]
pub extern "C" fn sim_forge_step(dt:f32,forward:f32,right:f32,up:f32,yaw:f32,pitch:f32,precision:bool,
                               distance:f32,rx:f32,ry:f32,rz:f32)->u32{
    use crate::math::Vec3;
    in_editor(|editor,sim|{
        if !editor.active{return Ok(0);}
        Ok(editor.step(sim,dt,Vec3::new(forward,-right,up),Vec3::new(yaw,pitch,0.),precision,
                       distance,Vec3::new(rx,ry,rz)))
    }).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn sim_forge_body(id:u32,x:f32,y:f32,z:f32,yaw:f32,pitch:f32,roll:f32,vx:f32,vy:f32,vz:f32,wx:f32,wy:f32,wz:f32)->bool{
    use crate::math::Vec3;
    SIM.with_borrow_mut(|slot|slot.as_mut().and_then(|s|s.editor.as_mut()).is_some_and(
        |editor|editor.publish(id,Vec3::new(x,y,z),Vec3::new(yaw,pitch,roll),Vec3::new(vx,vy,vz),Vec3::new(wx,wy,wz))))
}

#[no_mangle]
pub extern "C" fn sim_forge_focus()->i32{
    SIM.with_borrow(|slot|slot.as_ref().and_then(|s|s.editor.as_ref()).map_or(-1,
        |e|if e.valid(){e.selected()}else{-2}))
}

#[no_mangle]
pub extern "C" fn sim_forge_json(save:bool)->usize{
    SIM.with_borrow_mut(|slot|slot.as_mut().and_then(|s|s.editor.as_mut()).map_or(0,|e|e.describe(save)))
}

#[no_mangle]
pub extern "C" fn sim_forge_ptr()->*const u8{
    SIM.with_borrow(|slot|slot.as_ref().and_then(|s|s.editor.as_ref()).map_or(ptr::null(),|e|e.json_buf.as_ptr()))
}

/// Translate host input buttons (`web/src/input.js` bit layout) into `physics::BTN_*`.
#[inline]
fn translate_web_buttons(web_buttons: u32) -> u32 {
    let mut out = 0u32;
    if (web_buttons & (1 << 0)) != 0 {
        out |= BTN_FIRE_PRIMARY;
    }
    if (web_buttons & (1 << 1)) != 0 {
        out |= BTN_FIRE_LEFT;
    }
    if (web_buttons & (1 << 2)) != 0 {
        out |= BTN_JUMP;
    }
    if (web_buttons & (1 << 3)) != 0 {
        out |= BTN_CROUCH;
    }
    if (web_buttons & (1 << 4)) != 0 {
        out |= BTN_MELEE;
    }
    if (web_buttons & (1 << 5)) != 0 {
        out |= BTN_GRENADE;
    }
    if (web_buttons & (1 << 6)) != 0 {
        out |= BTN_RELOAD | BTN_RELOAD_LEFT;
    }
    if (web_buttons & (1 << 7)) != 0 {
        out |= BTN_SWITCH_WEAPON;
    }
    if (web_buttons & (1 << 8)) != 0 {
        out |= BTN_PICKUP;
    }
    if (web_buttons & (1 << 9)) != 0 {
        out |= BTN_EQUIP;
    }
    if (web_buttons & (1 << 10)) != 0 {
        out |= BTN_ZOOM;
    }
    if (web_buttons & (1 << 11)) != 0 {
        out |= BTN_DUAL_WIELD;
    }
    if (web_buttons & (1 << 13)) != 0 { out |= BTN_RELOAD; }
    if (web_buttons & (1 << 14)) != 0 { out |= BTN_RELOAD_LEFT; }
    if (web_buttons & (1 << 12)) != 0 {
        out |= crate::physics::BTN_BOOST;
    }
    out
}

#[no_mangle]
pub extern "C" fn sim_set_player_input(
    move_fwd: f32,
    move_right: f32,
    yaw: f32,
    pitch: f32,
    buttons: u32,
    switch_grenade: i32,
    give_weapon_idx: i32,
    give_equip_idx: i32,
) {
    let sim_buttons = translate_web_buttons(buttons);
    SIM.with_borrow_mut(|slot| {
        if let Some(sim) = slot.as_mut() {
            sim.set_player_input(
                move_fwd,
                move_right,
                yaw,
                pitch,
                sim_buttons,
                switch_grenade,
                give_weapon_idx,
                give_equip_idx,
            );
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_surface_hits_ptr() -> *const crate::surface_hits::SurfaceHit {
    SIM.with_borrow(|slot| slot.as_ref().map_or(std::ptr::null(), |s| s.surface_hits.as_ptr()))
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_follow(time:f32)->u32 {
    let alpha=sim_display_fraction();
    SIM.with_borrow(|slot|slot.as_ref().map_or(0,|sim|crate::impact_particles::follow(sim,alpha,time)))
}

#[no_mangle]
pub extern "C" fn sim_surface_hits_count() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, |s| s.surface_hits.len()))
}

#[no_mangle]
pub extern "C" fn sim_step(dt_sec: f32) -> u32 {
    SIM.with_borrow_mut(|slot| slot.as_mut().map_or(0, |sim| sim.step(dt_sec)))
}

// The host finishes a physical step before the next controller reads it.
// Preserve sim_step as the self-contained API for native and standalone tests.
#[no_mangle]
pub extern "C" fn sim_begin_frame(dt_sec:f32)->u32 {
    SIM.with_borrow_mut(|slot| {
        let Some(sim)=slot else {return 0};
        let due=sim.begin_frame(dt_sec);
        sim.run_ticks(due.min(1));
        due
    })
}

#[no_mangle]
pub extern "C" fn sim_continue_frame() {
    SIM.with_borrow_mut(|slot| {
        if let Some(sim)=slot {sim.run_ticks(1);}
    })
}

#[no_mangle]
pub extern "C" fn sim_render_ptr() -> *const f32 {
    SIM.with_borrow(|slot| {
        slot.as_ref()
            .filter(|sim| !sim.render_buf.is_empty())
            .map_or(ptr::null(), |sim| sim.render_buf.as_ptr())
    })
}

// The renderer supplies world-space positions from the pose used to draw
// the unit. Reserve the two possible endpoints of each model target. This
// output buffer is separate from deterministic input and the H3RF frame.
#[no_mangle]
pub extern "C" fn sim_sight_buffer(points:usize)->*mut crate::math::Vec3 {
    let expected = SIM.with_borrow(|s|s.as_ref().map_or(0,|s|
        2*s.units.len()*s.sandbox.biped.targets.len()));
    if points==0 || expected!=points {return ptr::null_mut();}
    SIGHT_POINTS.with_borrow_mut(|p|{
        p.resize(points,crate::math::Vec3::ZERO);
        p.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn sim_view_target_range() -> f32 { SIGHT_RANGE.get() }

#[no_mangle]
pub extern "C" fn sim_binoculars_facing_yaw(yaw:f32) -> f32 { crate::binoculars::facing_yaw_input(yaw) }

#[no_mangle]
pub extern "C" fn sim_binoculars_facing_pitch(pitch:f32) -> f32 { crate::binoculars::facing_pitch_input(pitch) }

#[no_mangle]
pub extern "C" fn sim_binoculars_target_distance(wu:f32) -> f32 { crate::binoculars::target_distance_meters(wu) }

#[no_mangle]
pub extern "C" fn sim_view_reticle(x:f32,y:f32,z:f32,yaw:f32,pitch:f32)->u32 {
    SIGHT_RANGE.set(-1.);
    if ![x,y,z,yaw,pitch].iter().all(|v|v.is_finite()) {return 0;}
    SIM.with_borrow(|s|s.as_ref().map_or(0,|s|SIGHT_POINTS.with_borrow(|p|{
        if p.len()!=2*s.units.len()*s.sandbox.biped.targets.len() {return 0;}
        let mut range=None;
        let flags=s.view_sight(crate::math::Vec3::new(x,y,z),crate::math::yaw_pitch_to_dir(yaw,pitch),p,&mut range);
        SIGHT_RANGE.set(range.unwrap_or(-1.));
        flags
    })))
}

#[no_mangle]
pub extern "C" fn sim_render_len() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, |sim| sim.render_buf.len()))
}

#[no_mangle]
pub extern "C" fn sim_build_hud_json() -> usize {
    SIM.with_borrow_mut(|slot| slot.as_mut().map_or(0, |sim| sim.build_hud_json()))
}

#[no_mangle]
pub extern "C" fn sim_hud_json_ptr() -> *const u8 {
    SIM.with_borrow(|slot| {
        slot.as_ref()
            .filter(|sim| !sim.hud_json_buf.is_empty())
            .map_or(ptr::null(), |sim| sim.hud_json_buf.as_ptr())
    })
}

#[no_mangle]
pub extern "C" fn sim_hud_json_len() -> usize {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0, |sim| sim.hud_json_buf.len()))
}

extern "C" {
    fn h3_collision_mask(layer:u32)->u32;
    fn h3_compass(north:f32,x:f32,y:f32,z:f32)->f32;
}

#[no_mangle]
pub extern "C" fn sim_collision_mask(layer:u32)->u32 {
    unsafe{h3_collision_mask(layer)}
}

#[no_mangle]
pub extern "C" fn sim_compass(north:f32,x:f32,y:f32,z:f32)->f32 {
    unsafe{h3_compass(north,x,y,z)}
}

/// Input device preferences. Use PC defaults for fields absent from the browser settings UI.
#[no_mangle]
pub extern "C" fn sim_set_look_settings(sensitivity:f32,invert_y:bool) {
    SIM.with_borrow_mut(|slot| {
        if let Some(sim)=slot {
            sim.controls.settings = crate::player_look::Settings {
                mouse_sensitivity: if sensitivity.is_finite(){sensitivity}else{1.0},
                invert_mouse_y:u8::from(invert_y),
                look_inverted:u8::from(invert_y),
                ..Default::default()
            }.clamped();
        }
    });
}

/// Apply c_player_profile_interface settings after the common mouse options.
/// Preset zero is the original Xbox layout (Recon in the collection).
#[no_mangle]
pub extern "C" fn sim_set_input_profile(buttons:u32, sticks:i32, sensitivity:i32,
    zoom:f32,vehicle:f32,inverted:bool,flight:bool) {
    SIM.with_borrow_mut(|slot| {
        if let Some(sim)=slot {
            let c=&mut sim.controls;
            if c.layout!=buttons {c.reset_pad();}
            c.layout=if buttons<6 {buttons} else {0};
            c.settings=crate::player_look::Settings{
                joystick_preset:sticks.clamp(0,3) as i16,
                mouse_zoom_sensitivity:if zoom.is_finite(){zoom}else{1.},
                mouse_vehicle_sensitivity:if vehicle.is_finite(){vehicle}else{1.},
                look_inverted:u8::from(inverted),
                flight_stick:u8::from(flight),
                ..c.settings
            }.with_profile_level(sensitivity).clamped();
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_clear_pad() {
    SIM.with_borrow_mut(|slot|{
        if let Some(s)=slot {s.controls.reset_pad();}
    });
}

#[no_mangle]
pub extern "C" fn sim_pad_binding(preset:u32, action:u32)->u32 {
    extern "C" {fn h3_pad_index(preset:u32, action:u32)->u32;}
    if preset>=6 || action>=28 {return u32::MAX}
    unsafe{h3_pad_index(preset,action)}
}

/// 0..=4 are Easy / Normal / Heroic / Legendary / Mythic profiles.
#[no_mangle]
pub extern "C" fn sim_set_bot_difficulty(level: i32) -> i32 {
    if !(0..=4).contains(&level) { return -1; }
    SIM.with_borrow_mut(|slot| {
        let Some(s) = slot else { return -2; };
        // Room participants all receive the same difficulty before populate_match.
        // Never mutate an existing synchronous match from local settings.
        s.bot_difficulty = level;
        if s.online.is_none() {
            for brain in s.brains.iter_mut().flatten() {
                brain.set_difficulty(level);
            }
        }
        0
    })
}

#[no_mangle]
pub extern "C" fn sim_key_interactions(right_ms:i32,left_ms:i32,context:u32)->u32 {
    SIM.with_borrow_mut(|slot|slot.as_mut().map_or(0,|sim|
        sim.sample_keys(right_ms,left_ms,context)))
}

#[no_mangle]
pub extern "C" fn sim_pad_sample(digital:u32, lt:u8, rt:u8, elapsed:u32, context:u32)->u32 {
    SIM.with_borrow_mut(|slot|slot.as_mut().map_or(0,|sim|sim.sample_pad(
        digital,lt,rt,elapsed.min(u16::MAX as u32),context)))
}

#[no_mangle]
pub extern "C" fn sim_set_look_angles(yaw:f32,pitch:f32) {
    if yaw.is_finite() && pitch.is_finite() {
        SIM.with_borrow_mut(|slot| {
            if let Some(sim)=slot { sim.controls.reset(yaw % std::f32::consts::TAU, pitch); }
        });
    }
}

#[no_mangle]
pub extern "C" fn sim_facing_yaw() -> f32 {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0.0, |s| s.human_input.yaw))
}
#[no_mangle]
pub extern "C" fn sim_facing_pitch() -> f32 {
    SIM.with_borrow(|slot| slot.as_ref().map_or(0.0, |s| s.human_input.pitch))
}

/// The borrowed StepResult contains ten floats then four byte flags. Read
/// before the next call into WASM. Thumbstick coordinates use XInput axes.
#[no_mangle]
pub extern "C" fn sim_player_look_step(dt:f32,dx:f32,dy:f32,lx:i32,ly:i32,rx:i32,ry:i32,
    gamepad:bool,key_x:f32,key_y:f32,now_ms:u32,free_camera:bool) -> *const crate::player_look::StepResult {
    let axis = |n:i32|n.clamp(i16::MIN as i32,i16::MAX as i32) as i16;
    SIM.with_borrow_mut(|slot| {
        let Some(sim)=slot else {return ptr::null()};
        let io=crate::player_look::FrameInput {
            world_seconds_elapsed:dt,
            game_seconds_elapsed:dt,
            mouse_dx:dx,
            mouse_dy:dy,
            mouse_moved:u8::from(dx!=0.0||dy!=0.0),
            stick_lx:axis(lx),stick_ly:axis(ly),stick_rx:axis(rx),stick_ry:axis(ry),
            gamepad_connected:u8::from(gamepad),key_move_x:key_x,key_move_y:key_y,
            now_ms,
            ..Default::default()
        };
        sim.step_player_look(io,free_camera) as *const _
    })
}
