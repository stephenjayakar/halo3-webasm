//! Exercise the supplied model markers and real trigger state through Simulation.
use h3_sim::{
    bvh::{CollisionMesh,CollisionTri,TRI_FLAG_SOLID},clock::DT,
    game::Simulation, math::Vec3, physics::BTN_FIRE_PRIMARY, targeting::Target,
    vehicles::Vehicle, weapons::WeaponInstance,
};
use std::path::Path;

fn setup()->(Simulation,usize) {
    let assets=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read=|name:&str|std::fs::read(assets.join(name)).expect("build local data first");
    let mut sim=Simulation::from_packs(&read("valhalla_collision.bin"), &read("valhalla_meta.json"),
        &read("sandbox_data.json"), &read("models_manifest.json"),1,1,117).unwrap();
    sim.brains[1]=None;
    sim.units[0].team=0;
    sim.units[1].team=1;
    let def=&sim.sandbox.weapons[sim.sandbox.weapon_idx("missile_pod").unwrap()];
    sim.units[0].primary=WeaponInstance::new(def);
    let vi=sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="banshee").unwrap();
    // Isolate the target on an unobstructed line over the map, exactly on
    // the first marker. Keep the authored body, seat and lock distances.
    sim.units[0].body.pos=Vec3::new(70.,-101.,20.);
    let eye=sim.units[0].body.eye_pos(&sim.sandbox.biped);
    let v=&mut sim.vehicles[vi];
    v.rot=Vec3::ZERO;
    let center=sim.vehicle_defs[v.class].targets[0].shape.points[0].bind;
    v.pos=eye+Vec3::new(12.,0.,0.)-center;
    assert!(sim.world.has_los(eye,v.world(center)));
    (sim,vi)
}

fn aim(sim:&Simulation,vi:usize)->Vec3 {
    let v=&sim.vehicles[vi];
    let p=v.world(sim.vehicle_defs[v.class].targets[0].shape.points[0].bind);
    (p-sim.units[0].body.eye_pos(&sim.sandbox.biped)).normalize_or_zero()
}
fn tick(sim:&mut Simulation,dir:Vec3,buttons:u32) {
    sim.set_player_input(0.,0.,dir.y.atan2(dir.x),dir.z.asin(),buttons,0,-1,-1);
    assert_eq!(sim.step(DT),1);
}
fn hud(sim:&mut Simulation)->serde_json::Value {
    sim.build_hud_json();
    serde_json::from_str(&sim.hud_json_buf).unwrap()
}

#[test]
fn occupied_enemy_marker_hold_and_vehicle_lifetime() {
    let (mut s,vi)=setup();
    let dir=aim(&s,vi);
    tick(&mut s,dir,0);
    assert!(!hud(&mut s)["locked"].as_bool().unwrap(),"empty vehicle");
    s.units[1].team=0;
    s.mount_seat(1,vi,0);
    tick(&mut s,dir,0);
    let friendly=hud(&mut s);
    assert_eq!(friendly["friendly_reticle"],true);
    assert_eq!(friendly["locked"],false);
    s.units[1].team=1;
    tick(&mut s,dir,0);
    let target=s.hud_lock().expect("occupied enemy marker");
    assert_eq!(target.handle,s.vehicles[vi].handle);
    assert_eq!(target.marker,0);
    let active=hud(&mut s);
    assert_eq!(active["tracking_target"]["handle"],target.handle);
    assert_eq!(active["tracking_target"]["marker"],target.marker);
    assert_eq!(s.units[0].primary.lock_ticks,90);
    let away=Vec3::new(0.,1.,0.);
    tick(&mut s,away,BTN_FIRE_PRIMARY);
    assert!(s.projectiles.iter().any(|p|matches!(p.target,Some(Target::Vehicle(t)) if t==target)));
    assert_eq!(s.units[0].primary.lock_ticks,89);
    for _ in 0..88 {tick(&mut s,away,0);}
    assert_eq!(s.hud_lock(),Some(target));
    tick(&mut s,away,0);
    assert_eq!(s.hud_lock(),None);
    let dir=aim(&s,vi);
    tick(&mut s,dir,0);
    assert_eq!(s.hud_lock(),Some(target));
    let before=Target::Vehicle(target).position(&[],s.target_vehicles()).unwrap();
    s.vehicles[vi].pos.y+=1.;
    let after=Target::Vehicle(target).position(&[],s.target_vehicles()).unwrap();
    assert_eq!(after.y,before.y+1.);
    s.vehicles[vi].health=0.;
    assert!(s.hud_lock().is_none());
    assert!(Target::Vehicle(target).position(&[],s.target_vehicles()).is_none());
    s.vehicles[vi].health=1.;
    s.vehicles[vi].handle=s.next_vehicle;
    assert!(s.hud_lock().is_none());
    tick(&mut s,away,0);
    assert_eq!(s.units[0].primary.lock_ticks,0);
}

#[test]
fn visible_markers_only_and_mounted_secondary() {
    let (mut s,vi)=setup();
    s.mount_seat(1,vi,0);
    let dir=aim(&s,vi);
    let eye=s.units[0].body.eye_pos(&s.sandbox.biped);
    let valley=std::mem::replace(&mut s.world,CollisionMesh::empty());
    s.vehicles[vi].pos.x+=42.;
    tick(&mut s,dir,0);
    assert!(s.hud_lock().is_none(),"model-specified distance exceeded");
    s.vehicles[vi].pos.x-=42.;
    s.world=valley;
    let center=eye+dir*6.;
    let world=std::mem::replace(&mut s.world,CollisionMesh::new(vec![
        CollisionTri::new(center+Vec3::new(0.,-4.,-4.),center+Vec3::new(0.,0.,4.),
            center+Vec3::new(0.,4.,-4.),0,TRI_FLAG_SOLID)]));
    tick(&mut s,dir,0);
    assert!(s.hud_lock().is_none(),"opaque surface");
    s.world=world;
    tick(&mut s,dir,0);
    assert!(s.hud_lock().is_some());
    let class=s.vehicle_defs.iter().position(|d|d.id=="hornet").unwrap();
    let def=&s.vehicle_defs[class];
    let mut v=Vehicle::new(s.next_vehicle,class,&s.meta.vehicles[0],def,&s.sandbox);
    // Put the target on the *reticle* ray. The Hornet's authored following
    // camera is above and behind the seat anchor, outside the lock cone
    // of a close target aligned with the seat.
    v.rot=Vec3::ZERO;
    let track=def.seating.get(0,None).unwrap();
    let anchor=h3_sim::turret_aim::GunPose::new(&v,&def.seats[0],dir).anchor(track.anchor);
    let view=h3_sim::turret_aim::camera_position(anchor,dir,&track.camera_track.camera);
    v.pos+=eye-view;
    let mount=s.vehicles.len();
    s.vehicles.push(v);
    s.mount_seat(0,mount,0);
    assert!(s.hud_lock().is_none());
    tick(&mut s,dir,0);
    assert_eq!(s.hud_lock().unwrap().handle,s.vehicles[vi].handle);
    assert_eq!(s.vehicles[mount].weapons[0][1].as_ref().unwrap().lock_ticks,45);
    s.mount_seat(0,mount,1);
    assert!(s.hud_lock().is_none());
    assert!(s.vehicles[mount].weapons[0][1].as_ref().unwrap().lock_target.is_none());
    s.leave_seat(0);
    assert!(s.hud_lock().is_none());
}
