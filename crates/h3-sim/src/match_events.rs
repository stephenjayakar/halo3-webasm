//! Multiplayer HUD and audio. The C++ engine picks the audience-specific
//! row, then the browser adapter expands UTF-8 text and queues its exact cue.
use crate::{game::{AudioEvent, Simulation}, objectives::Frame};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Pack {
    #[serde(default)]
    pub(crate) nav: [f32;3],
    teams: Vec<String>,
    tables: BTreeMap<i32, Table>,
}
#[derive(Clone, Debug, Deserialize)]
struct Table {
    filters: Vec<[i32;4]>,
    responses: Vec<Response>,
}
#[derive(Clone, Debug, Deserialize)]
struct Response { context: i32, text: String, sound: String }

extern "C" {
    fn h3_match_event_response(viewer:i32,team:i32,ev:*const [i32;6],rows:*const [i32;4],count:i32)->i32;
}

impl Table {
    fn select(&self,viewer:usize,team:i32,ev:[i32;6])->Option<&Response> {
        let index=unsafe{h3_match_event_response(viewer as i32,team,&ev,
            self.filters.as_ptr(),self.filters.len() as i32)};
        self.responses.get(index as usize)
    }
}

pub fn flavor_medal(code: i32) -> Option<(&'static str, &'static str)> {
    match code {
        25 => Some(("medal_juggernaut_5", "JUGGERNAUT SPREE")),
        26 => Some(("medal_juggernaut_10", "UNSTOPPABLE")),
        27 => Some(("medal_zombie_5", "INFECTION SPREE")),
        28 => Some(("medal_zombie_10", "MMMM BRAINS")),
        29 => Some(("medal_survivor_5", "ZOMBIE KILLING SPREE")),
        30 => Some(("medal_survivor_10", "HELL'S JANITOR")),
        31 => Some(("medal_survivor_15", "IS QUISNAM PROTERO DAMNO")),
        32 => Some(("medal_koth_5", "HAIL TO THE KING")),
        46 => Some(("medal_assault_bomb_planted", "BOMB PLANTED")),
        47 => Some(("medal_assault_player_kill_carrier", "KILLED BOMB CARRIER")),
        48 => Some(("medal_vip_player_kill_vip", "KILLED VIP")),
        49 => Some(("medal_juggernaut_player_kill_juggernaut", "KILLED JUGGERNAUT")),
        50 => Some(("medal_oddball_carrier_kill_player", "ODDBALL KILL")),
        51 => Some(("medal_ctf_flag_captured", "FLAG SCORE")),
        52 => Some(("medal_ctf_flag_player_kill_carrier", "KILLED FLAG CARRIER")),
        53 => Some(("medal_ctf_flag_carrier_kill_player", "FLAG KILL")),
        54 => Some(("medal_infection_survive", "LAST MAN STANDING")),
        _ => None,
    }
}

impl Simulation {
    pub(crate) fn emit_objective_events(&mut self,f:&Frame) {
        // game_engine_simulation.cpp::e_game_engine_event_response_category.
        let category=match f.engine {1=>3,3=>4,4=>6,6=>7,7=>8,8=>9,9=>10,10=>11,_=>return};
        let team=f.players[self.local].team;
        let mut notices=Vec::new();
        let mut send=|kind:i32,event,cp,ep,ct,et,datum:i32| {
            let Some(table)=self.sandbox.match_events.tables.get(&kind) else{return};
            let Some(r)=table.select(self.local,team,[kind,event,cp,ep,ct,et]) else{return};
            let name=|id:i32| self.units.get(id as usize).map_or("",|u|u.name.as_str());
            let team_name=|id:i32| self.sandbox.match_events.teams.get(id as usize).map_or("",|s|s.as_str());
            // game_engine_display.cpp::build_multiplayer_string and
            // game_engine_territories.cpp::parse_multiplayer_string_token.
            let mut message=String::new();
            let mut tail=r.text.as_str();
            while let Some(i)=tail.find('#') {
                message.push_str(&tail[..i]);
                tail=&tail[i+1..];
                let size=tail.bytes().take_while(|v|v.is_ascii_alphabetic()||*v==b'_').count();
                match &tail[..size] {
                    "cause_player"=>message.push_str(name(cp)),
                    "effect_player"=>message.push_str(name(ep)),
                    "cause_team"=>message.push_str(team_name(ct)),
                    "effect_team"=>message.push_str(team_name(et)),
                    "territory_number" if datum>=0=>message.push_str(&(datum+1).to_string()),
                    _=>{}
                }
                tail=&tail[size..];
            }
            message.push_str(tail);
            notices.push((message,r.context,r.sound.clone()));
        };
        // emit_game_start_event has a common, untargeted code of zero.
        // Some controllers send it during initialize, others at activation.
        // Submit it once per match for this machine's active screen.
        if f.initialize!=0 && f.round==0 {send(category,0,-1,-1,-1,-1,-1);}
        let mut flavor_medals: Vec<(&'static str, &'static str)> = Vec::new();
        for i in 0..f.event_count as usize {
            let [kind,ct,et,data]=f.event_detail[i];
            let [code,cp,ep,_]=f.events[i];
            if kind==1 {
                if cp==self.local as i32 {
                    if let Some(m)=flavor_medal(code) {flavor_medals.push(m);}
                }
            } else if kind>0 && code!=0 {send(kind,code,cp,ep,ct,et,data);}
        }
        for (id,label) in flavor_medals {
            self.push_medal(id,label);
            self.audio_events.push(AudioEvent{source_id:None,key:id.to_string(),pos:None,gain:0.9});
        }
        for (text,context,sound) in notices {
            if !text.is_empty(){
                self.push_kill_feed(text,String::new(),String::new(),String::new());
                if let Some(last)=self.kill_feed.last_mut(){last.context=Some(context);}
            }
            if !sound.is_empty(){
                self.audio_events.push(AudioEvent{source_id:None,key:sound,pos:None,gain:1.});
            }
        }
    }
}
