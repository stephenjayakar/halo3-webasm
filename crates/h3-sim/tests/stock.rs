//! Exercise original engine entry points in the actual playable simulation,
//! including the split per-map and shared packs used by the browser.
use h3_sim::{clock::DT,game::Simulation};
use std::{fs,path::Path};

const MAPS:[&str;11]=["construct","epitaph","guardian","high_ground","isolation","last_resort","narrows","sandtrap","snowbound","the_pit","valhalla"];
fn load(map:&str,mode:u32,bots:u32)->Simulation {
    let d=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read=|key:&str|fs::read(d.join(key)).unwrap();
    Simulation::from_packs(&read(&format!("{map}_collision.bin")),&read(&format!("{map}_level.json")),
        &read("sandbox_common.json"),&read("models_manifest.json"),bots,mode,83).unwrap()
}

#[test]
fn maps_variants() {
    let mut bad=0;
    for map in MAPS {
        if std::env::var("ONLY_MAP").is_ok_and(|v|v!=map){continue;}
        let mut s=load(map,10,5);
        for mode in 10..=44 {
            s.reset_match(5,mode,83);
            let m=s.stock.as_ref().unwrap();
            assert_eq!(m.spawned,0b11_1111,"spawn fallback in {map} {mode}");
            let count=m.zones().len();
            match m.frame.engine {
                1|9=>assert!(count>=2,"missing base {map} {mode}"),
                3|4|8=>assert!(count>0,"missing objective {map} {mode}"),
                10=>assert!(m.frame.players[..6].iter().any(|p|p.role==6)),
                _=>()
            }
            for _ in 0..4 {s.step(DT);}
            let m=s.stock.as_ref().unwrap();
            let out=m.rounds.last();
            if s.units.iter().any(|u| !u.alive) || s.match_over || m.frame.tick!=4 || m.spawned!=0 {
                bad+=1;
                eprintln!("bad {map} {mode} t{} phase {:?} reason {} teams {:?} scores {:?} events {:?} {:?}",m.frame.tick,out.phase(),out.end_condition,out.team_score,&out.player_score[..6],&m.frame.events[..m.frame.event_count as usize],s.units.iter().map(|u|(u.alive,u.body.pos)).collect::<Vec<_>>());
            }
            assert!(s.units.iter().all(|u|u.body.pos.z.is_finite() && u.body.pos.x.is_finite()));
            assert_eq!(m.frame.player_count,6);
        }
    }
    assert_eq!(bad,0);
}

fn step(s:&mut Simulation,buttons:u32,frames:usize){
    for _ in 0..frames {
        s.set_player_input(0.,0.,s.units[0].body.yaw,0.,buttons,0,-1,-1);
        s.step(DT);
    }
}

#[test]
fn carry(){
    use h3_sim::{game::BTN_PICKUP,physics::BTN_SWITCH_WEAPON};
    let mut s=load("guardian",10,1);
    for (mode,weapon) in [(10,"flag"),(13,"assault_bomb"),(11,"ball")] {
        s.reset_match(1,mode,83);
        s.brains[1]=None;
        step(&mut s,0,103);
        let m=s.stock.as_ref().unwrap();
        let (slot,item)=m.frame.items.iter().enumerate().find(|(_,it)|it.state!=0 && it.eligible&1!=0).unwrap_or_else(|| panic!("no item for {mode}: {:?}",m.frame.items));
        let item=*item;
        s.units[0].body.pos=item.pos;
        s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
        let old=s.units[0].primary.weapon_idx;
        step(&mut s,0,3);
        assert!(s.objective_item(0).is_none(),"automatic pickup in mode {mode}");
        step(&mut s,BTN_PICKUP,23);
        assert_eq!(s.objective_item(0).unwrap().state,2);
        assert_eq!(s.sandbox.weapons[s.units[0].primary.weapon_idx].id,weapon);
        step(&mut s,0,4);
        step(&mut s,BTN_SWITCH_WEAPON,1);
        step(&mut s,0,1);
        assert_eq!(s.stock.as_ref().unwrap().frame.items[slot].state,3);
        assert!(s.objective_item(0).is_none());
        assert_eq!(s.units[0].primary.weapon_idx,old);
    }
}

fn setup(mode:u32,n:u32)->Simulation {
    let mut s=load("guardian",mode,n);
    for b in &mut s.brains{*b=None;}
    step(&mut s,0,100);
    s
}

fn kill(s:&mut Simulation,victim:usize,attacker:usize){
    let u=&mut s.units[victim];
    u.vit.body=0.;
    u.vit.last_damage_tick=s.sim_tick;
    u.vit.last_attacker=Some(attacker);
    step(s,0,1);
    assert!(!s.units[victim].alive,"death of {victim}");
}

fn pickup(s:&mut Simulation){
    let it=*s.stock.as_ref().unwrap().frame.items.iter().find(|it|it.state!=0 && it.eligible&1!=0).unwrap();
    s.units[0].body.pos=it.pos;
    s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
    step(s,h3_sim::game::BTN_PICKUP,20);
    assert!(s.objective_item(0).is_some());
    step(s,0,1);
}

#[test]
fn captures() {
    for (mode,goal) in [(10,0),(13,1)] {
        let mut s=setup(mode,1);
        pickup(&mut s);
        let m=s.stock.as_ref().unwrap();
        let zone=m.zones().iter().find(|z|z.kind==17 && z.team==goal).unwrap();
        s.units[0].body.pos=zone.pos;
        s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
        step(&mut s,0,4);
        let m=s.stock.as_ref().unwrap();
        assert!(s.objective_item(0).is_none(),"{mode}: {:?}",m.frame.items[0]);
        assert_eq!(s.sandbox.weapons[s.units[0].primary.weapon_idx].multiplayer_type,0);
        if mode==13 {
            assert_eq!(m.frame.items[0].state,4);
            let planted=m.frame.items[0].pos;
            let away=m.zones().iter().find(|z|z.kind==17 && z.team==0).unwrap().pos;
            for u in &mut s.units{u.body.pos=away;}
            // The clock advances by whole seconds from the sentinel of -1.
            let mut elapsed=None;
            for t in 0..=510 {
                let f=&s.stock.as_ref().unwrap().frame;
                if f.events[..f.event_count as usize].iter().any(|e|e[0]==5){elapsed=Some(t);break;}
                assert_eq!(f.blast_count, 0);
                if t==490 {
                    s.units[0].body.pos=planted;
                    s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
                }
                step(&mut s,0,1);
            }
            let m=s.stock.as_ref().unwrap();
            // The source tests >= 30 after incrementing a subcounter
            // reset to -1. The seconds counter also starts at -1.
            assert_eq!(elapsed,Some((15+1)*(30+1)-3));
            let f=&m.frame;
            assert_eq!(f.blast_count,1);
            let blast=&f.bomb_blasts[0];
            assert_eq!((blast.player,blast.reporting),(-1,132));
            assert!(blast.origin.dist(planted)<1e-4);
            let effect=s.sandbox.burst_effects["assault"][0];
            let hits:Vec<_>=s.surface_hits.iter().filter(|hit|hit.effect==effect).collect();
            assert_eq!(hits.len(),1);
            assert!(hits[0].position.dist(planted)<1e-4);
            assert!(!s.units[0].alive && s.units[1].alive);
            assert_eq!(s.units[0].kills+s.units[1].kills,0);
            assert_eq!(m.frame.items[0].state,1);
            step(&mut s,0,1);
            assert_eq!(s.stock.as_ref().unwrap().frame.blast_count,0);
            assert!(!s.surface_hits.iter().any(|hit|hit.effect==effect));
        }
        assert_eq!(s.stock.as_ref().unwrap().team_scores(),[1,0],"{mode}");
    }
}

#[test]
fn defused_bomb_does_not_emit_detonation() {
    let mut s=setup(13,1);
    pickup(&mut s);
    let m=s.stock.as_ref().unwrap();
    let site=m.zones().iter().find(|z|z.kind==17 && z.team==1).unwrap().pos;
    let away=m.zones().iter().find(|z|z.kind==17 && z.team==0).unwrap().pos;
    s.units[0].body.pos=site;
    s.units[1].body.pos=away;
    step(&mut s,0,4);
    assert_eq!(s.stock.as_ref().unwrap().frame.items[0].state,4);
    s.units[0].body.pos=away;
    s.units[1].body.pos=site;
    let effect=s.sandbox.burst_effects["assault"][0];
    for _ in 0..510 {
        step(&mut s,0,1);
        assert_eq!(s.stock.as_ref().unwrap().frame.blast_count,0);
        assert!(!s.surface_hits.iter().any(|hit|hit.effect==effect));
    }
    assert_eq!(s.stock.as_ref().unwrap().team_scores(),[0,0]);
    assert!(s.units[1].alive);
}

#[test]
fn timed_objectives(){
    for mode in [11,12,35] {
        let mut s=setup(mode,1);
        if mode==11 {pickup(&mut s);}
        else {
            let m=s.stock.as_ref().unwrap();
            let zone=m.zones().iter().find(|z|z.active!=0 && z.inside&2==0).unwrap();
            s.units[0].body.pos=zone.pos;
            s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
        }
        step(&mut s,0,if mode==35 {920}else{90});
        let m=s.stock.as_ref().unwrap();
        if mode==12 {
            let (idx,_)=m.zones().iter().enumerate().find(|(_,z)|z.active!=0).unwrap();
            assert_eq!(m.frame.boundary_draw[idx],10,"local player controls hill");
        }
        if mode==35 {assert_eq!(m.team_scores()[0],1,"{:?}",m.zones());}
        else {assert!(s.units[0].score>=2,"{mode} {:?}",m.zones());}
    }
}

#[test]
fn roles(){
    for mode in [16,40] {
        let mut s=setup(mode,5);
        let m=s.stock.as_ref().unwrap();
        let zs=m.frame.players[..6].iter().position(|p| p.role==6).unwrap();
        let vict=m.frame.players[..6].iter().position(|p| p.role==0).unwrap();
        assert_eq!(s.sandbox.weapons[s.units[zs].primary.weapon_idx].id,"energy_blade");
        kill(&mut s,vict,zs);
        assert_eq!(s.units[zs].score,1);
        let ticks=(s.units[vict].respawn_timer/DT).round() as usize;
        step(&mut s,0,ticks+1);
        assert!(s.units[vict].alive);
        assert_eq!(s.units[vict].team,s.units[zs].team);
        assert_eq!(s.sandbox.weapons[s.units[vict].primary.weapon_idx].id,"energy_blade","{mode}");
        assert_eq!(s.stock.as_ref().unwrap().frame.players[vict].role,4);
    }
    let s=setup(17,5);
    let vip=&s.stock.as_ref().unwrap().frame.players[..6];
    for team in 0..2{
        assert_eq!(vip.iter().filter(|p|p.team==team && p.role==2).count(),1);
    }
    let mut s=setup(15,3);
    let jug=s.stock.as_ref().unwrap().frame.players[..4].iter().position(|p|p.role==3).unwrap();
    let other=(jug+1)%4;
    kill(&mut s,jug,other);
    step(&mut s,0,180);
    assert_eq!(s.stock.as_ref().unwrap().frame.players[other].role,3);
}

#[test]
fn rounds() {
    let mut s=setup(16,3);
    for round in 0..3 {
        let m=s.stock.as_ref().unwrap();
        assert_eq!(m.frame.round,round);
        let zs=m.frame.players[..4].iter().position(|p| p.role==6).unwrap();
        for v in 0..4{if v!=zs {kill(&mut s,v,zs);}}
        step(&mut s,0,200);
        assert_eq!(s.match_over,round==2);
        if !s.match_over {for b in &mut s.brains{*b=None;}}
    }
}

#[test]
fn original_announcer(){
    let mut s=load("guardian",10,1);
    for (mode,cue) in [(10,"capture_the_flag"),(11,"oddball"),(12,"king_of_the_hill"),(13,"assault"),(14,"territories"),(15,"juggernaut"),(16,""),(17,"")]{
        s.reset_match(1,mode,83);
        let sounds=s.audio_events.iter().map(|q|q.key.as_str()).collect::<Vec<_>>();
        if !cue.is_empty(){assert!(sounds.contains(&format!("mode_{cue}").as_str()),"{mode} {sounds:?}");}
        assert!(!sounds.contains(&"slayer"));
        assert!(s.kill_feed.iter().any(|q|q.context.is_some()),"{mode}");
    }
    s.reset_match(1,10,83);
    s.brains[1]=None;
    step(&mut s,0,100);
    pickup(&mut s);
    assert!(s.audio_events.iter().any(|a|a.key=="mode_flag_taken"),"{:?}",s.audio_events);
    assert!(s.kill_feed.iter().any(|m|m.text=="You grabbed Blue Team flag!"),"{:?}",s.kill_feed);
    step(&mut s,h3_sim::physics::BTN_SWITCH_WEAPON,1);
    assert!(s.audio_events.iter().any(|a|a.key=="mode_flag_dropped"),"{:?}",s.audio_events);

    let mut s=setup(10,1);
    s.local=1;
    let m=s.stock.as_mut().unwrap();
    let i=m.frame.items.iter().position(|it| it.state==1 && it.eligible&1!=0).unwrap();
    s.units[0].body.pos=m.frame.items[i].pos;
    m.requested[0]=i as i32;
    step(&mut s,0,1);
    assert!(s.audio_events.iter().any(|a|a.key=="mode_flag_stolen"),"{:?}",s.audio_events);
    assert!(s.kill_feed.iter().any(|m|m.text=="Your flag has been stolen!"),"{:?}",s.kill_feed);
}

fn markers(s:&mut Simulation)->Vec<serde_json::Value>{
    s.build_hud_json();
    let hud:serde_json::Value=serde_json::from_str(&s.hud_json_buf).unwrap();
    hud["navpoints"].as_array().unwrap().clone()
}
#[test]
fn navpoints() {
    let mut s=setup(10,3);
    for mode in 10..=19 {
        s.reset_match(3,mode,83);
        for b in &mut s.brains{*b=None;}
        step(&mut s,0,160);
        let pts=markers(&mut s);
        let icons=|i:i64|pts.iter().filter(|p|p["icon"]==i).count();
        let ids:std::collections::BTreeSet<_>=pts.iter().map(|p|p["id"].as_i64().unwrap()).collect();
        assert_eq!(ids.len(),pts.len(),"overlapping navpoint slots for {mode}");
        match mode {
            10=>{assert_eq!(icons(6),1);assert!(pts.iter().any(|p|p["color"]==17 && p["icon"]==6 && p["show"]==true));}
            11=>assert_eq!(icons(7),1),
            12=>assert_eq!(icons(8),1),
            13=>assert_eq!(icons(5),2),
            14=>{assert_eq!(icons(-1),1);for i in 11..16{assert_eq!(icons(i),1);}}
            15=>assert_eq!(icons(3),1),
            16=>assert_eq!(icons(-1),2),
            17=>assert_eq!(icons(9),1),
            18=>assert!(pts.is_empty()),
            19=>assert_eq!(icons(-1),1),
            _=>unreachable!(),
        }
        for p in &pts {
            assert!(p["point"].as_array().is_some_and(|xyz|xyz.len()==3 && xyz.iter().all(|v|v.is_number())));
        }
        if mode==10 {
            pickup(&mut s);
            step(&mut s,0,9);
            let held=markers(&mut s);
            assert!(!held.iter().any(|p|p["icon"]==6 && p["color"]==17),"{held:?}");
        }
    }
}

#[test]
fn infection_pickups_follow_role_and_weapon_set(){
    use h3_sim::{math::Vec3, game::{PickupKind,BTN_PICKUP},physics::BTN_DUAL_WIELD};
    let mut s=load("guardian",18,5);
    let mut drop=s.pickups.iter().find(|v|v.id=="sniper_rifle").unwrap().clone();
    drop.handle=12345;
    drop.is_dropped=true;
    drop.change_tick=None;
    drop.release_hand=0;
    for mode in [20,29,39] {
        s.reset_match(5,mode,83);
        assert!(!s.pickups.iter().any(|v|matches!(v.kind,PickupKind::Weapon(w) if s.sandbox.weapons[w].multiplayer_type==0)),"weapon set {mode}");
        if mode==39 {assert!(!s.pickups.iter().any(|v|matches!(v.kind,PickupKind::Grenade(_))));}
    }
    for mode in [16,39,40,41] {
        s.reset_match(5,mode,83);
        for b in &mut s.brains {*b=None;}
        step(&mut s,0,12);
        let mut human=None;
        for ui in 0..6 {
            let role=s.stock.as_ref().unwrap().frame.players[ui].role;
            let allowed=mode!=39 && !matches!(role,4|6);
            if allowed {human=Some(ui);}
            let u=&s.units[ui];
            let tag=format!("mode {mode} player {ui} role {role} {}",s.sandbox.weapons[u.primary.weapon_idx].id);
            assert_eq!(u.vit.resolved.unwrap().weapon_pickup_allowed(),allowed,"traits {tag}");
            drop.pos=u.body.pos+Vec3::new(0.,0.,0.31);
            s.pickups=vec![drop.clone()];
            let c=s.pickup_action_context(ui);
            assert_eq!(c.weapon_pickup(false).is_some(),allowed,"pickup {tag}: {c:?}");
            assert_eq!(s.pickup_prompts(ui).primary.is_some(),allowed,"prompt {tag}");
            assert_eq!(c.highlights_pickup(0),allowed,"highlight {tag}");
            if !allowed {
                let w=s.sandbox.weapon_idx("plasma_pistol").unwrap();
                s.pickups[0].kind=PickupKind::Weapon(w);
                s.pickups[0].id="plasma_pistol".to_string();
                assert!(s.pickup_action_context(ui).weapon_pickup(true).is_none(),"dual {tag}");
                assert!(s.pickup_prompts(ui).dual.is_none(),"dual prompt {tag}");
            }
        }
        let infected=s.stock.as_ref().unwrap().frame.players[..6].iter().position(|p|p.role==6).unwrap();
        if let Some(ui)=human {
            s.local=ui;
            drop.pos=s.units[ui].body.pos+Vec3::new(0.,0.,0.31);
            s.pickups=vec![drop.clone()];
            step(&mut s,BTN_PICKUP,12);
            assert_eq!(s.sandbox.weapons[s.units[ui].primary.weapon_idx].id,"sniper_rifle","survivor {mode}");
            step(&mut s,0,1);
        }
        s.local=infected;
        let before=s.units[infected].primary.weapon_idx;
        drop.pos=s.units[infected].body.pos+Vec3::new(0.,0.,0.31);
        s.pickups=vec![drop.clone()];
        for button in [BTN_PICKUP,0,BTN_DUAL_WIELD] {step(&mut s,button,12);}
        assert_eq!(s.units[infected].primary.weapon_idx,before,"zombie {mode}");
        assert!(s.pickups[0].active);
        s.local=0;
    }
}

#[test]
fn infection_radar_alliances_and_range() {
    use h3_sim::math::Vec3;
    let mut s=load("guardian",16,5);
    for mode in [16,39,40,41] {
        s.reset_match(5,mode,83);
        for b in &mut s.brains {*b=None;}
        step(&mut s,0,60);
        let players=&s.stock.as_ref().unwrap().frame.players[..6];
        let zombie=players.iter().position(|p|p.role==6).unwrap();
        let survivors:Vec<_>=players.iter().enumerate().filter_map(|(i,p)|(p.role==0).then_some(i)).collect();
        let base=s.units[survivors[0]].body.pos;
        let home:Vec<_>=s.units.iter().map(|u|u.body.pos).collect();
        let mut contacts=|viewer:usize,target:usize,distance:f32| {
            s.local=viewer;
            for _ in 0..18 {
                for (j,u) in s.units.iter_mut().enumerate(){
                    u.body.pos=if j==viewer {base} else if j==target {base+Vec3::new(distance,0.,0.)} else {home[j]};
                    if j!=target {u.last_fired_tick=0; u.body.vel=Vec3::ZERO; continue;}
                    u.body.vel=Vec3::ZERO;
                    u.last_fired_tick=s.sim_tick;
                }
                step(&mut s,0,1);
            }
            s.build_hud_json();
            let h:serde_json::Value=serde_json::from_str(&s.hud_json_buf).unwrap();
            let ms=&h["motion_sensor"];
            let types:Vec<_>=ms["quads"].as_array().unwrap().iter().filter(|q|q["history_layer"]==9)
                .map(|q|q["intensity"].as_u64().unwrap()).filter(|&n|n!=1).collect();
            (h["tracker_enabled"].as_bool().unwrap(),ms["range_m"].as_f64().unwrap() as i32,types)
        };
        let off=mode==41;
        assert_eq!(contacts(survivors[0],survivors[1],3.),(!off,25,if off {vec![]} else {vec![2]}),"friendly {mode}");
        assert_eq!(contacts(survivors[0],zombie,3.),(!off,25,if off {vec![]} else {vec![3]}),"hostile {mode}");
        let range=if off {75}else{25};
        let close=contacts(zombie,survivors[0],3.);
        let far=contacts(zombie,survivors[0],12.);
        assert_eq!((close.0,close.1,far.0,far.1),(true,range,true,range));
        // Enhanced mode also sees stationary enemies at their own spawns.
        let reds=|q:&Vec<u64>|q.iter().filter(|&&n|n==3).count();
        assert!(reds(&close.2)>0);
        assert_eq!(reds(&close.2),reds(&far.2)+usize::from(!off),"range {mode}");
        s.local=0;
    }
}

#[test]
fn infection_sword_equip_does_not_loop() {
    let mut s=load("guardian",16,7);
    for difficulty in [0,1] {
        s.bot_difficulty=difficulty;
        s.reset_match(7,16,83);
        // This replay used to alternate AR/sword at every put-away boundary
        // (19 weapon changes around tick 1030). Count consecutive switches,
        // allowing genuine swaps, pickups and deaths.
        let mut last=[usize::MAX;8];
        let mut recent=[0;8];
        let mut chain=[0;8];
        let mut attacks=0;
        for tick in 1..=1200 {
            s.step(DT);
            for (i,u) in s.units.iter().enumerate().skip(1) {
                if !u.alive {chain[i]=0;continue;}
                if last[i]!=u.primary.weapon_idx {
                    chain[i]=if tick-recent[i]<10 {chain[i]+1} else {1};
                    assert!(chain[i]<4,"{difficulty} player {i} cycling at {tick}");
                    recent[i]=tick;
                    last[i]=u.primary.weapon_idx;
                }
                if u.last_fired_tick==s.sim_tick {attacks+=1;}
            }
        }
        assert!(attacks>0,"{difficulty} never fired");
    }
}

#[test]
fn swat_playlist_map_items() {
    use h3_sim::game::PickupKind;
    use h3_sim::math::Vec3;
    // Independent MSB dump of halo3/hopper_map_variants/swat_*_012.mvar.
    // Counts include unchanged scenario objects as well as edited + new ones.
    for (map, carbines, other) in [
        ("construct",4,16), ("epitaph",4,9), ("guardian",4,9), ("high_ground",7,18),
        ("isolation",5,14), ("narrows",0,21), ("snowbound",5,10), ("the_pit",0,14),
    ] {
        let mut s = load(map,0,0);
        let list = |s:&Simulation| s.pickups.iter().map(|p|(p.id.clone(),p.home,p.rot,p.respawn_ticks)).collect::<Vec<_>>();
        let old = list(&s);
        for mode in [6,7] {
            s.reset_match(0,mode,83);
            let guns = s.pickups.iter().filter(|p|matches!(p.kind,PickupKind::Weapon(_))).collect::<Vec<_>>();
            assert_eq!(guns.len(),carbines,"{map} mode {mode}");
            assert!(guns.iter().all(|p|p.id=="covenant_carbine" && p.rot.len_sq().is_finite()),"{map}");
            assert_eq!(s.pickups.len(),carbines+other,"{map} mode {mode}");
            if map=="guardian" {
                for (p,[x,y,z]) in guns.iter().zip([[9.38654,-8.96850,18.28540],[1.94696,2.60780,16.75819],
                                                  [-11.22831,-19.55028,16.78748],[-7.35551,-12.03909,18.22909]]) {
                    assert!(p.home.dist(Vec3::new(x,y,z)) < 0.00015,"{:?}",p.home);
                    assert_eq!(p.respawn_ticks,60*30);
                }
            }
        }
        s.reset_match(0,0,83);
        assert_eq!(list(&s),old,"{map} leaked SWAT placements");
    }
}

#[test]
fn attrition_calls_the_respawn_action_on_score() {
    let mut s=setup(25,3);
    for (mode,goal,should_spawn) in [(25,0,true),(10,0,false),(34,1,true),(32,1,false)] {
        s.reset_match(3,mode,83);
        s.brains.fill(None);
        step(&mut s,0,100);
        pickup(&mut s);
        let pos=|s:&Simulation,team|s.stock.as_ref().unwrap().zones().iter()
            .find(|z|z.kind==17 && z.team==team).unwrap().pos;
        let away=pos(&s,1-goal);
        // Leave one member of each team dead during the score,
        // well before the ordinary respawn timer could expire.
        kill(&mut s,2,1);
        kill(&mut s,3,0);
        for u in &mut s.units[2..]{u.respawn_timer=55.;}
        s.units[1].body.pos=away;
        s.units[0].body.pos=pos(&s,goal);
        s.units[0].body.vel=h3_sim::math::Vec3::ZERO;
        for t in 0..540 {
            step(&mut s,0,1);
            if t==7 {s.units[0].body.pos=away;}
            if s.stock.as_ref().unwrap().team_scores()[0]==1 {break;}
        }
        let m=s.stock.as_ref().unwrap();
        assert_eq!(m.team_scores()[0],1,"mode {mode} {:?}",m.frame.items);
        assert_eq!(m.frame.force_spawn,if should_spawn {12}else{0},"mode {mode}");
        for u in &s.units[2..] {assert_eq!(u.respawn_timer==0.,should_spawn,"mode {mode}");}
        step(&mut s,0,1);
        for u in &s.units[2..] {assert_eq!(u.alive,should_spawn,"mode {mode}");}
    }
}

#[test]
fn carrier_death_releases_one_registered_object_and_the_personal_weapons() {
    for (mode, id) in [(10, "flag"), (11, "ball"), (13, "assault_bomb")] {
        let mut s = setup(mode, 1);
        eprintln!("testing {id}");
        step(&mut s, 0, 3);
        pickup(&mut s);
        let m = s.stock.as_ref().unwrap();
        let count = m.frame.items.iter().filter(|it| it.state != 0).count();
        let personal: Vec<_> = [&s.units[0].secondary, &s.units[0].stowed].into_iter()
            .flatten().map(|w| s.sandbox.weapons[w.weapon_idx].id.clone()).collect();
        assert!(!personal.is_empty());
        kill(&mut s, 0, 1);
        step(&mut s, 0, 1);
        let m = s.stock.as_ref().unwrap();
        assert_eq!(m.frame.items.iter().filter(|it| it.state == 3).count(), 1, "{id}");
        assert_eq!(s.pickups.iter().filter(|p| p.id == id && p.active).count(), count, "{id}");
        for w in personal {
            assert_eq!(s.pickups.iter().filter(|p| p.id == w && p.active && p.is_dropped).count(), 1, "{id} {w}");
        }
    }
}
