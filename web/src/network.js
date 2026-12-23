// Web platform framing only. Player-action encoding, ACKs, update acceptance,
// determinism and network clock recovery run in h3_sim.wasm.
const ROOM = /^[A-HJ-KM-NP-Z2-9]{5}$/;
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const encoder = new TextEncoder();

export function roomCode(value) {
  let code = String(value || "").trim();
  if (code.includes("#")) code = new URLSearchParams(code.slice(code.indexOf("#")+1)).get("join") || "";
  code = code.toUpperCase().replace(/[\s-]+/g, "");
  return ROOM.test(code) ? code : "";
}

export function createCode() {
  // Rejection sampling keeps codes uniform with this non-power-of-two alphabet.
  const bytes = new Uint8Array(8);
  let code = "";
  while (code.length < 5) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b < 256 - 256 % alphabet.length) code += alphabet[b % alphabet.length];
      if (code.length === 5) break;
    }
  }
  return code;
}

export async function simulationRevision(parts) {
  // No extra requests. Hash the exact inputs already fetched by the loader.
  // Use the same format regardless of HTTP asset compression or URL routing.
  const data = parts.map(p => typeof p === "string" ? encoder.encode(p) :
    p instanceof ArrayBuffer || ArrayBuffer.isView(p) ? p : encoder.encode(JSON.stringify(p)));
  if (!crypto.subtle) throw new Error("Open the game over HTTPS or localhost for multiplayer.");
  const digests = await Promise.all(data.map(p => crypto.subtle.digest("SHA-256",p)));
  const all = new Uint8Array(digests.length*32);
  digests.forEach((d,i) => all.set(new Uint8Array(d),32*i));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",all));
  return Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
}

export class MatchLink {
  constructor(sim, state, names, send) {
    this.sim = sim;
    this.slot = state.local;
    this.match = state.match;
    this.send = send;
    this.sent = this.received = this.rejected = 0;
    const setup = encoder.encode(JSON.stringify({
      local: this.slot, mode: state.settings.mode, seed: state.seed, rules: state.settings.rules,
      roster: state.roster.map((p,i)=>({ name:names[i], team:p.team, bot:!!p.bot })),
    }));
    if(setup.length>4096) throw new Error("The room settings are too large.");
    this.buffer = sim.sim_alloc(4096);
    if (!this.buffer) throw new Error("Cannot allocate network packet buffer.");
    try {
      new Uint8Array(sim.memory.buffer,this.buffer,setup.length).set(setup);
      if (sim.sim_network_start(this.buffer,setup.length) !== 0) {
        const msg = new Uint8Array(sim.memory.buffer,sim.sim_last_error_ptr(),sim.sim_last_error_len());
        throw new Error(new TextDecoder().decode(msg));
      }
    } catch (err) { this.close(); throw err; }
  }

  close() {
    if (this.buffer) this.sim.sim_free(this.buffer,4096);
    this.buffer = 0;
  }

  get failed() { return !!this.sim.sim_network_failed(); }
  get queued() { return this.sim.sim_network_queued(); }

  receive(bytes) {
    if (!this.buffer || bytes.byteLength < 7 || bytes.byteLength > 4096) return false;
    const view = new DataView(bytes);
    if (view.getUint32(2,true) !== this.match || view.getUint8(0) !== (this.slot ? 2 : 1)) return false;
    const sender = view.getUint8(1), size = bytes.byteLength - 6;
    new Uint8Array(this.sim.memory.buffer,this.buffer,size).set(new Uint8Array(bytes,6));
    if (this.sim.sim_network_receive(sender,this.buffer,size)) {
      this.received++;
      return true;
    }
    this.rejected++;
    return false;
  }

  input(nowMs) {
    if (!this.buffer) return;
    this.sim.sim_network_dispatch(nowMs >>> 0);
    // Submit immediately. A guest needn't wait for Havok or the renderer.
    if (this.slot) this.flush();
  }

  flush() {
    const s = this.sim;
    while (this.buffer) {
      const n = s.sim_network_packet_len();
      if (!n) return;
      const bytes = new Uint8Array(n+6);
      bytes[0] = this.slot ? 1 : 2;
      bytes[1] = this.slot; // The room overwrites this from authenticated membership.
      new DataView(bytes.buffer).setUint32(2,this.match,true);
      bytes.set(new Uint8Array(s.memory.buffer,s.sim_network_packet_ptr(),n),6);
      this.send(bytes.buffer);
      s.sim_network_sent();
      this.sent++;
    }
  }
}
