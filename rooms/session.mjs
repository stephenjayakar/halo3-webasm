// System Link POD adapter. Every room owns its own WebAssembly memory.
// Platform identities are local to the room. No Xbox credentials or real IPs
// are sent to other players or stored in the simulation.
export function makeAddr(idByte, isBot = false) {
  const b = new Uint8Array(36);
  if (isBot) {
    // port/app/features/bot_lobby.cpp: bot_is_virtual_peer checks identifier[0..3] == {0x02,'B','O','T'}
    b[10] = 0x02;
    b[11] = "B".charCodeAt(0);
    b[12] = "O".charCodeAt(0);
    b[13] = "T".charCodeAt(0);
    b[14] = 0;
    b[15] = idByte;
  } else {
    b[0] = 10;
    b[1] = 0;
    b[2] = 0;
    b[3] = idByte;
    b[10] = 0x00;
    b[11] = 0x50;
    b[12] = 0xf2;
    b[13] = 0x00;
    b[14] = 0x01;
    b[15] = idByte;
  }
  return b;
}

export function makePlayerId(idByte, isBot = false) {
  const b = new Uint8Array(8);
  if (isBot) {
    b[0] = "H".charCodeAt(0);
    b[1] = "3".charCodeAt(0);
    b[2] = "B".charCodeAt(0);
    b[3] = "O".charCodeAt(0);
    b[4] = "T".charCodeAt(0);
    b[5] = 1;
    b[6] = 0;
    b[7] = idByte;
  } else {
    b[0] = 0x48;
    b[1] = 0x33;
    b[7] = idByte;
  }
  return b;
}

export function makeXuid(idByte, isBot = false) {
  return isBot ? 0x4833424f54000000n | BigInt(idByte) : 0x0009000000000000n | BigInt(idByte);
}

export class NetworkLobby {
  constructor(wasmModule) {
    this.instance = new WebAssembly.Instance(wasmModule, {});
    this.e = this.instance.exports;
    this.stateSize = this.e.h3_lobby_state_size();
    this.stateAlign = this.e.h3_lobby_state_align();
    this.scratchBase = this.e.h3_lobby_scratch_ptr();
    this.scratchCap = this.e.h3_lobby_scratch_capacity();
    // Place working room at scratchBase and IO staging right after two room slots.
    this.roomPtr = this.scratchBase;
    this.ioPtr = this.scratchBase + 2 * this.stateSize;
    if (this.ioPtr + 512 > this.scratchBase + this.scratchCap) throw new Error("Lobby scratch arena too small");
  }

  mem() {
    return new Uint8Array(this.e.memory.buffer);
  }
  dv() {
    return new DataView(this.e.memory.buffer);
  }

  snapshot() {
    return Uint8Array.from(this.mem().subarray(this.roomPtr, this.roomPtr + this.stateSize));
  }
  restore(bytes) {
    if (bytes.length !== this.stateSize) throw new Error("Invalid lobby data");
    this.mem().set(bytes, this.roomPtr);
  }

  reset({
    nowMs = 1000,
    rngSeed = 117,
    maxPlayers = 8,
    maxPlayersPerPeer = 1,
    sessionClass = 1,
    mapId = 320,
    teamsEnabled = 0,
    maxTeams = 8,
  } = {}) {
    const ok = this.e.h3_lobby_reset(
      this.roomPtr,
      nowMs,
      rngSeed,
      maxPlayers,
      maxPlayersPerPeer,
      sessionClass,
      mapId,
      teamsEnabled,
      maxTeams,
    );
    if (ok !== 1) throw new Error("Cannot initialize lobby");
  }

  configure({
    privacyMode = -1,
    closedMode = -1,
    isClosedByUser = -1,
    maxPlayers = -1,
    mapId = -2,
    uiGameMode = -2,
    teamsEnabled = -1,
    maxTeams = -1,
    nowMs = 1000,
  } = {}) {
    if (this.e.h3_lobby_configure(
        this.roomPtr,
        privacyMode,
        closedMode,
        isClosedByUser,
        maxPlayers,
        mapId,
        uiGameMode,
        teamsEnabled,
        maxTeams,
        nowMs,
    ) !== 1) throw new Error("Invalid lobby settings");
  }

  canJoin(addr, pid, xuid, { isBot = 0, isOnline = 1, isGuest = 0 } = {}) {
    const addrPtr = this.ioPtr;
    const pidPtr = this.ioPtr + 40;
    this.mem().set(addr, addrPtr);
    this.mem().set(pid, pidPtr);
    return this.e.h3_lobby_can_join(this.roomPtr, addrPtr, pidPtr, xuid, isBot, isOnline, isGuest);
  }

  joinPeer(addr, pid, xuid, { isBot = 0, isOnline = 1, isGuest = 0, desiredTeam = -1, nowMs = 1000 } = {}) {
    const addrPtr = this.ioPtr;
    const pidPtr = this.ioPtr + 40;
    const outPeerPtr = this.ioPtr + 56;
    const outPlayerPtr = this.ioPtr + 60;
    this.mem().set(addr, addrPtr);
    this.mem().set(pid, pidPtr);
    const refuse = this.e.h3_lobby_join_peer(
      this.roomPtr,
      addrPtr,
      pidPtr,
      xuid,
      isBot,
      isOnline,
      isGuest,
      desiredTeam,
      nowMs,
      outPeerPtr,
      outPlayerPtr,
    );
    const dv = this.dv();
    return {
      refuse,
      peerIndex: dv.getInt32(outPeerPtr, true),
      playerIndex: dv.getInt32(outPlayerPtr, true),
    };
  }

  inviteDescription() {
    const descPtr = this.ioPtr;
    const classPtr = this.ioPtr + 64;
    const hostPtr = this.ioPtr + 68;
    const ok = this.e.h3_lobby_get_invite_description(this.roomPtr, descPtr, classPtr, hostPtr);
    if (!ok) return null;
    const dv = this.dv();
    return {
      bytes: Uint8Array.from(this.mem().subarray(descPtr, descPtr + 60)),
      sessionClass: dv.getInt32(classPtr, true),
      isHost: dv.getInt32(hostPtr, true) === 1,
    };
  }

  summary() {
    const outPtr = this.ioPtr;
    this.e.h3_lobby_get_summary(this.roomPtr, outPtr);
    const dv = this.dv();
    const g = (i) => dv.getInt32(outPtr + i * 4, true);
    const u = (i) => dv.getUint32(outPtr + i * 4, true);
    return {
      localState: g(0),
      sessionMode: g(1),
      sessionClass: g(2),
      updateNumber: g(3),
      membershipChecksum: u(4),
      hostPeerIndex: g(5),
      leaderPeerIndex: g(6),
      peerCount: g(7),
      playerCount: g(8),
      realPeerCount: g(9),
      establishedPeerCount: g(10),
      maxPeers: g(11),
      maxPlayers: g(12),
      publicSlots: g(13),
      privateSlots: g(14),
      friendsOnly: g(15),
      gameStartStatus: g(16),
      gameStartError: g(17),
      playerErrorMask: u(18),
      mapLoadProgress: g(19),
      countdownRunning: g(20),
      countdownSeconds: g(21),
      countdownDelayedReason: g(22),
      countdownCulpritPlayerIndex: g(23),
      allPeersEstablished: g(24),
      allPeersSquadReady: g(25),
      isSynchronized: g(26),
      validPeerMask: u(27),
      validPlayerMask: u(28),
      lastJoinRefuseReason: g(29),
      lastMigratedFromPeer: g(30),
      lastMigratedToPeer: g(31),
    };
  }

  playerInfo(playerIndex) {
    const outPtr = this.ioPtr;
    const ok = this.e.h3_lobby_get_player_info(this.roomPtr, playerIndex, outPtr);
    if (!ok) return null;
    const dv = this.dv();
    const g = (i) => dv.getInt32(outPtr + i * 4, true);
    return {
      valid: g(0),
      playerIndex: g(1),
      peerIndex: g(2),
      peerUserIndex: g(3),
      connectionState: g(4),
      teamIndex: g(5),
      userTeamIndex: g(6),
      desiredTeamIndex: g(7),
      isHost: g(8) === 1,
      isLeader: g(9) === 1,
      isBot: g(10) === 1,
      isReady: g(11) === 1,
      mapStatus: g(12),
      mapProgress: g(13),
      xuid: dv.getBigUint64(outPtr + 56, true),
      playerId: Uint8Array.from(this.mem().subarray(outPtr + 64, outPtr + 72)),
      secureAddr: Uint8Array.from(this.mem().subarray(outPtr + 72, outPtr + 108)),
    };
  }
}
