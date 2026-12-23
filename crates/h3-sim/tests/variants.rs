//! Verify the editor against the same split packs and reset path as the web client.
use h3_sim::{clock::DT,game::Simulation, variant_editor::Rules};
use std::{fs,path::Path};

fn read(key:&str)->Vec<u8>{
    fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets").join(key)).unwrap()
}
fn load(map:&str)->Simulation {
    Simulation::from_packs(&read(&format!("{map}_collision.bin")),&read(&format!("{map}_level.json")),
        &read("sandbox_common.json"),&read("models_manifest.json"),3,0,83).unwrap()
}
fn edit(changes:&[(u16,i32)])->Rules{
    Rules{version:1,name:"Night Shift".into(),changes:changes.to_vec()}
}

#[test]
fn custom_round_trip_every_mode(){
    let mut s=load("guardian");
    for mode in (0..=44).filter(|&i|i!=5){
        if !cfg!(reclaimer_modes) && matches!(mode, 8 | 9) { continue; }
        let original=s.sandbox.swat.original(mode).cloned();
        s.start_variant(3,mode,83,&edit(&[(2,7),(3,3),(11,20)])).unwrap();
        let v=s.sandbox.swat.edited(mode).unwrap();
        assert_eq!(v.display_name(),"Night Shift");
        assert_eq!(v.misc.round_time_limit_seconds,420);
        assert_eq!(v.misc.round_limit,3);
        assert_eq!(v.respawn.respawn_time_seconds,20);
        assert_eq!(s.time_limit_s,420.);
        assert_eq!(s.has_teams(),original.as_ref().map_or(mode==1,|o|o.teams_enabled()),"{mode}");
        if let Some(src)=&original{
            assert_eq!(v.slayer.score_to_win,src.slayer.score_to_win,"{mode}");
            assert_eq!(v.objective,src.objective,"{mode}");
        }
        for _ in 0..6 {s.step(DT);}
        assert!(!s.match_over,"{mode}");
        assert_eq!(original.as_ref(),s.sandbox.swat.original(mode));
        s.reset_match(3,mode,83);
        assert_eq!(original.as_ref(),s.sandbox.swat.for_mode(mode));
        assert!(s.sandbox.swat.custom.is_none());
    }
}

#[test]
fn every_editable_value_round_trips_through_original_parameter_setter(){
    let s=load("guardian");
    let data:serde_json::Value=serde_json::from_slice(&read("sandbox_common.json")).unwrap();
    let catalog=&data["swat"]["editor"];
    let mut all=0;
    for (key,params) in catalog["engines"].as_object().unwrap(){
        let v_mode=s.sandbox.swat.stock.iter().find(|r|r.variant.engine_type.to_string()==*key).unwrap().mode;
        for p in params.as_array().unwrap(){
            let id=p.as_u64().unwrap() as u16;
            let desc=&catalog["fields"][p.to_string()];
            let (path,bit)=desc[0].as_str().unwrap().split_once('#').map_or((desc[0].as_str().unwrap(),None),|(a,b)|(a,Some(b.parse::<u32>().unwrap())));
            let pointer=format!("/{}",path.replace('.',"/"));
            for input in desc[3].as_array().unwrap(){
                let n=input.as_i64().unwrap() as i32;
                let result=s.sandbox.swat.build_custom(v_mode,&edit(&[(id,n)]))
                    .unwrap_or_else(|why|panic!("mode {v_mode} parameter {id} {path} input {n}: {why}"));
                let v=serde_json::to_value(&result.variant).unwrap();
                let actual=v.pointer(&pointer).unwrap();
                let mut output=actual.as_i64().unwrap_or_else(||actual.as_bool().unwrap() as i64);
                if let Some(flag)=bit{output=(output>>flag)&1;}
                assert_eq!(output,n as i64,"mode {v_mode} parameter {id} {path}");
                all+=1;
            }
        }
    }
    assert!(all>3421);
    println!("{all} permitted writes verified across all game types");
}

#[test]
fn rules_change_live_spawn_loadout_and_scoring(){
    let mut s=load("valhalla");
    let rules=edit(&[(0,1),(2,15),(3,2),(39,0),(44,0),(47,1),(52,12),(53,17),(54,2),
        (56,2),(57,2),(61,1),(67,11),(68,1),(136,3),(137,5)]);
    s.start_variant(3,18,101,&rules).unwrap();
    assert!(s.has_teams());
    assert_eq!(s.score_to_win,3);
    assert_eq!(s.time_limit_s,900.);
    let v=s.sandbox.swat.for_mode(18).unwrap();
    assert!(!v.social.friendly_fire);
    assert_eq!(v.map_override.weapon_set_name,"no_weapons");
    assert_eq!(v.map_override.vehicle_set_name,"no_vehicles");
    assert!(!v.map_override.weapon_remaps.is_empty());
    assert_eq!(v.slayer.kill_points,5);
    for _ in 0..5{s.step(DT);}
    for u in &s.units{
        assert_eq!(s.sandbox.weapons[u.primary.weapon_idx].id,"sniper_rifle");
        assert!(u.secondary.is_none());
        assert!(!u.vit.has_shields());
        assert!(u.vit.resolved.unwrap().infinite_ammo());
        assert!(!u.vit.resolved.unwrap().weapon_pickup_allowed());
    }
    s.reset_match(3,18,101);
    assert!(!s.has_teams());
    assert_eq!(s.score_to_win,25);
    assert!(s.units[0].vit.has_shields());
}

#[test]
fn packed_fields_and_rejection_are_atomic(){
    let mut s=load("guardian");
    let rules=edit(&[(410,1),(411,0),(412,1)]);
    s.start_variant(3,17,83,&rules).unwrap();
    let v=s.sandbox.swat.for_mode(17).unwrap().objective.as_ref().unwrap();
    assert_eq!(v.options[0]&7,5);
    assert!(!v.symmetric);
    let saved=s.sandbox.swat.custom.clone();
    for (k,values) in [(17,vec![(136,25)]),(17,vec![(410,1),(410,0)]),(17,vec![(411,1),(410,0)]),
        (5,vec![]),(8,vec![(52,6)]),(9,vec![(137,5)]),(99,vec![]),(0,vec![(2,1000)]),(0,vec![(512,3)])]{
        assert!(s.start_variant(3,k,83,&edit(&values)).is_err());
        assert_eq!(s.sandbox.swat.custom,saved);
        assert_eq!(s.mode,17);
    }
}

#[test]
fn preset_inventory_survives_unrelated_edits() {
    let mut s = load("guardian");
    let gear = |s:&Simulation| s.units.iter().map(|u| (u.primary.weapon_idx,
        u.secondary.as_ref().map(|w| w.weapon_idx),u.grenades,u.equipment)).collect::<Vec<_>>();
    for mode in [3,4] {
        s.reset_match(3,mode,413);
        let original = gear(&s);
        s.start_variant(3,mode,413,&edit(&[(2,7)])).unwrap();
        assert_eq!(gear(&s), original,"mode {mode}");
        s.start_variant(3,mode,413,&edit(&[(2,7),(52,12)])).unwrap();
        for (edited,base) in gear(&s).iter().zip(&original) {
            assert_eq!(edited.0,s.sandbox.weapon_idx("sniper_rifle").unwrap());
            assert_eq!((edited.1,edited.2,edited.3),(base.1,base.2,base.3));
        }
        s.start_variant(3,mode,413,&edit(&[(53,17),(54,2)])).unwrap();
        for (edited,base) in gear(&s).iter().zip(&original) {
            assert_eq!(*edited,(base.0,None,[0;4],base.3));
        }
    }
}

#[test]
fn friendly_fire_uses_the_variant_on_real_teammate_hits() {
    let mut s=load("valhalla");
    for (mode,ff) in [(1,1),(19,0),(1,0),(19,1),(18,0),(18,1)] {
        s.start_variant(3,mode,947,&edit(&[(0,1),(39,ff)])).unwrap();
        s.brains.fill(None);
        let teammate=s.units.iter().position(|u|u.id!=0&&u.team==s.units[0].team).unwrap();
        let pos=s.units[0].body.pos;
        let yaw=s.units[0].body.yaw;
        let target=pos+h3_sim::math::Vec3::new(yaw.cos(),yaw.sin(),0.)*0.94;
        s.units[teammate].body.pos=target;
        s.units[teammate].body.prev_pos=target;
        for _ in 0..8{
            s.set_player_input(0.,0.,yaw,-0.1,1,0,-1,-1);
            s.step(DT);
        }
        assert!(s.units[0].fire_seq>0);
        assert_eq!(s.units[teammate].vit.shield<1.,ff!=0,"{mode} {ff}");
    }
}

#[test]
fn leader_traits_follow_compound_rank() {
    let mut s=load("guardian");
    s.start_variant(3,18,413,&edit(&[(160,2)])).unwrap();
    s.brains.fill(None);
    for winner in [1,0] {
        s.units[winner].score+=2-winner as i32;
        for _ in 0..3{s.step(DT);}
        let table=s.stock.as_ref().unwrap().rounds.last();
        assert_eq!(table.player_place(winner),Some(0));
        for (i,u) in s.units.iter().enumerate(){
            assert_eq!(u.vit.resolved.unwrap().infinite_ammo(),i==winner,"slot {i} leader {winner}");
        }
    }
}

#[test]
fn lethal_shot_reaches_the_slayer_scorer_once() {
    let mut s=load("valhalla");
    for (pitch,bonus) in [(0.,5),(-0.25,0)] {
        s.start_variant(1,18,947,&edit(&[(47,1),(52,12),(143,2),(145,5),(149,1)])).unwrap();
        s.brains.fill(None);
        s.units[0].spree=4;
        let pos=s.units[0].body.pos;
        let yaw=s.units[0].body.yaw;
        let target=pos+h3_sim::math::Vec3::new(yaw.cos(),yaw.sin(),0.)*1.2;
        s.units[1].body.pos=target;
        s.units[1].body.prev_pos=target;
        for _ in 0..8 {
            s.set_player_input(0.,0.,yaw,pitch,1,0,-1,-1);
            s.step(DT);
        }
        assert_eq!(s.units[0].kills,1,"pitch {pitch}");
        assert_eq!(s.units[0].spree,5);
        assert_eq!(s.units[0].score,1+2+1+bonus,"pitch {pitch}, report {:?}",s.units[1].vit.death_reporting);
    }
}

#[test]
fn slayer_uses_native_damage_categories_and_pre_death_standings() {
    use h3_sim::match_rounds::{RoundInput,PlayerSnapshot};
    let mut s=load("guardian");
    let rules=edit(&[(142,2),(143,3),(144,4),(145,5),(146,6),(147,7),(148,8)]);
    for mode in [18,19] {
        s.start_variant(3,mode,89,&rules).unwrap();
        s.brains.fill(None);
        for _ in 0..3{s.step(DT);}
        let make_input=|s:&Simulation| {
            let mut input=RoundInput{tick:s.sim_tick as i32,..Default::default()};
            for u in &s.units{input.players[u.id]=PlayerSnapshot::active(u.team,u.alive,false,u.score);}
            input
        };
        let victim=s.units.iter().position(|u|u.id!=0&&(mode==18||u.team!=s.units[0].team)).unwrap();
        let score=|s:&Simulation,input:&RoundInput,report:[u8;2]| {
            let m=s.stock.as_ref().unwrap();
            let flags=m.rounds.kill_flags(input,Some(0),victim,false,report);
            s.sandbox.swat.for_mode(mode).unwrap().score_kill(true,false,false,false,flags,1).killer_score
        };
        let input=make_input(&s);
        for (report,bonus) in [([3,0],6),([3,2],4),([11,1],5),([28,2],7),([2,0],8),([16,0],0)]{
            assert_eq!(score(&s,&input,report),1+bonus,"mode {mode}, report {report:?}");
        }
        s.units[victim].score=5;
        for _ in 0..3{s.step(DT);}
        let mut input=make_input(&s);
        assert_eq!(score(&s,&input,[11,1]),1+5+2);
        for i in 0..4{if i!=victim&&i!=0{input.players[i].alive=0;}}
        assert_eq!(score(&s,&input,[11,1]),1+5+2+3);
    }
}
