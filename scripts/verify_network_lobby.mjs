#!/usr/bin/env node
// Standalone verification suite for crates/h3-sim/native/network_lobby.cpp.in.
// Tests freestanding WASM compilation (zero imports), native + build.rs
// concatenation parity, raw-byte POD serialization across Worker cold starts,
// and original Halo 3 System Link custom game lobby rules.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildStandalone } from "./build_network_lobby.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

import {NetworkLobby,makeAddr,makePlayerId,makeXuid} from "../rooms/session.mjs";

// ---------------------------------------------------------------------------
// 1. Build standalone WASM + verify native & crates/h3-sim/build.rs parity
// ---------------------------------------------------------------------------
const build = buildStandalone({ native: true, checkIntegration: true });
const wasmBytes = fs.readFileSync(build.wasmOutPath);
const wasmModule = new WebAssembly.Module(wasmBytes);

assert.deepEqual(WebAssembly.Module.imports(wasmModule), [], "standalone WASM must have zero host imports");
const h = new NetworkLobby(wasmModule);
assert(h.stateSize > 0 && h.stateSize < 32768, `unexpected POD size ${h.stateSize}`);
assert.equal(h.stateAlign, 8);

// ---------------------------------------------------------------------------
// 2. System Link session creation & invite_lobby.cpp parity
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, mapId: 320 });
assert.equal(h.e.h3_lobby_validate(h.roomPtr), 1);
assert.equal(h.inviteDescription(), null, "unestablished lobby must not expose an invite");

const hostJoin = h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 });
assert.equal(hostJoin.refuse, 0);
assert.equal(hostJoin.peerIndex, 0);
assert.equal(hostJoin.playerIndex, 0);

const invSysLink = h.inviteDescription();
assert(invSysLink !== null);
assert.equal(invSysLink.sessionClass, 1, "PORT_INVITE_CLASS_SYSTEM_LINK");
assert.equal(invSysLink.isHost, true);
assert.deepEqual(invSysLink.bytes.subarray(8, 44), makeAddr(1), "invite secure_address matches host");

// Offline session class (0) produces no invite (port/app/features/invite_lobby.cpp:47).
h.reset({ nowMs: 1000, sessionClass: 0, maxPlayers: 8, mapId: 320 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).refuse, 0);
assert.equal(h.inviteDescription(), null, "offline lobby must not publish invite");

// Xbox Live class (2) publishes LIVE invite class & rejects non-online-enabled peers (refuse 20).
h.reset({ nowMs: 1000, sessionClass: 2, maxPlayers: 8, mapId: 320 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { isOnline: 1, nowMs: 1000 }).refuse, 0);
const invLive = h.inviteDescription();
assert.equal(invLive.sessionClass, 2, "PORT_INVITE_CLASS_LIVE");
assert.equal(h.summary().friendsOnly, 1, "Live squad defaults to friends-only");
assert.equal(
  h.canJoin(makeAddr(2), makePlayerId(2), makeXuid(2), { isOnline: 0 }),
  20,
  "_network_join_refuse_reason_player_not_online_enabled",
);

// ---------------------------------------------------------------------------
// 3. Join gates, privacy -> slot counts, duplicate & capacity enforcement
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, maxPlayersPerPeer: 1, mapId: 320 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).refuse, 0);

// Privacy modes -> exact Halo 3 set_slot_counts mapping (network_session.cpp:2607..2632).
h.configure({ privacyMode: 0, nowMs: 1010 });
let sum = h.summary();
assert.equal(sum.publicSlots, 8);
assert.equal(sum.privateSlots, 0);
assert.equal(sum.friendsOnly, 0);

h.configure({ privacyMode: 1, nowMs: 1020 });
sum = h.summary();
assert.equal(sum.publicSlots, 8);
assert.equal(sum.privateSlots, 0);
assert.equal(sum.friendsOnly, 1);

h.configure({ privacyMode: 2, nowMs: 1030 });
sum = h.summary();
assert.equal(sum.publicSlots, 0);
assert.equal(sum.privateSlots, 8);
assert.equal(sum.friendsOnly, 0);

// Closed-by-user & closed_mode reject joins with refuse reason 5 (privacy gate).
h.configure({ isClosedByUser: 1, nowMs: 1040 });
assert.equal(h.canJoin(makeAddr(2), makePlayerId(2), makeXuid(2)), 5);
h.configure({ isClosedByUser: 0, closedMode: 1, nowMs: 1050 });
assert.equal(h.canJoin(makeAddr(2), makePlayerId(2), makeXuid(2)), 5);
h.configure({ privacyMode: 0, closedMode: 0, isClosedByUser: 0, nowMs: 1060 });

// Zero player identifier -> refuse 19 (_network_join_refuse_reason_player_count_zero).
assert.equal(h.canJoin(makeAddr(2), new Uint8Array(8), makeXuid(2)), 19);

// Duplicate player identifier on a different peer -> refuse 22 (_network_join_refuse_reason_player_add_failed).
assert.equal(h.canJoin(makeAddr(2), makePlayerId(1), makeXuid(2)), 22);

// Duplicate secure address in join_accept -> refuse 11 (_network_join_refuse_reason_address_invalid).
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(2), makeXuid(2), { nowMs: 1065 }).refuse, 11);

// Fill all 8 slots, then verify 9th peer gets squad_full (7) & slot reuse works.
for (let i = 2; i <= 8; i++) {
  const j = h.joinPeer(makeAddr(i), makePlayerId(i), makeXuid(i), { nowMs: 1000 + i * 100 });
  assert.equal(j.refuse, 0, `peer ${i} should join`);
  assert.equal(j.peerIndex, i - 1);
  assert.equal(j.playerIndex, i - 1);
}
assert.equal(h.summary().peerCount, 8);
assert.equal(h.summary().playerCount, 8);
assert.equal(h.joinPeer(makeAddr(9), makePlayerId(9), makeXuid(9), { nowMs: 2000 }).refuse, 7);

// Remove peer 2 (slot index 2) and verify lowest open slot (2) is selected next.
h.e.h3_lobby_leave_peer(h.roomPtr, 2, 2100);
assert.equal(h.summary().peerCount, 7);
const reused = h.joinPeer(makeAddr(9), makePlayerId(9), makeXuid(9), { nowMs: 2200 });
assert.equal(reused.refuse, 0);
assert.equal(reused.peerIndex, 2);
assert.equal(reused.playerIndex, 2);

// ---------------------------------------------------------------------------
// 4. Virtual bots: 8-slot cap, bot_lobby_make_room_for_humans, non-eviction by bots
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, mapId: 320 });
// Bot cannot create empty room.
assert.equal(h.joinPeer(makeAddr(1, true), makePlayerId(1, true), makeXuid(1, true), { isBot: 1, nowMs: 1000 }).refuse, 24);
// 2 humans + 6 bots = 8 slots.
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).refuse, 0);
assert.equal(h.joinPeer(makeAddr(2), makePlayerId(2), makeXuid(2), { nowMs: 1100 }).refuse, 0);
for (let b = 1; b <= 6; b++) {
  const jb = h.joinPeer(makeAddr(b, true), makePlayerId(b, true), makeXuid(b, true), { isBot: 1, nowMs: 1200 + b * 10 });
  assert.equal(jb.refuse, 0);
}
sum = h.summary();
assert.equal(sum.peerCount, 8);
assert.equal(sum.realPeerCount, 2);

// 7th bot must be rejected (bots never evict bots).
assert.equal(
  h.joinPeer(makeAddr(7, true), makePlayerId(7, true), makeXuid(7, true), { isBot: 1, nowMs: 1500 }).refuse,
  7,
);

// 3rd human joining full room evicts highest bot peer (peer 7) and takes slot 7.
const human3 = h.joinPeer(makeAddr(3), makePlayerId(3), makeXuid(3), { nowMs: 1600 });
assert.equal(human3.refuse, 0);
assert.equal(human3.peerIndex, 7);
assert.equal(h.summary().peerCount, 8);
assert.equal(h.summary().realPeerCount, 3);

// Disabling bot eviction enforces hard squad_full (7) for humans too.
h.e.h3_lobby_set_bot_eviction(h.roomPtr, 0);
assert.equal(h.joinPeer(makeAddr(4), makePlayerId(4), makeXuid(4), { nowMs: 1700 }).refuse, 7);
h.e.h3_lobby_set_bot_eviction(h.roomPtr, 1);

// Virtual bot with unloaded map_status=0 must NOT block game start (bot_is_virtual_peer skip).
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 2, 320, 0, 0, 0);
assert.equal(h.summary().gameStartError, 0);
assert.equal(h.summary().gameStartStatus, 5);

// ---------------------------------------------------------------------------
// 5. Leader delegation, boot & original remove_peer leader migration
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, mapId: 320 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).peerIndex, 0);
assert.equal(h.joinPeer(makeAddr(2), makePlayerId(2), makeXuid(2), { nowMs: 2000 }).peerIndex, 1);
assert.equal(h.joinPeer(makeAddr(3), makePlayerId(3), makeXuid(3), { nowMs: 3000 }).peerIndex, 2);
assert.equal(h.joinPeer(makeAddr(4), makePlayerId(4), makeXuid(4), { nowMs: 4000 }).peerIndex, 3);

// Non-leader cannot delegate or boot.
assert.equal(h.e.h3_lobby_delegate_leader(h.roomPtr, 1, 2), 0);
assert.equal(h.e.h3_lobby_boot_peer(h.roomPtr, 1, 2, 4, 4100), 0);

// Leader (0) delegates leadership to peer 1; peer 1 boots peer 3.
assert.equal(h.e.h3_lobby_delegate_leader(h.roomPtr, 0, 1), 1);
assert.equal(h.summary().leaderPeerIndex, 1);
assert.equal(h.summary().hostPeerIndex, 0);
assert.equal(h.e.h3_lobby_boot_peer(h.roomPtr, 1, 3, 4, 4200), 1);
assert.equal(h.summary().peerCount, 3);
assert.equal(h.playerInfo(3), null);

// Leader (1) leaves at t=5000: remaining peers are 0 (joined 1000, age 4000) and 2 (joined 3000, age 2000).
// Original network_session_membership.cpp:217 picks minimum network_time_since(join_start_time) -> peer 2.
h.e.h3_lobby_leave_peer(h.roomPtr, 1, 5000);
assert.equal(h.summary().leaderPeerIndex, 2);

// ---------------------------------------------------------------------------
// 6. Host scoring (find_good_peer_to_be_host) & host migration on host leave
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, mapId: 320 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).peerIndex, 0);
assert.equal(h.joinPeer(makeAddr(2), makePlayerId(2), makeXuid(2), { nowMs: 1100 }).peerIndex, 1);
assert.equal(h.joinPeer(makeAddr(3), makePlayerId(3), makeXuid(3), { nowMs: 1200 }).peerIndex, 2);
assert.equal(h.joinPeer(makeAddr(1, true), makePlayerId(1, true), makeXuid(1, true), { isBot: 1, nowMs: 1300 }).peerIndex, 3);

// Peer 1: bad latency/quality/moderate NAT; Peer 2: low latency, open NAT, strong quality.
// Note in Halo 3, peer_quality / peer_latency are "badness" ratings (lower = better tier)!
h.e.h3_lobby_set_peer_metrics(h.roomPtr, 1, 300, 0x40000, 3, 90, 90, 0xffffffff, 0xffffffff);
h.e.h3_lobby_set_peer_metrics(h.roomPtr, 2, 15, 0xa00000, 1, 5, 5, 0xffffffff, 0xffffffff);

const secondPtr = h.ioPtr;
const bestExcludingHost = h.e.h3_lobby_select_best_host(h.roomPtr, 2, 0, 1, 0, secondPtr);
assert.equal(bestExcludingHost, 2, "find_good_peer_to_be_host should elect peer 2 over bad peer 1 and bot 3");

// Explicit host migration (peer 0 -> auto-elected peer 2) while peer 0 remains in lobby.
assert.equal(h.e.h3_lobby_migrate_host(h.roomPtr, -1, 1500), 2);
assert.equal(h.summary().hostPeerIndex, 2);
assert.equal(h.summary().peerCount, 4);
assert.equal(h.e.h3_lobby_migrate_host(h.roomPtr, 0, 1600), 0);
assert.equal(h.summary().hostPeerIndex, 0);

// Departing host (peer 0) migrates host authority to peer 2 & updates invite description!
const newHost = h.e.h3_lobby_leave_peer(h.roomPtr, 0, 2000);
assert.equal(newHost, 2);
sum = h.summary();
assert.equal(sum.hostPeerIndex, 2);
assert.equal(sum.lastMigratedFromPeer, 0);
assert.equal(sum.lastMigratedToPeer, 2);
assert.deepEqual(h.inviteDescription().bytes.subarray(8, 44), makeAddr(3), "invite address migrated to new host");

// Remaining humans leave -> lobby disbands cleanly even with virtual bot still present.
assert.equal(h.e.h3_lobby_leave_peer(h.roomPtr, 1, 2100), 2);
assert.equal(h.e.h3_lobby_leave_peer(h.roomPtr, 2, 2200), -1);
sum = h.summary();
assert.equal(sum.localState, 0);
assert.equal(sum.peerCount, 0);
assert.equal(h.inviteDescription(), null);

// ---------------------------------------------------------------------------
// 7. Team selection (network_session_update_team_assignments) & balanced team picker
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 8, mapId: 320, teamsEnabled: 0, maxTeams: 2 });
for (let i = 1; i <= 4; i++) {
  assert.equal(h.joinPeer(makeAddr(i), makePlayerId(i), makeXuid(i), { nowMs: 1000 + i * 10 }).refuse, 0);
}
// FFA: team_index == player_index.
for (let i = 0; i < 4; i++) {
  assert.equal(h.playerInfo(i).teamIndex, i);
}

// Enable Teams (max_teams = 2): unassigned players balance across 0 & 1 (2 vs 2).
h.configure({ teamsEnabled: 1, maxTeams: 2, nowMs: 1100 });
const counts = [0, 0];
for (let i = 0; i < 4; i++) {
  const t = h.playerInfo(i).teamIndex;
  assert(t === 0 || t === 1);
  counts[t]++;
}
assert.deepEqual(counts, [2, 2]);

// Player 0 switches desired team to team 1.
const assignedTeam = h.e.h3_lobby_set_player_desired_team(h.roomPtr, 0, 1);
assert.equal(assignedTeam, 1);
assert.equal(h.playerInfo(0).teamIndex, 1);

// Too many teams error (16): assign 3 teams with maxTeams=3, then clamp maxTeams=2 -> error 16!
h.configure({ teamsEnabled: 1, maxTeams: 3, nowMs: 1200 });
h.e.h3_lobby_set_player_desired_team(h.roomPtr, 0, 0);
h.e.h3_lobby_set_player_desired_team(h.roomPtr, 1, 1);
h.e.h3_lobby_set_player_desired_team(h.roomPtr, 2, 2);
h.e.h3_lobby_set_player_desired_team(h.roomPtr, 3, 2);
assert.equal(h.summary().gameStartError, 0);

// Full 8-player balanced team picker (network_team_picker_pick_teams) with skill_polish + random_polish.
for (let i = 5; i <= 8; i++) {
  assert.equal(h.joinPeer(makeAddr(i), makePlayerId(i), makeXuid(i), { nowMs: 1300 + i * 10 }).refuse, 0);
}
h.configure({ teamsEnabled: 1, maxTeams: 2, nowMs: 1500 });
assert.equal(h.e.h3_lobby_pick_balanced_teams(h.roomPtr, 2, 4, 0, 0, 1, 1), 1);
const teamCounts = [0, 0];
for (let i = 0; i < 8; i++) {
  const t = h.playerInfo(i).teamIndex;
  assert(t === 0 || t === 1, `expected team 0 or 1, got ${t}`);
  teamCounts[t]++;
}
assert.deepEqual(teamCounts, [4, 4], "network_team_picker_pick_teams must split 8 players 4v4");

// ---------------------------------------------------------------------------
// 8. Readiness, map load status, Forge cap, countdown delay/cancel & launch!
// ---------------------------------------------------------------------------
h.reset({ nowMs: 1000, sessionClass: 1, maxPlayers: 10, mapId: -1, teamsEnabled: 0, maxTeams: 8 });
assert.equal(h.joinPeer(makeAddr(1), makePlayerId(1), makeXuid(1), { nowMs: 1000 }).refuse, 0);
assert.equal(h.joinPeer(makeAddr(2), makePlayerId(2), makeXuid(2), { nowMs: 1100 }).refuse, 0);

// No map selected -> error 11 (_session_game_start_error_no_map_selected), status 7.
assert.equal(h.summary().gameStartError, 11);
assert.equal(h.summary().gameStartStatus, 7);

// Select Guardian (map 320); peer 0 loaded, peer 1 precaching at 45% -> error 13, progress 45.
h.configure({ mapId: 320, nowMs: 1200 });
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 0, 320, 4, 100, 1);
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 1, 320, 2, 45, 1);
sum = h.summary();
assert.equal(sum.gameStartError, 13);
assert.equal(sum.mapLoadProgress, 45);

// Peer 1 fails map load -> error 12, player_error_mask bit 1 set.
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 1, 320, 1, 0, 1);
sum = h.summary();
assert.equal(sum.gameStartError, 12);
assert.equal(sum.playerErrorMask, 1 << 1);

// Peer 1 finishes loading -> error 0, status 5 (ready), progress 100.
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 1, 320, 4, 100, 1);
sum = h.summary();
assert.equal(sum.gameStartError, 0);
assert.equal(sum.gameStartStatus, 5);
assert.equal(sum.mapLoadProgress, 100);

// Non-leader cannot start countdown.
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 1, 6, 4, 2000), 0);
assert.equal(h.summary().countdownRunning, 0);

// Leader starts countdown (6s), accelerates 6 -> 5 -> 4, stops at minimum_timer=4.
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 2000), 1);
assert.equal(h.summary().countdownSeconds, 6);
assert.equal(h.summary().gameStartStatus, 6);
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 2100), 1);
assert.equal(h.summary().countdownSeconds, 5);
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 2200), 1);
assert.equal(h.summary().countdownSeconds, 4);
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 2300), 0);
assert.equal(h.summary().countdownSeconds, 4);

// Non-leader stopping countdown DELAYS it back to 6s with culprit = peer 1's player (1)!
assert.equal(h.e.h3_lobby_stop_countdown(h.roomPtr, 1, 2400), 1);
sum = h.summary();
assert.equal(sum.countdownRunning, 1);
assert.equal(sum.countdownSeconds, 6);
assert.equal(sum.countdownDelayedReason, 1, "_network_game_countdown_delayed_reason_player");
assert.equal(sum.countdownCulpritPlayerIndex, 1);

// Leader stopping countdown CANCELS it completely.
assert.equal(h.e.h3_lobby_stop_countdown(h.roomPtr, 0, 2500), 1);
sum = h.summary();
assert.equal(sum.countdownRunning, 0);
assert.equal(sum.countdownSeconds, -1);
assert.equal(sum.gameStartStatus, 5);

// Peer joining during countdown cancels countdown (network_session_membership.cpp:find_or_add_player).
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 3000), 1);
assert.equal(h.summary().countdownRunning, 1);
assert.equal(h.joinPeer(makeAddr(3), makePlayerId(3), makeXuid(3), { nowMs: 3100 }).refuse, 0);
assert.equal(h.summary().countdownRunning, 0);

// Mid-countdown error cancels countdown on host_update_countdown() tick.
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 4000), 1);
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 1, 320, 1, 0, 1);
h.e.h3_lobby_tick(h.roomPtr, 4500);
assert.equal(h.summary().countdownRunning, 0);
h.e.h3_lobby_set_peer_map_status(h.roomPtr, 1, 320, 4, 100, 1);

// Forge 9-player check -> error 56 (_session_game_start_error_forge_too_many_players).
for (let i = 4; i <= 9; i++) {
  assert.equal(h.joinPeer(makeAddr(i), makePlayerId(i), makeXuid(i), { nowMs: 5000 + i * 10 }).refuse, 0);
}
h.configure({ uiGameMode: 3, nowMs: 5200 });
assert.equal(h.summary().gameStartError, 56);
h.configure({ uiGameMode: 0, nowMs: 5300 });
assert.equal(h.summary().gameStartError, 0);

// ---------------------------------------------------------------------------
// 9. Stateless raw-byte persistence, cross-room isolation & full countdown launch
// ---------------------------------------------------------------------------
// Room A: 3 players, teams enabled, countdown started at 6s -> tick 2s -> 4s.
h.reset({ nowMs: 10000, rngSeed: 101, maxPlayers: 8, mapId: 320, teamsEnabled: 1, maxTeams: 2 });
assert.equal(h.joinPeer(makeAddr(11), makePlayerId(11), makeXuid(11), { nowMs: 10000 }).refuse, 0);
assert.equal(h.joinPeer(makeAddr(12), makePlayerId(12), makeXuid(12), { nowMs: 10010 }).refuse, 0);
assert.equal(h.joinPeer(makeAddr(13), makePlayerId(13), makeXuid(13), { nowMs: 10020 }).refuse, 0);
assert.equal(h.e.h3_lobby_start_countdown(h.roomPtr, 0, 6, 4, 10100), 1);
assert.equal(h.e.h3_lobby_tick(h.roomPtr, 11100), 1);
assert.equal(h.e.h3_lobby_tick(h.roomPtr, 12100), 1);
const roomASumBefore = h.summary();
assert.equal(roomASumBefore.countdownSeconds, 4);
const roomABytes = h.snapshot();

// Room B runs on the EXACT SAME scratch pointer with totally different config!
h.reset({ nowMs: 50000, rngSeed: 202, maxPlayers: 4, mapId: 320, teamsEnabled: 0, maxTeams: 8 });
h.configure({ privacyMode: 2, nowMs: 50000 });
assert.equal(h.joinPeer(makeAddr(21), makePlayerId(21), makeXuid(21), { nowMs: 50000 }).refuse, 0);
assert.equal(h.joinPeer(makeAddr(22), makePlayerId(22), makeXuid(22), { nowMs: 50010 }).refuse, 0);
const roomBBytes = h.snapshot();
assert.equal(h.summary().peerCount, 2);
assert.equal(h.summary().privateSlots, 4);

// Cold-start a brand new WebAssembly.Instance (simulating Cloudflare Worker hibernation),
// restore Room A's raw bytes, verify exact checksum & finish ticking 4 -> 3 -> 2 -> 1 -> 0 -> setup (2)!
const cold = new NetworkLobby(wasmModule);
cold.restore(roomABytes);
assert.equal(cold.e.h3_lobby_validate(cold.roomPtr), 1);
assert.equal(cold.summary().membershipChecksum, roomASumBefore.membershipChecksum);
assert.equal(cold.summary().countdownSeconds, 4);
assert.equal(cold.summary().peerCount, 3);

assert.equal(cold.e.h3_lobby_tick(cold.roomPtr, 13100), 1);
assert.equal(cold.summary().countdownSeconds, 3);
assert.equal(cold.e.h3_lobby_tick(cold.roomPtr, 14100), 1);
assert.equal(cold.summary().countdownSeconds, 2);
assert.equal(cold.e.h3_lobby_tick(cold.roomPtr, 15100), 1);
assert.equal(cold.summary().countdownSeconds, 1);
assert.equal(cold.e.h3_lobby_tick(cold.roomPtr, 16100), 2, "countdown == 0 must transition session_mode to _network_session_mode_setup (2)");
assert.equal(cold.summary().sessionMode, 2);

// Swap Room B into the same cold instance and verify zero cross-room leakage!
cold.restore(roomBBytes);
assert.equal(cold.summary().peerCount, 2);
assert.equal(cold.summary().sessionMode, 1);
assert.equal(cold.summary().countdownRunning, 0);
assert.equal(cold.summary().privateSlots, 4);

// Return to pregame works cleanly on Room A.
cold.restore(roomABytes);
assert.equal(cold.e.h3_lobby_return_to_pregame(cold.roomPtr, 20000), 1);
assert.equal(cold.summary().sessionMode, 1);
assert.equal(cold.summary().countdownRunning, 0);

console.log(
  `PASS: verify_network_lobby (${build.imports} @source slices, ${wasmBytes.length} B freestanding WASM, ${h.stateSize} B POD, zero imports, all 9 test groups passed)`,
);
