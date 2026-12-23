// Resolve the label-based fixtures in verify_impact_audio.mjs offline.
// The playable simulation sends the original material_effect_find_effects
// result. No browser code guesses materials or hit types.
import { ImpactAudio, normalizeEffectPath } from "../web/src/impact_audio.js";

const EFFECT_TYPE_FALLBACK = {
  16: 15,
  17: 15,
  19: 16,
  20: 19,
};

const RESPONSE_TO_EFFECT_TYPE = {
  0: 15,
  1: 16,
  2: 17,
  3: 18,
  4: 19,
  5: 20,
  6: 20,
};

const IMPACT_EFFECT_TYPES = [15, 16, 17, 18, 19, 20];

const MAX_RECENT_COLLISIONS = 256;

export function normalizeProjectilePath(raw) {
  if (typeof raw !== "string") return "";
  let p = raw.trim().replace(/\//g, "\\").toLowerCase();
  if (!p.endsWith(".projectile")) p += ".projectile";
  return p;
}

export class FixtureAudio extends ImpactAudio {
  constructor(engine, pack) {
    super(engine, pack);
    this.materials = pack.materials || [];
    this.projectiles = pack.projectiles || [];
    this.materialEffects = pack.material_effects || [];
    this.effectPaths = pack.effect_paths || [];
    this.effects = pack.effects || {};
    this.unambiguousEffectSounds = pack.unambiguous_effect_sounds || {};
    this.waterMaterial = Number.isInteger(pack.water_material) ? pack.water_material : 3;

    this.materialByName = new Map();
    for (let i = 0; i < this.materials.length; i++) {
      const name = this.materials[i]?.name;
      if (name) this.materialByName.set(name.toLowerCase(), i);
    }

    this.projectileByPath = new Map();
    for (let i = 0; i < this.projectiles.length; i++) {
      const raw = this.projectiles[i]?.path;
      if (!raw) continue;
      const norm = normalizeProjectilePath(raw);
      this.projectileByPath.set(norm, i);
      this.projectileByPath.set(norm.slice(0, -11), i);
      const base = norm.split("\\").pop();
      if (base && !this.projectileByPath.has(base)) {
        this.projectileByPath.set(base, i);
      }
    }

    this.effectByPath = new Map();
    for (let i = 0; i < this.effectPaths.length; i++) {
      this.effectByPath.set(normalizeEffectPath(this.effectPaths[i]), i);
    }

    this._recentCollisions = new Set();
    this._recentQueue = [];
  }

  reset() {
    this._recentCollisions.clear();
    this._recentQueue.length = 0;
  }

  resolveMaterialIndex(material) {
    if (Number.isInteger(material)) {
      return material >= 0 && material < this.materials.length ? material : -1;
    }
    if (typeof material === "string" && material.length > 0) {
      const idx = this.materialByName.get(material.trim().toLowerCase());
      return idx === undefined ? -1 : idx;
    }
    return -1;
  }

  resolveProjectileIndex(projectile) {
    if (Number.isInteger(projectile)) {
      return projectile >= 0 && projectile < this.projectiles.length ? projectile : -1;
    }
    if (typeof projectile === "string" && projectile.length > 0) {
      const trimmed = projectile.trim().replace(/\//g, "\\").toLowerCase();
      let idx = this.projectileByPath.get(trimmed);
      if (idx === undefined && !trimmed.endsWith(".projectile")) {
        idx = this.projectileByPath.get(trimmed + ".projectile");
      }
      return idx === undefined ? -1 : idx;
    }
    return -1;
  }

  _findFootRow(typesMap, effectType, targetMaterial) {
    if (!typesMap || targetMaterial < 0) return null;
    let curEt = effectType;
    let rows = null;
    while (curEt != null) {
      const cand = typesMap[String(curEt)];
      if (cand && cand.length > 0) {
        rows = cand;
        break;
      }
      curEt = EFFECT_TYPE_FALLBACK[curEt] ?? null;
    }
    if (!rows) return null;
    let curMat = targetMaterial;
    while (curMat >= 0 && curMat < this.materials.length) {
      for (let i = 0; i < rows.length; i++) {
        if (rows[i][0] === curMat) return rows[i];
      }
      curMat = this.materials[curMat].parent;
    }
    return null;
  }

  _findProjectileDefaultResponse(proj, targetMaterial) {
    const responses = proj?.responses;
    if (!responses || !responses.length || targetMaterial < 0) return 0;
    let curMat = targetMaterial;
    while (curMat >= 0 && curMat < this.materials.length) {
      for (let i = 0; i < responses.length; i++) {
        if (responses[i][0] === curMat) return responses[i][1];
      }
      curMat = this.materials[curMat].parent;
    }
    return 0;
  }

  _inferEffectType(proj, foot, matIdx, effIdx, explicitEffectType) {
    if (Number.isInteger(explicitEffectType) && explicitEffectType >= 15 && explicitEffectType <= 20) {
      return explicitEffectType;
    }
    const matched = [];
    if (foot && effIdx >= 0 && matIdx >= 0) {
      for (const et of IMPACT_EFFECT_TYPES) {
        const erow = this._findFootRow(foot.effect_types, et, matIdx);
        if (erow && (erow[1] === effIdx || erow[2] === effIdx)) {
          matched.push(et);
        }
      }
    }
    if (matIdx === this.waterMaterial && matched.includes(17)) {
      return 17;
    }
    if (matched.length === 1) {
      return matched[0];
    }
    const defResp = this._findProjectileDefaultResponse(proj, matIdx);
    const defEt = RESPONSE_TO_EFFECT_TYPE[defResp] ?? 15;
    if (matched.length === 0 || matched.includes(defEt)) {
      return defEt;
    }
    return matched[0];
  }

  resolve(hit) {
    if (!hit || typeof hit !== "object") {
      return { cues: [], effectType: null, projIdx: -1, matIdx: -1, hasFootCues: false };
    }
    const normPath = normalizeEffectPath(hit.path);
    const effIdx = normPath ? (this.effectByPath.get(normPath) ?? -1) : -1;
    const projIdx = this.resolveProjectileIndex(hit.projectile);
    const matIdx = this.resolveMaterialIndex(hit.material);
    const cues = super.resolve(hit).cues;
    let effectType = null;
    let hasFootCues = false;
    if (projIdx >= 0 && matIdx >= 0) {
      const proj = this.projectiles[projIdx];
      const foot = proj.foot >= 0 ? this.materialEffects[proj.foot] : null;
      const isDirectDetonation =
        effIdx >= 0 &&
        Array.isArray(proj.detonation_effects) &&
        proj.detonation_effects.includes(effIdx);

      let matchesFootEffect = false;
      if (foot && effIdx >= 0) {
        for (const et of IMPACT_EFFECT_TYPES) {
          const erow = this._findFootRow(foot.effect_types, et, matIdx);
          if (erow && (erow[1] === effIdx || erow[2] === effIdx)) {
            matchesFootEffect = true;
            break;
          }
        }
      }

      if (foot && (!isDirectDetonation || matchesFootEffect)) {
        effectType = this._inferEffectType(proj, foot, matIdx, effIdx, hit.effectType);
        const srow = this._findFootRow(foot.sound_types, effectType, matIdx);
        if (srow) {
          const primaryKey = srow[1];
          const secondaryKey = srow[2];
          const sweetenerMode = srow[3];
          if (primaryKey) {
            cues.push({ key: primaryKey, delay: 0, source: "foot", effectType, resolvedMaterial: matIdx });
            hasFootCues = true;
          }
          if (sweetenerMode === 1) {
            const swKey = this.materials[matIdx]?.sweetener_small;
            if (swKey) {
              cues.push({ key: swKey, delay: 0, source: "sweetener", effectType, resolvedMaterial: matIdx });
              hasFootCues = true;
            }
          }
          if (secondaryKey) {
            cues.push({ key: secondaryKey, delay: 0, source: "foot", effectType, resolvedMaterial: matIdx });
            hasFootCues = true;
          }
        }
      }
    } else if (cues.length === 0 && normPath) {
      const fallback = this.unambiguousEffectSounds[normPath];
      if (fallback && fallback.length > 0) {
        for (const key of fallback) {
          cues.push({ key, delay: 0, source: "fallback", effectType: 15, resolvedMaterial: matIdx });
        }
      }
    }

    const allow = !hasFootCues || this._claimCollisionFoot(hit, projIdx, matIdx, hit.position);
    return { cues: allow ? cues : cues.filter(c => c.source === "effect"), effectType, projIdx, matIdx };
  }

  _claimCollisionFoot(hit, projIdx, matIdx, pos) {
    if (projIdx < 0 || matIdx < 0 || !pos) return true;
    const tMs = Math.round((Number.isFinite(hit.timestamp) ? hit.timestamp : 0) * 1000);
    const seed = hit.seed >>> 0;
    const qx = Math.round(pos[0] * 20);
    const qy = Math.round(pos[1] * 20);
    const qz = Math.round(pos[2] * 20);
    const sig = `${tMs}|${seed}|${projIdx}|${matIdx}|${qx},${qy},${qz}`;
    if (this._recentCollisions.has(sig)) return false;
    this._recentCollisions.add(sig);
    this._recentQueue.push(sig);
    if (this._recentQueue.length > MAX_RECENT_COLLISIONS) {
      const oldest = this._recentQueue.shift();
      this._recentCollisions.delete(oldest);
    }
    return true;
  }

}
