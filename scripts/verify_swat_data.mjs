import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const workDir = path.join(root, "work", "swat");
const nativeDir = path.join(root, "crates", "h3-sim", "native");
const mccVariantsDir = path.join(process.env.H3_MCC || "C:/Program Files (x86)/Steam/steamapps/common/Halo The Master Chief Collection", "halo3/hopper_game_variants");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

function resolveH3Source() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const local = path.resolve(root, "ref", "halo-3");
  if (existsSync(path.join(local, "source"))) return local;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const fallback = path.join(home, "tmp", "halo3-decomp-ref");
  if (existsSync(path.join(fallback, "source"))) return fallback;
  throw new Error("Set H3_SOURCE to the supplied C++ checkout (see README.md)");
}

function resolveLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const local = path.join(home, "tools", "emsdk", "upstream", "bin");
  if (existsSync(local)) return local;
  return "";
}

function extractSourceSlice(h3Source, relPath, start, end) {
  const filePath = path.join(h3Source, relPath);
  const body = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  let matches = 0;
  let pos = 0;
  while ((pos = body.indexOf(start, pos)) !== -1) {
    matches++;
    pos += start.length;
  }
  assert.equal(matches, 1, `expected one "${start}" in ${relPath}, found ${matches}`);
  const offset = body.indexOf(start);
  const rest = body.slice(offset);
  let n;
  if (end === "}") {
    n = rest.indexOf("\n}") + 2;
  } else if (end === "block") {
    const indent = body.slice(0, offset).split("\n").pop();
    assert.equal(indent.trim(), "", `unaligned ${start} in ${relPath}`);
    const marker = `\n${indent}}`;
    const idx = rest.indexOf(marker);
    assert.ok(idx >= 0, `unclosed ${start} in ${relPath}`);
    n = idx + marker.length;
  } else if (end === ";") {
    n = rest.indexOf(";") + 1;
  } else if (end === "") {
    n = rest.indexOf("\n");
  } else {
    n = rest.indexOf(end);
    assert.ok(n >= 0, `missing "${end}" after "${start}" in ${relPath}`);
  }
  return rest.slice(0, n);
}

function expandTemplates(h3Source, names) {
  let unit = "";
  for (const name of names) {
    const templatePath = path.join(nativeDir, name);
    unit += `#line 1 "${name}"\n`;
    const lines = readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.startsWith("// @source ")) {
        const fields = line.slice("// @source ".length).split("|");
        const [rel, start, end] = fields;
        const fragment = extractSourceSlice(h3Source, rel, start, end);
        unit += `${fragment}\n#line ${idx + 2} "${name}"\n`;
      } else {
        unit += `${line}\n`;
      }
    }
  }
  return unit;
}

function readBlfGvar(filePath) {
  const raw = readFileSync(filePath);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let off = 0;
  while (off + 12 <= raw.length) {
    const tag = raw.subarray(off, off + 4).toString("ascii");
    const size = view.getUint32(off + 4, false);
    const major = view.getUint16(off + 8, false);
    assert.ok(size >= 12 && off + size <= raw.length, `corrupt BLF chunk at ${off}`);
    if (tag === "gvar") {
      assert.equal(major, 10, `expected gvar v10, got v${major}`);
      return raw.subarray(off + 12, off + size);
    }
    off += size;
  }
  throw new Error(`missing gvar chunk in ${filePath}`);
}

// Compile Halo 3's original C++ bitstream + Slayer variant decoder into work/swat/decode_verify.wasm.
async function buildOriginalDecoder(h3Source, clang, wasmLd) {
  const cseriesWrapped = extractSourceSlice(
    h3Source,
    "source/cseries/cseries_wrapped.h",
    "template <typename t_enum, typename t_storage, long k_count> class c_flags_no_init",
    "#endif"
  );
  const playerTraitsHdr = extractSourceSlice(
    h3Source,
    "source/game/player_traits.h",
    "enum e_damage_resistance_percentage_setting",
    "static_assert(sizeof(c_player_trait_shield_vitality)"
  );
  const baseVariantHdr = extractSourceSlice(
    h3Source,
    "source/game/game_engine_base_variant.h",
    "enum e_game_engine_team_changing_setting",
    "enum e_base_variant_flags"
  );
  const svDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_shield_vitality::decode(c_bitstream *packet)",
    "}"
  );
  const wpDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    'extern "C" void player_trait_weapons_decode(c_player_trait_weapons *traits, c_bitstream *packet)',
    "}"
  );
  const wpSetPri = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_weapons::set_initial_primary_weapon_absolute_index(char index, bool force)",
    "}"
  );
  const wpSetSec = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_weapons::set_initial_secondary_weapon_absolute_index(char index, bool force)",
    "}"
  );
  const mvDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_movement::decode(c_bitstream *packet)",
    "}"
  );
  const apDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_appearance::decode(c_bitstream *packet)",
    "}"
  );
  const snDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_trait_sensors::decode(c_bitstream *packet)",
    "}"
  );
  const allTraitsDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_player_traits.cpp",
    "void c_player_traits::decode(c_bitstream *packet)",
    "}"
  );
  const metaDecode = extractSourceSlice(
    h3Source,
    "source/saved_games/saved_game_files.cpp",
    "void saved_game_files_decode_metadata(s_saved_game_item_metadata_packed *metadata, c_bitstream *stream)",
    "}"
  );
  const respawnInit = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "void c_game_engine_respawn_options::initialize()",
    "}"
  );
  const copyLimited = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "static __forceinline void game_engine_traits_copy_limited(",
    "}"
  );
  const mapOverrideInit = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "void c_game_engine_map_override_options::initialize()",
    "}"
  );
  const traitsValid = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "static __forceinline int game_engine_traits_valid(",
    "}"
  );
  const setPowerup = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "static __forceinline void game_engine_traits_set_powerup(",
    "}"
  );
  const baseInit = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "void c_game_engine_base_variant::initialize()",
    "}"
  );
  const baseDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_traits.cpp",
    "void c_game_engine_base_variant::decode(c_bitstream *stream)",
    "}"
  );
  const slayerInitHelper = extractSourceSlice(
    h3Source,
    "source/game/game_engine_slayer_traits.cpp",
    "static __forceinline void game_engine_slayer_traits_initialize_player_traits(c_player_traits *traits)",
    "}"
  );
  const slayerInit = extractSourceSlice(
    h3Source,
    "source/game/game_engine_slayer_traits.cpp",
    "void c_game_engine_slayer_variant::initialize()",
    "}"
  );
  const slayerDecode = extractSourceSlice(
    h3Source,
    "source/game/game_engine_slayer_traits.cpp",
    "void c_game_engine_slayer_variant::decode(c_bitstream *packet)",
    "}"
  );
  const bsHelpers = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.h",
    "static inline unsigned __int64 bitstream_load_word",
    "struct s_bitstream_position"
  );
  const bsReset = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.cpp",
    "void c_bitstream::reset(long state)",
    "}"
  );
  const bsReadVal = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.cpp",
    "unsigned long c_bitstream::read_value_internal(long size_in_bits)",
    "}"
  );
  const bsReadWin = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.cpp",
    'extern "C" unsigned __int64 bitstream_read_window_bits(c_bitstream *stream, long size_in_bits)',
    "}"
  );
  const bsReadWchar = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.cpp",
    "void c_bitstream::read_string_wchar(const char *name, unsigned short *string, long max_string_length)",
    "}"
  );
  const bsReadBit = extractSourceSlice(
    h3Source,
    "source/networking/network_game_definitions.cpp",
    "bool c_bitstream::read_bit_internal()",
    "}"
  );
  const bsReadSigned = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.h",
    "long read_signed_integer(const char *name, long size_in_bits)",
    "    // Unit vectors"
  );
  const bsReadString = extractSourceSlice(
    h3Source,
    "source/memory/bitstream.h",
    "__forceinline void read_string(const char *name, char *string, long maximum_length)",
    "    __forceinline void write_string"
  );

  const cppSrc = `
typedef unsigned long size_t;
static __forceinline void *memset(void *dst, int val, size_t n) { return __builtin_memset(dst, val, n); }
${cseriesWrapped}
${bsHelpers}

struct s_bitstream_position {
    long current_stream_bit_position;
    long current_memory_bit_position;
    unsigned __int64 window;
    long window_bits_used;
    unsigned char *next_data;
};

static __forceinline bool bitstream_state_is_reading(long state) { return state == 3 || state == 4; }

class c_bitstream {
public:
    unsigned char *m_data;
    unsigned char *m_data_max;
    long m_data_size_bytes;
    long m_data_size_alignment;
    long m_state;
    bool m_error_occurred;
    s_bitstream_position m_current;
    long m_encoded_value_bits;
    long m_position_stack_depth;
    long m_number_of_bits_rewound;
    long m_number_of_position_resets;

    void reset(long state);
    unsigned long read_value_internal(long size_in_bits);
    bool read_bit_internal();
    unsigned long read_integer(const char *, long bits) { return read_value_internal(bits); }
    bool read_bool(const char *) { return read_bit_internal(); }
    void read_string_wchar(const char *name, unsigned short *string, long max_string_length);
    ${bsReadSigned}
    ${bsReadString}
};

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wmultichar"
${bsReset}
#pragma clang diagnostic pop
${bsReadVal}
${bsReadWin}
${bsReadWchar}
${bsReadBit}

enum e_game_engine_type : long { _game_engine_base_variant = 0, _game_engine_slayer = 2 };
struct s_saved_game_item_metadata_packed {
    unsigned __int64 unique_id;
    unsigned short name[16];
    char description[128];
    char author[16];
    long file_type;
    bool author_is_online;
    char author_flag_zero_fill[3];
    unsigned __int64 author_id;
    unsigned __int64 size_in_bytes;
    unsigned __int64 date;
    long length_seconds;
    long campaign_id;
    long map_id;
    e_game_engine_type game_engine_type;
    long campaign_difficulty;
    unsigned short campaign_insertion_point;
    short campaign_survival_enabled;
    unsigned __int64 game_id;
};

struct s_game_engine_player_traits;
struct s_game_engine_base_variant_definition;
struct s_game_engine_miscellaneous_options_definition;
struct s_game_engine_respawn_options_definition;
struct s_game_engine_social_options_definition;
struct s_game_engine_map_override_options_definition;

${playerTraitsHdr}
${baseVariantHdr}

enum e_base_variant_flags { _base_variant_flags_built_in = 0, k_base_variant_flags = 1 };

class c_game_engine_base_variant {
public:
    virtual void initialize();
    virtual void decode(c_bitstream *stream);
    s_saved_game_item_metadata_packed m_metadata;
    c_flags_no_init<e_base_variant_flags, unsigned short, k_base_variant_flags> m_flags;
    c_game_engine_miscellaneous_options m_miscellaneous_options;
    c_game_engine_respawn_options m_respawn_options;
    c_game_engine_social_options m_social_options;
    c_game_engine_map_override_options m_map_override_options;
    short m_team_scoring_method;
};

void c_game_engine_map_override_options::set_weapon_set_absolute_index(short index) {
    m_weapon_set_absolute_index = index;
}
void c_game_engine_map_override_options::set_vehicle_set_absolute_index(short index) {
    m_vehicle_set_absolute_index = index;
}

class c_game_engine_slayer_variant : public c_game_engine_base_variant {
public:
    virtual void initialize() override;
    virtual void decode(c_bitstream *packet) override;
    void set_kill_points(short v) { m_kill_points = (v < -10 || v > 10) ? 1 : v; }
    void set_assist_points(char v) { m_assist_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_death_points(char v) { m_death_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_suicide_points(char v) { m_suicide_points = (v >= -10 && v <= 10) ? v : -1; }
    void set_betrayal_points(char v) { m_betrayal_points = (v >= -10 && v <= 10) ? v : -1; }
    void set_leader_killed_points(char v) { m_leader_killed_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_elimination_points(char v) { m_elimination_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_assassination_points(char v) { m_assassination_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_headshot_points(char v) { m_headshot_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_melee_points(char v) { m_melee_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_sticky_points(char v) { m_sticky_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_splatter_points(char v) { m_splatter_points = (v >= -10 && v <= 10) ? v : 0; }
    void set_killing_spree_points(char v) { m_killing_spree_points = (v >= -10 && v <= 10) ? v : 0; }

    short m_score_to_win;
    short m_kill_points;
    signed char m_assist_points;
    signed char m_death_points;
    signed char m_suicide_points;
    signed char m_betrayal_points;
    signed char m_leader_killed_points;
    signed char m_elimination_points;
    signed char m_assassination_points;
    signed char m_headshot_points;
    signed char m_melee_points;
    signed char m_sticky_points;
    signed char m_splatter_points;
    signed char m_killing_spree_points;
    c_player_traits m_leader_traits;
};

${wpSetPri}
${wpSetSec}
${svDecode}
${wpDecode}
${mvDecode}
${apDecode}
${snDecode}
${allTraitsDecode}
${metaDecode}
${respawnInit}
${copyLimited}
${mapOverrideInit}
${traitsValid}
${setPowerup}
${baseInit}
${baseDecode}
${slayerInitHelper}
${slayerInit}
${slayerDecode}

struct FlatTraits {
    int sv[5];
    int wp[7];
    int mv[3];
    int ap[4];
    int sn[2];
};

static void copy_traits(const c_player_traits &t, FlatTraits &o) {
    o.sv[0] = t.m_shield_vitality_traits.m_damage_resistance.m_storage;
    o.sv[1] = t.m_shield_vitality_traits.m_shield_recharge_rate.m_storage;
    o.sv[2] = t.m_shield_vitality_traits.m_vampirism.m_storage;
    o.sv[3] = t.m_shield_vitality_traits.m_headshot_immunity.m_storage;
    o.sv[4] = t.m_shield_vitality_traits.m_shield_multiplier.m_storage;
    o.wp[0] = t.m_weapon_traits.m_damage_modifier.m_storage;
    o.wp[1] = (signed char)t.m_weapon_traits.m_initial_primary_weapon;
    o.wp[2] = (signed char)t.m_weapon_traits.m_initial_secondary_weapon;
    o.wp[3] = t.m_weapon_traits.m_grenade_count.m_storage;
    o.wp[4] = t.m_weapon_traits.m_infinite_ammo.m_storage;
    o.wp[5] = t.m_weapon_traits.m_recharging_grenades.m_storage;
    o.wp[6] = t.m_weapon_traits.m_weapon_pickup.m_storage;
    o.mv[0] = t.m_movement_traits.m_speed.m_storage;
    o.mv[1] = t.m_movement_traits.m_gravity.m_storage;
    o.mv[2] = t.m_movement_traits.m_vehicle_usage.m_storage;
    o.ap[0] = t.m_appearance_traits.m_active_camo.m_storage;
    o.ap[1] = t.m_appearance_traits.m_waypoint.m_storage;
    o.ap[2] = t.m_appearance_traits.m_aura.m_storage;
    o.ap[3] = t.m_appearance_traits.m_forced_change_color.m_storage;
    o.sn[0] = t.m_sensor_traits.m_motion_tracker.m_storage;
    o.sn[1] = t.m_sensor_traits.m_motion_tracker_range.m_storage;
}

struct DecodedOut {
    int engine_type;
    int bits_read;
    int built_in;
    int misc[7];
    int respawn[11];
    int social[6];
    int map_ov[7];
    int slayer[14];
    int meta_file_type;
    int meta_ge_type;
    unsigned long long meta_size;
    unsigned long long meta_date;
    unsigned short name[16];
    char desc[128];
    FlatTraits respawn_traits;
    FlatTraits base_traits;
    FlatTraits red_traits;
    FlatTraits blue_traits;
    FlatTraits yellow_traits;
    FlatTraits leader_traits;
};

static unsigned char g_in[1024];
static DecodedOut g_out;

extern "C" unsigned char *dec_in_ptr() { return g_in; }
extern "C" DecodedOut *dec_out_ptr() { return &g_out; }
extern "C" int dec_run(int len) {
    c_bitstream bs{};
    bs.m_data = g_in;
    bs.m_data_max = g_in + len;
    bs.m_data_size_bytes = len;
    bs.m_data_size_alignment = 1;
    bs.reset(3);

    int eng = (int)bs.read_integer("game-engine-index", 4);
    c_game_engine_slayer_variant v{};
    v.decode(&bs);

    g_out = DecodedOut{};
    g_out.engine_type = eng;
    g_out.bits_read = (int)bs.m_current.current_memory_bit_position;
    g_out.built_in = v.m_flags.test(_base_variant_flags_built_in) ? 1 : 0;

    g_out.misc[0] = v.m_miscellaneous_options.get_teams_enabled() ? 1 : 0;
    g_out.misc[1] = v.m_miscellaneous_options.get_round_reset_players() ? 1 : 0;
    g_out.misc[2] = v.m_miscellaneous_options.get_round_reset_map() ? 1 : 0;
    g_out.misc[3] = v.m_miscellaneous_options.get_round_time_limit_minutes();
    g_out.misc[4] = v.m_miscellaneous_options.get_round_limit();
    g_out.misc[5] = v.m_miscellaneous_options.get_early_victory_win_count();
    g_out.misc[6] = v.m_team_scoring_method;

    g_out.respawn[0] = v.m_respawn_options.get_inherit_respawn_time_enabled() ? 1 : 0;
    g_out.respawn[1] = v.m_respawn_options.get_respawn_with_teammate_enabled() ? 1 : 0;
    g_out.respawn[2] = v.m_respawn_options.get_respawn_at_location_enabled() ? 1 : 0;
    g_out.respawn[3] = v.m_respawn_options.get_respawn_on_kills_enabled() ? 1 : 0;
    g_out.respawn[4] = v.m_respawn_options.get_lives_per_round();
    g_out.respawn[5] = v.m_respawn_options.get_team_lives_per_round();
    g_out.respawn[6] = v.m_respawn_options.get_respawn_time_seconds();
    g_out.respawn[7] = v.m_respawn_options.get_suicide_penalty_seconds();
    g_out.respawn[8] = v.m_respawn_options.get_betrayal_penalty_seconds();
    g_out.respawn[9] = v.m_respawn_options.get_respawn_growth_seconds();
    g_out.respawn[10] = v.m_respawn_options.get_respawn_player_traits_duration_seconds();

    g_out.social[0] = v.m_social_options.get_team_changing_setting();
    g_out.social[1] = v.m_social_options.get_friendly_fire_enabled() ? 1 : 0;
    g_out.social[2] = v.m_social_options.get_betrayal_booting_enabled() ? 1 : 0;
    g_out.social[3] = v.m_social_options.get_enemy_voice_enabled() ? 1 : 0;
    g_out.social[4] = v.m_social_options.get_open_channel_voice_enabled() ? 1 : 0;
    g_out.social[5] = v.m_social_options.get_dead_player_voice_enabled() ? 1 : 0;

    g_out.map_ov[0] = v.m_map_override_options.get_grenades_on_map_enabled() ? 1 : 0;
    g_out.map_ov[1] = v.m_map_override_options.get_indestructible_vehicles_enabled() ? 1 : 0;
    g_out.map_ov[2] = v.m_map_override_options.get_weapon_set_absolute_index();
    g_out.map_ov[3] = v.m_map_override_options.get_vehicle_set_absolute_index();
    g_out.map_ov[4] = v.m_map_override_options.get_red_powerup_duration_seconds();
    g_out.map_ov[5] = v.m_map_override_options.get_blue_powerup_duration_seconds();
    g_out.map_ov[6] = v.m_map_override_options.get_yellow_powerup_duration_seconds();

    g_out.slayer[0] = v.m_score_to_win;
    g_out.slayer[1] = v.m_kill_points;
    g_out.slayer[2] = v.m_assist_points;
    g_out.slayer[3] = v.m_death_points;
    g_out.slayer[4] = v.m_suicide_points;
    g_out.slayer[5] = v.m_betrayal_points;
    g_out.slayer[6] = v.m_leader_killed_points;
    g_out.slayer[7] = v.m_elimination_points;
    g_out.slayer[8] = v.m_assassination_points;
    g_out.slayer[9] = v.m_headshot_points;
    g_out.slayer[10] = v.m_melee_points;
    g_out.slayer[11] = v.m_sticky_points;
    g_out.slayer[12] = v.m_splatter_points;
    g_out.slayer[13] = v.m_killing_spree_points;

    g_out.meta_file_type = (int)v.m_metadata.file_type;
    g_out.meta_ge_type = (int)v.m_metadata.game_engine_type;
    g_out.meta_size = v.m_metadata.size_in_bytes;
    g_out.meta_date = v.m_metadata.date;
    for (int i = 0; i < 16; i++) g_out.name[i] = v.m_metadata.name[i];
    for (int i = 0; i < 128; i++) g_out.desc[i] = v.m_metadata.description[i];

    copy_traits(v.m_respawn_options.m_respawn_player_traits, g_out.respawn_traits);
    copy_traits(v.m_map_override_options.m_base_player_traits, g_out.base_traits);
    copy_traits(v.m_map_override_options.m_red_powerup_traits, g_out.red_traits);
    copy_traits(v.m_map_override_options.m_blue_powerup_traits, g_out.blue_traits);
    copy_traits(v.m_map_override_options.m_yellow_powerup_traits, g_out.yellow_traits);
    copy_traits(v.m_leader_traits, g_out.leader_traits);
    return bs.m_error_occurred ? 1 : 0;
}
`;

  const cppPath = path.join(workDir, "decode_verify.cpp");
  const objPath = path.join(workDir, "decode_verify.o");
  const wasmPath = path.join(workDir, "decode_verify.wasm");
  writeFileSync(cppPath, cppSrc);

  execFileSync(
    clang,
    [
      "--target=wasm32-unknown-unknown",
      "-c",
      "-O2",
      "-std=c++17",
      "-ffreestanding",
      "-fno-exceptions",
      "-fno-rtti",
      "-ffp-contract=off",
      "-fno-stack-protector",
      "-fms-extensions",
      cppPath,
      "-o",
      objPath,
    ],
    { stdio: "pipe" }
  );
  execFileSync(
    wasmLd,
    [
      "--no-entry",
      "--export-memory",
      "--export=dec_in_ptr",
      "--export=dec_out_ptr",
      "--export=dec_run",
      objPath,
      "-o",
      wasmPath,
    ],
    { stdio: "pipe" }
  );

  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
  const mem = instance.exports.memory;
  const inPtr = instance.exports.dec_in_ptr();
  const outPtr = instance.exports.dec_out_ptr();

  function readTraits(dv, off) {
    const readArr = (n) => {
      const a = [];
      for (let i = 0; i < n; i++, off += 4) a.push(dv.getInt32(off, true));
      return a;
    };
    return {
      nextOff: off + 21 * 4,
      sv: readArr(5),
      wp: readArr(7),
      mv: readArr(3),
      ap: readArr(4),
      sn: readArr(2),
    };
  }

  return function decodeOriginal(gvarBytes) {
    new Uint8Array(mem.buffer, inPtr, gvarBytes.length).set(gvarBytes);
    const err = instance.exports.dec_run(gvarBytes.length);
    assert.equal(err, 0, "original C++ bitstream reported decode error");
    const dv = new DataView(mem.buffer, outPtr);
    let off = 0;
    const i32 = () => {
      const v = dv.getInt32(off, true);
      off += 4;
      return v;
    };
    const i32Arr = (n) => Array.from({ length: n }, () => i32());
    const engine_type = i32();
    const bits_read = i32();
    const built_in = i32();
    const misc = i32Arr(7);
    const respawn = i32Arr(11);
    const social = i32Arr(6);
    const map_ov = i32Arr(7);
    const slayer = i32Arr(14);
    const meta_file_type = i32();
    const meta_ge_type = i32();
    if (off % 8 !== 0) off += 4;
    const meta_size = Number(dv.getBigUint64(off, true));
    off += 8;
    const meta_date = Number(dv.getBigUint64(off, true));
    off += 8;
    let name = "";
    for (let i = 0; i < 16; i++) {
      const ch = dv.getUint16(off + i * 2, true);
      if (ch === 0) break;
      name += String.fromCharCode(ch);
    }
    off += 32;
    let desc = "";
    for (let i = 0; i < 128; i++) {
      const ch = dv.getUint8(off + i);
      if (ch === 0) break;
      desc += String.fromCharCode(ch);
    }
    off += 128;
    const respawn_traits = readTraits(dv, off);
    off = respawn_traits.nextOff;
    const base_traits = readTraits(dv, off);
    off = base_traits.nextOff;
    const red_traits = readTraits(dv, off);
    off = red_traits.nextOff;
    const blue_traits = readTraits(dv, off);
    off = blue_traits.nextOff;
    const yellow_traits = readTraits(dv, off);
    off = yellow_traits.nextOff;
    const leader_traits = readTraits(dv, off);
    return {
      engine_type,
      bits_read,
      built_in,
      misc,
      respawn,
      social,
      map_ov,
      slayer,
      meta_file_type,
      meta_ge_type,
      meta_size,
      meta_date,
      name,
      desc,
      respawn_traits,
      base_traits,
      red_traits,
      blue_traits,
      yellow_traits,
      leader_traits,
    };
  };
}

function assertTraitsMatch(pyTraits, cppTraits, label) {
  const sv = pyTraits.shield_vitality;
  assert.deepEqual(
    [sv.damage_resistance, sv.shield_recharge_rate, sv.vampirism, sv.headshot_immunity, sv.shield_multiplier],
    cppTraits.sv,
    `${label} shield_vitality mismatch`
  );
  const wp = pyTraits.weapons;
  assert.deepEqual(
    [
      wp.damage_modifier,
      wp.initial_primary_weapon,
      wp.initial_secondary_weapon,
      wp.grenade_count,
      wp.infinite_ammo,
      wp.recharging_grenades,
      wp.weapon_pickup,
    ],
    cppTraits.wp,
    `${label} weapons mismatch`
  );
  const mv = pyTraits.movement;
  assert.deepEqual([mv.speed, mv.gravity, mv.vehicle_usage], cppTraits.mv, `${label} movement mismatch`);
  const ap = pyTraits.appearance;
  assert.deepEqual(
    [ap.active_camo, ap.waypoint, ap.aura, ap.forced_change_color],
    cppTraits.ap,
    `${label} appearance mismatch`
  );
  const sn = pyTraits.sensors;
  assert.deepEqual([sn.motion_tracker, sn.motion_tracker_range], cppTraits.sn, `${label} sensors mismatch`);
}

function assertVariantMatchesCpp(pyVar, cppVar, label) {
  assert.equal(pyVar.engine_type, cppVar.engine_type, `${label} engine_type`);
  assert.equal(pyVar.bits_read, cppVar.bits_read, `${label} bits_read`);
  assert.equal(pyVar.built_in ? 1 : 0, cppVar.built_in, `${label} built_in`);
  assert.equal(pyVar.metadata.name, cppVar.name, `${label} name`);
  assert.equal(pyVar.metadata.description, cppVar.desc, `${label} description`);
  assert.equal(pyVar.metadata.file_type, cppVar.meta_file_type, `${label} file_type`);
  assert.equal(pyVar.metadata.game_engine_type, cppVar.meta_ge_type, `${label} ge_type`);
  assert.equal(pyVar.metadata.size_in_bytes, cppVar.meta_size, `${label} size_in_bytes`);
  assert.equal(pyVar.metadata.date, cppVar.meta_date, `${label} date`);

  assert.deepEqual(
    [
      pyVar.misc.teams_enabled ? 1 : 0,
      pyVar.misc.round_reset_players ? 1 : 0,
      pyVar.misc.round_reset_map ? 1 : 0,
      pyVar.misc.round_time_limit_minutes,
      pyVar.misc.round_limit,
      pyVar.misc.early_victory_win_count,
      pyVar.misc.team_scoring_method,
    ],
    cppVar.misc,
    `${label} misc`
  );
  assert.deepEqual(
    [
      pyVar.respawn.inherit_respawn_time ? 1 : 0,
      pyVar.respawn.respawn_with_teammate ? 1 : 0,
      pyVar.respawn.respawn_at_location ? 1 : 0,
      pyVar.respawn.respawn_on_kills ? 1 : 0,
      pyVar.respawn.lives_per_round,
      pyVar.respawn.team_lives_per_round,
      pyVar.respawn.respawn_time_seconds,
      pyVar.respawn.suicide_penalty_seconds,
      pyVar.respawn.betrayal_penalty_seconds,
      pyVar.respawn.respawn_growth_seconds,
      pyVar.respawn.respawn_player_traits_duration_seconds,
    ],
    cppVar.respawn,
    `${label} respawn`
  );
  assert.deepEqual(
    [
      pyVar.social.team_changing,
      pyVar.social.friendly_fire ? 1 : 0,
      pyVar.social.betrayal_booting ? 1 : 0,
      pyVar.social.enemy_voice ? 1 : 0,
      pyVar.social.open_channel_voice ? 1 : 0,
      pyVar.social.dead_player_voice ? 1 : 0,
    ],
    cppVar.social,
    `${label} social`
  );
  assert.deepEqual(
    [
      pyVar.map_override.grenades_on_map ? 1 : 0,
      pyVar.map_override.indestructible_vehicles ? 1 : 0,
      pyVar.map_override.weapon_set_index,
      pyVar.map_override.vehicle_set_index,
      pyVar.map_override.red_powerup_duration_seconds,
      pyVar.map_override.blue_powerup_duration_seconds,
      pyVar.map_override.yellow_powerup_duration_seconds,
    ],
    cppVar.map_ov,
    `${label} map_override`
  );
  assert.deepEqual(
    [
      pyVar.slayer.score_to_win,
      pyVar.slayer.kill_points,
      pyVar.slayer.assist_points,
      pyVar.slayer.death_points,
      pyVar.slayer.suicide_points,
      pyVar.slayer.betrayal_points,
      pyVar.slayer.leader_killed_points,
      pyVar.slayer.elimination_points,
      pyVar.slayer.assassination_points,
      pyVar.slayer.headshot_points,
      pyVar.slayer.melee_points,
      pyVar.slayer.sticky_points,
      pyVar.slayer.splatter_points,
      pyVar.slayer.killing_spree_points,
    ],
    cppVar.slayer,
    `${label} slayer`
  );
  assertTraitsMatch(pyVar.respawn.respawn_player_traits, cppVar.respawn_traits, `${label} respawn_traits`);
  assertTraitsMatch(pyVar.map_override.base_player_traits, cppVar.base_traits, `${label} base_traits`);
  assertTraitsMatch(pyVar.map_override.red_powerup_traits, cppVar.red_traits, `${label} red_traits`);
  assertTraitsMatch(pyVar.map_override.blue_powerup_traits, cppVar.blue_traits, `${label} blue_traits`);
  assertTraitsMatch(pyVar.map_override.yellow_powerup_traits, cppVar.yellow_traits, `${label} yellow_traits`);
  assertTraitsMatch(pyVar.slayer.leader_traits, cppVar.leader_traits, `${label} leader_traits`);
}

// Compile crates/h3-sim/native/swat.cpp.in into a standalone wasm32 harness to verify all @source routines.
async function buildSwatRuntimeWasm(h3Source, clang, wasmLd) {
  const expanded = expandTemplates(h3Source, ["swat.cpp.in"]);
  const cppSrc = `
${expanded}

static unsigned char g_scratch[512];
extern "C" unsigned char *swat_scratch_ptr() { return g_scratch; }
`;
  const cppPath = path.join(workDir, "swat_runtime.cpp");
  const objPath = path.join(workDir, "swat_runtime.o");
  const wasmPath = path.join(workDir, "swat_runtime.wasm");
  writeFileSync(cppPath, cppSrc);

  execFileSync(
    clang,
    [
      "--target=wasm32-unknown-unknown",
      "-c",
      "-O2",
      "-std=c++17",
      "-ffreestanding",
      "-fno-exceptions",
      "-fno-rtti",
      "-ffp-contract=off",
      "-fno-stack-protector",
      "-fms-extensions",
      "-Werror",
      cppPath,
      "-o",
      objPath,
    ],
    { stdio: "pipe" }
  );
  execFileSync(
    wasmLd,
    [
      "--no-entry",
      "--export-memory",
      "--export=swat_scratch_ptr",
      "--export=h3_swat_assemble_traits",
      "--export=h3_swat_evaluate_traits",
      "--export=h3_swat_damage_modifier_against",
      "--export=h3_swat_scale_body_damage",
      "--export=h3_swat_starting_grenades",
      "--export=h3_swat_slayer_player_killed",
      "--export=h3_swat_slayer_player_assisted",
      "--export=h3_swat_respawn_penalties_and_timer",
      objPath,
      "-o",
      wasmPath,
    ],
    { stdio: "pipe" }
  );

  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
  return instance.exports;
}

function writeTraitsPod(dv, off, t) {
  dv.setUint8(off + 0, t.shield_vitality.damage_resistance);
  dv.setUint8(off + 1, t.shield_vitality.shield_recharge_rate);
  dv.setUint8(off + 2, t.shield_vitality.vampirism);
  dv.setUint8(off + 3, t.shield_vitality.headshot_immunity);
  dv.setUint8(off + 4, t.shield_vitality.shield_multiplier);
  dv.setUint8(off + 5, t.weapons.damage_modifier);
  dv.setInt8(off + 6, t.weapons.initial_primary_weapon);
  dv.setInt8(off + 7, t.weapons.initial_secondary_weapon);
  dv.setInt16(off + 8, t.weapons.grenade_count, true);
  dv.setUint8(off + 10, t.weapons.recharging_grenades);
  dv.setUint8(off + 11, t.weapons.infinite_ammo);
  dv.setUint8(off + 12, t.weapons.weapon_pickup);
  dv.setUint8(off + 13, t.movement.speed);
  dv.setUint8(off + 14, t.movement.gravity);
  dv.setUint8(off + 15, t.movement.vehicle_usage);
  dv.setUint8(off + 16, t.appearance.active_camo);
  dv.setUint8(off + 17, t.appearance.waypoint);
  dv.setUint8(off + 18, t.appearance.aura);
  dv.setUint8(off + 19, t.appearance.forced_change_color);
  dv.setUint16(off + 20, t.sensors.motion_tracker, true);
  dv.setUint16(off + 22, t.sensors.motion_tracker_range, true);
}

function readResolvedTraits(dv, off) {
  return {
    damage_resistance: dv.getFloat32(off + 0, true),
    body_damage_scale: dv.getFloat32(off + 4, true),
    shield_recharge_rate: dv.getFloat32(off + 8, true),
    max_shield_vitality: dv.getFloat32(off + 12, true),
    damage_modifier: dv.getFloat32(off + 16, true),
    speed: dv.getFloat32(off + 20, true),
    gravity: dv.getFloat32(off + 24, true),
    motion_tracker_range: dv.getFloat32(off + 28, true),
    has_shield: dv.getUint8(off + 32) !== 0,
    headshot_immune: dv.getUint8(off + 33) !== 0,
    infinite_ammo: dv.getUint8(off + 34) !== 0,
    recharging_grenades: dv.getUint8(off + 35) !== 0,
    weapon_pickup_allowed: dv.getUint8(off + 36) !== 0,
    vehicle_usage: dv.getUint8(off + 37),
    active_camo: dv.getUint8(off + 38),
    waypoint: dv.getUint8(off + 39),
    motion_tracker_mode: dv.getUint8(off + 40),
  };
}

function writeScoringPod(dv, off, s) {
  dv.setInt16(off + 0, s.score_to_win, true);
  dv.setInt16(off + 2, s.kill_points, true);
  dv.setInt8(off + 4, s.assist_points);
  dv.setInt8(off + 5, s.death_points);
  dv.setInt8(off + 6, s.suicide_points);
  dv.setInt8(off + 7, s.betrayal_points);
  dv.setInt8(off + 8, s.leader_killed_points);
  dv.setInt8(off + 9, s.elimination_points);
  dv.setInt8(off + 10, s.assassination_points);
  dv.setInt8(off + 11, s.headshot_points);
  dv.setInt8(off + 12, s.melee_points);
  dv.setInt8(off + 13, s.sticky_points);
  dv.setInt8(off + 14, s.splatter_points);
  dv.setInt8(off + 15, s.killing_spree_points);
}

mkdirSync(workDir, { recursive: true });
const packPath = path.join(workDir, "swat_pack.json");
execFileSync("python", [path.join(root, "tools", "swat.py"), "-o", packPath], { stdio: "pipe" });
const pack = JSON.parse(readFileSync(packPath, "utf8"));

const h3Source = resolveH3Source();
const llvmBin = resolveLlvmBin();
const exe = process.platform === "win32" ? ".exe" : "";
const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;

// 1. Cross-verify tools/swat.py against Halo 3's compiled original C++ bitstream decoder.
const decodeOriginal = await buildOriginalDecoder(h3Source, clang, wasmLd);
const cppTeam = decodeOriginal(readBlfGvar(path.join(mccVariantsDir, "h3_4v4_team_swat.bin")));
const cppFfa = decodeOriginal(readBlfGvar(path.join(mccVariantsDir, "h3_ffa_slayerSwat_25kills.bin")));
const cppLegacy = decodeOriginal(readBlfGvar(path.join(mccVariantsDir, "team_swat_010.bin")));

assertVariantMatchesCpp(pack.team, cppTeam, "team");
assertVariantMatchesCpp(pack.ffa, cppFfa, "ffa");

// Verify h3_4v4_team_swat.bin vs team_swat_010.bin comparison against original C++ decoder.
assert.equal(pack.comparison.gameplay_identical, true);
assert.deepEqual(pack.comparison.gameplay_diffs, []);
assert.deepEqual(cppTeam.misc, cppLegacy.misc);
assert.deepEqual(cppTeam.respawn, cppLegacy.respawn);
assert.deepEqual(cppTeam.social, cppLegacy.social);
assert.deepEqual(cppTeam.map_ov, cppLegacy.map_ov);
assert.deepEqual(cppTeam.slayer, cppLegacy.slayer);
assert.deepEqual(cppTeam.base_traits.sv, cppLegacy.base_traits.sv);
assert.deepEqual(cppTeam.base_traits.wp, cppLegacy.base_traits.wp);
assert.deepEqual(cppTeam.base_traits.mv, cppLegacy.base_traits.mv);
assert.deepEqual(cppTeam.base_traits.ap, cppLegacy.base_traits.ap);
assert.deepEqual(cppTeam.base_traits.sn, cppLegacy.base_traits.sn);
assert.equal(cppLegacy.name, "Team SWAT");
assert.equal(cppLegacy.desc, "No shields. Battle rifle starts. Aim for the head. 50 kills to win.");

// 2. Verify crates/h3-sim/native/swat.cpp.in @source runtime routines on WASM32.
const rt = await buildSwatRuntimeWasm(h3Source, clang, wasmLd);
const dv = new DataView(rt.memory.buffer);
const scratch = rt.swat_scratch_ptr();

const P_BASE = scratch + 0;
const P_LEADER = scratch + 32;
const P_POWERUP = scratch + 64;
const P_RESPAWN = scratch + 96;
const P_OUT_TR = scratch + 128;
const P_RESOLVED = scratch + 160;
const P_SCORING = scratch + 224;
const P_DELTA = scratch + 256;
const P_GR_PROF = scratch + 272;
const P_GR_MAX = scratch + 280;
const P_GR_OUT = scratch + 288;
const P_RESP_OUT = scratch + 304;
const P_KILLER_PEN = scratch + 320;

for (const [label, v, expectDr, expectBodyScale] of [
  ["team", pack.team, 1.5, 1 / 1.5],
  ["ffa", pack.ffa, 1.0, 1.0],
]) {
  writeTraitsPod(dv, P_BASE, v.map_override.base_player_traits);
  writeTraitsPod(dv, P_LEADER, v.slayer.leader_traits);
  writeTraitsPod(dv, P_POWERUP, v.map_override.red_powerup_traits);
  writeTraitsPod(dv, P_RESPAWN, v.respawn.respawn_player_traits);

  // Base traits assembly & evaluation
  rt.h3_swat_assemble_traits(P_BASE, P_LEADER, 0, P_POWERUP, 0, P_RESPAWN, 0, P_OUT_TR);
  rt.h3_swat_evaluate_traits(P_OUT_TR, P_RESOLVED);
  const res = readResolvedTraits(dv, P_RESOLVED);
  assert.ok(Math.abs(res.damage_resistance - expectDr) < 1e-6, `${label} damage_resistance`);
  assert.ok(Math.abs(res.body_damage_scale - expectBodyScale) < 1e-6, `${label} body_damage_scale`);
  assert.equal(res.max_shield_vitality, 0.0, `${label} no shields`);
  assert.equal(res.has_shield, false, `${label} has_shield=false`);
  assert.equal(res.headshot_immune, false, `${label} headshot_immune=false`);
  assert.equal(res.damage_modifier, 1.0, `${label} damage_modifier`);
  assert.equal(res.speed, 1.0, `${label} speed`);
  assert.equal(res.gravity, 1.0, `${label} gravity`);
  assert.equal(res.vehicle_usage, 3, `${label} vehicle_usage`);
  assert.equal(res.motion_tracker_mode, 1, `${label} motion_tracker off`);
  assert.equal(res.motion_tracker_range, 25.0, `${label} motion_tracker_range`);
  assert.equal(res.infinite_ammo, true, `${label} infinite_ammo`);
  assert.equal(res.recharging_grenades, false, `${label} recharging_grenades`);
  assert.equal(res.weapon_pickup_allowed, true, `${label} weapon_pickup_allowed`);

  // Body damage scaling (normal vs ignores_resistance)
  const scaled = rt.h3_swat_scale_body_damage(P_OUT_TR, 45.0, 0);
  assert.ok(Math.abs(scaled - 45.0 * expectBodyScale) < 1e-4, `${label} scaled body damage`);
  assert.equal(rt.h3_swat_scale_body_damage(P_OUT_TR, 45.0, 1), 45.0, `${label} ignores_resistance`);

  // Friendly fire & attacker damage modifier
  assert.equal(
    rt.h3_swat_damage_modifier_against(P_OUT_TR, 1, v.misc.teams_enabled ? 1 : 0, 0, 0, 0),
    1.0,
    `${label} friendly_fire=true teammate`
  );
  assert.equal(
    rt.h3_swat_damage_modifier_against(P_OUT_TR, 0, 1, 0, 0, 0),
    0.0,
    `${label} friendly_fire=false teammate`
  );
  assert.equal(
    rt.h3_swat_damage_modifier_against(P_OUT_TR, 0, 1, 0, 1, 0),
    1.0,
    `${label} friendly_fire=false enemy`
  );
  assert.equal(
    rt.h3_swat_damage_modifier_against(P_OUT_TR, 0, 1, 0, 0, 1),
    1.0,
    `${label} friendly_fire=false self`
  );

  // Starting grenades: SWAT grenade_count=2 -> [0,0,0,0] even when Guardian profile has [2,0,0,0]
  for (let i = 0; i < 4; i++) {
    dv.setUint8(P_GR_PROF + i, pack.starting_profile_grenades[i]);
    dv.setUint8(P_GR_MAX + i, pack.max_grenades[i]);
  }
  rt.h3_swat_starting_grenades(P_OUT_TR, P_GR_PROF, P_GR_MAX, P_GR_OUT);
  assert.deepEqual(
    [dv.getUint8(P_GR_OUT), dv.getUint8(P_GR_OUT + 1), dv.getUint8(P_GR_OUT + 2), dv.getUint8(P_GR_OUT + 3)],
    [0, 0, 0, 0],
    `${label} starting grenades must be 0`
  );

  // Red powerup (Overshield) layering preserves weapon/sensor traits and sets 2x shields + invulnerable DR
  rt.h3_swat_assemble_traits(P_BASE, P_LEADER, 0, P_POWERUP, 1, P_RESPAWN, 0, P_OUT_TR);
  rt.h3_swat_evaluate_traits(P_OUT_TR, P_RESOLVED);
  const redRes = readResolvedTraits(dv, P_RESOLVED);
  assert.equal(redRes.max_shield_vitality, 2.0, `${label} red powerup 2x shield`);
  assert.equal(redRes.has_shield, true, `${label} red powerup has_shield`);
  assert.equal(redRes.damage_resistance, 1000.0, `${label} red powerup DR`);
  assert.equal(redRes.body_damage_scale, 0.0, `${label} red powerup invulnerable body scale`);
  assert.equal(redRes.motion_tracker_mode, 1, `${label} red powerup preserves motion tracker off`);
}

// Verify grenade_count=1 attaches profile grenades [2,0,0,0] and headshot_immunity=1 sets immune=true
const modifiedTraits = structuredClone(pack.team.map_override.base_player_traits);
modifiedTraits.weapons.grenade_count = 1;
modifiedTraits.shield_vitality.headshot_immunity = 1;
writeTraitsPod(dv, P_OUT_TR, modifiedTraits);
rt.h3_swat_starting_grenades(P_OUT_TR, P_GR_PROF, P_GR_MAX, P_GR_OUT);
assert.deepEqual(
  [dv.getUint8(P_GR_OUT), dv.getUint8(P_GR_OUT + 1), dv.getUint8(P_GR_OUT + 2), dv.getUint8(P_GR_OUT + 3)],
  [2, 0, 0, 0],
  "map default grenade_count attaches profile grenades"
);
rt.h3_swat_evaluate_traits(P_OUT_TR, P_RESOLVED);
assert.equal(readResolvedTraits(dv, P_RESOLVED).headshot_immune, true, "headshot_immunity=1 sets immune");

// Slayer scoring: Team SWAT vs FFA SWAT + full synthetic medal-bonus test
writeScoringPod(dv, P_SCORING, pack.team.slayer);
rt.h3_swat_slayer_player_killed(P_SCORING, 1, 0, 0, 0, 1 << 4, 5, P_DELTA);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [1, 0], "Team SWAT kill");
rt.h3_swat_slayer_player_killed(P_SCORING, 1, 1, 0, 0, 0, 0, P_DELTA);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [0, 0], "Team SWAT suicide=0");
rt.h3_swat_slayer_player_killed(P_SCORING, 1, 0, 1, 0, 0, 0, P_DELTA);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [0, 0], "Team SWAT betrayal=0");
assert.equal(rt.h3_swat_slayer_player_assisted(P_SCORING), 0, "Team SWAT assist=0");

writeScoringPod(dv, P_SCORING, pack.ffa.slayer);
rt.h3_swat_slayer_player_killed(P_SCORING, 1, 1, 0, 0, 0, 0, P_DELTA);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [-1, 0], "FFA SWAT suicide=-1");
rt.h3_swat_slayer_player_killed(P_SCORING, 1, 0, 1, 0, 0, 0, P_DELTA);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [-1, 0], "FFA SWAT betrayal=-1");

// Synthetic medal scoring: verify assassination does NOT double-count melee, and spree triggers only on multiples of 5
writeScoringPod(dv, P_SCORING, {
  score_to_win: 50,
  kill_points: 1,
  assist_points: 2,
  death_points: -1,
  suicide_points: -2,
  betrayal_points: -3,
  leader_killed_points: 4,
  elimination_points: 5,
  assassination_points: 6,
  headshot_points: 3,
  melee_points: 2,
  sticky_points: 7,
  splatter_points: 8,
  killing_spree_points: 9,
});
assert.equal(rt.h3_swat_slayer_player_assisted(P_SCORING), 2, "custom assist");
// Melee + Assassination + Headshot + Leader + TeamElim + Spree 5 -> 1 + 6 + 3 + 4 + 5 + 9 = 28 (melee=2 skipped!)
rt.h3_swat_slayer_player_killed(
  P_SCORING,
  1,
  0,
  0,
  0,
  (1 << 0) | (1 << 1) | (1 << 4) | (1 << 5) | (1 << 6),
  5,
  P_DELTA
);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [28, -1], "medal bonus flags + spree 5");
// Melee without assassination + Sticky + Splatter + Spree 4 (not multiple of 5) -> 1 + 2 + 7 + 8 = 18
rt.h3_swat_slayer_player_killed(
  P_SCORING,
  1,
  0,
  0,
  0,
  (1 << 0) | (1 << 2) | (1 << 3),
  4,
  P_DELTA
);
assert.deepEqual([dv.getInt32(P_DELTA, true), dv.getInt32(P_DELTA + 4, true)], [18, -1], "melee+sticky+splatter spree 4");

// Respawn penalty & timer checks (30 Hz)
rt.h3_swat_respawn_penalties_and_timer(5, 5, 5, 0, 1, 0, 0, 1, 0, 0, 30, P_RESP_OUT, P_KILLER_PEN);
assert.equal(dv.getInt32(P_RESP_OUT, true), 300, "Team SWAT suicide respawn 5+5=10s=300 ticks");
rt.h3_swat_respawn_penalties_and_timer(5, 10, 10, 0, 0, 0, 0, 1, 0, 0, 30, P_RESP_OUT, P_KILLER_PEN);
assert.equal(dv.getInt32(P_RESP_OUT, true), 450, "FFA SWAT suicide respawn 5+10=15s=450 ticks");
rt.h3_swat_respawn_penalties_and_timer(5, 5, 5, 0, 1, 0, 0, 0, 0, 0, 30, P_RESP_OUT, P_KILLER_PEN);
assert.equal(dv.getInt32(P_RESP_OUT, true), 150, "Team SWAT betrayal victim respawn 5s=150 ticks");
assert.equal(dv.getInt32(P_KILLER_PEN, true), 150, "Team SWAT betrayal killer +5s=+150 penalty ticks");

// 3. Verify swat.cpp.in concatenates cleanly into the full build.rs translation unit for wasm32.
const allTemplates = [
  "bridge.cpp.in",
  "vehicle_bots.cpp.in",
  "vehicle_flip.cpp.in",
  "camera_fx.cpp.in",
  "vehicle_drive.cpp.in",
  "vehicle_flight.cpp.in",
  "follow_obstacle.cpp.in",
  "orbit.cpp.in",
  "vehicle_scout.cpp.in",
  "vehicle_chopper.cpp.in",
  "vehicle_vtol.cpp.in",
  "limb_motors.cpp.in",
  "corpse_contacts.cpp.in",
  "corpse_response.cpp.in",
  "jammer.cpp.in",
  "boarding.cpp.in",
  "vehicle_entry.cpp.in",
  "seat_ik.cpp.in",
  "seat_motion.cpp.in",
  "animation_events.cpp.in",
  "seat_root.cpp.in",
  "seat_camera.cpp.in",
  "player_look.cpp.in",
  "seat_detach.cpp.in",
  "gamepad.cpp.in",
  "stick_tracking.cpp.in",
  "swat.cpp.in",
];
const fullCppPath = path.join(workDir, "full_source_port_verify.cpp");
const fullObjPath = path.join(workDir, "full_source_port_verify.o");
writeFileSync(fullCppPath, expandTemplates(h3Source, allTemplates));
execFileSync(
  clang,
  [
    "--target=wasm32-unknown-unknown",
    "-c",
    "-O2",
    "-std=c++17",
    "-ffreestanding",
    "-fno-exceptions",
    "-fno-rtti",
    "-ffp-contract=off",
    "-fno-stack-protector",
    "-fms-extensions",
    "-Werror",
    fullCppPath,
    "-o",
    fullObjPath,
  ],
  { stdio: "pipe" }
);

console.log(
  `SWAT data & @source runtime verification passed: Team SWAT (${pack.team.bits_read}b, DR=${pack.team.resolved.damage_resistance}x, score=${pack.team.slayer.score_to_win}), FFA SWAT (${pack.ffa.bits_read}b, DR=${pack.ffa.resolved.damage_resistance}x, score=${pack.ffa.slayer.score_to_win}), team_swat_010 identical gameplay.`
);
