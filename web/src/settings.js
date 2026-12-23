// The on-screen labels come from the game's button-layout pane. Controls go
// to the controller profile by original table index, including Recon (0).
const $ = id => document.getElementById(id);
const KEY = "h3.controls.1";
const BUTTONS = {
  left_trigger:"LT", left_bumper:"LB", start_button:"Start", back_button:"Back", left_stick:"LS",
  right_trigger:"RT", right_bumper:"RB", x_button:"X", y_button:"Y", b_button:"B", a_button:"A",
  right_stick:"RS", d_pad:"D-pad"
};

function showLayout(data, layout) {
  const map = $("button-map");
  map.replaceChildren();
  const actions = data.layouts[layout].actions;
  for (const [key,name] of Object.entries(BUTTONS)) {
    const action = actions[key];
    // The bundled pane abbreviates these shared actions to the dual-wield
    // label. Spell out both uses and distinguish voice on this local build.
    const aliases = {
      use_left_weapon:"Grenade / Left fire", use_right_weapon:"Fire",
      swap_grenades:"Cycle grenades / Dual", bumper_jumper_swap_grenades:"Cycle grenades / Dual",
      reload:"Reload / Interact", bumper_jumper_reload:"Reload / Interact",
      boxer_lt:"Melee / Left fire", multiplayer_score:"Scoreboard",
      team_broadcast:"Team chat (unavailable)"
    };
    const row = document.createElement("div");
    row.dataset.button = key;
    const button = document.createElement("dt"), label = document.createElement("dd");
    button.textContent = action === "equipment" && key === "d_pad" ? "D-pad up" : name;
    label.textContent = aliases[action] || data.labels[action];
    row.title = data.labels[action];
    row.dataset.action = action;
    row.append(button, label);
    map.append(row);
  }
}

function setupTabs() {
  const tabs = Array.from($("settings").querySelectorAll('[role="tab"]'));
  function show(tab) {
    if (tab === $("xbox-tab") && !$("pad-art").hasAttribute("src")) $("pad-art").src = "/assets/controller.png";
    for (const row of tabs) {
      const active = row === tab;
      row.setAttribute("aria-selected", String(active));
      row.tabIndex = active ? 0 : -1;
      $(row.getAttribute("aria-controls")).hidden = !active;
    }
    $("settings").querySelector(".settings-body").scrollTop = 0;
    tab.focus();
  }
  tabs.forEach((tab, i) => {
    tab.onclick = () => show(tab);
    tab.onkeydown = e => {
      const idx = {ArrowRight:i+1, ArrowLeft:i-1, Home:0, End:tabs.length-1}[e.key];
      if (idx === undefined) return;
      e.preventDefault();
      show(tabs[(idx+tabs.length)%tabs.length]);
    };
  });
}

export function bindControlSettings(app, data) {
  setupTabs();
  let saved;
  try { saved = JSON.parse(localStorage.getItem(KEY)); } catch {}
  // Older builds wrote the obsolete default of 4 whenever the user changed
  // another option. Use the PC port's 1.0 default for that legacy value.
  if (saved && !saved.buttonLayout && saved.sensitivity === 4) delete saved.sensitivity;
  const layout = $("controller-layout"), sticks = $("stick-layout"), level = $("stick-sensitivity");
  for (const item of data.layouts) {
    const name = item.id === "button_layout_standard" ? "Recon" : item.name;
    layout.add(new Option(name, name.toLowerCase().replaceAll(" ", "_")));
  }
  data.sticks.forEach((name,i) => sticks.add(new Option(name, String(i))));
  data.sensitivity.forEach((name,i) => level.add(new Option(name, String(i+1))));
  function select(field, value, fallback) {
    field.value = String(value);
    if (field.selectedIndex < 0) field.selectedIndex = fallback;
  }
  select(layout,saved?.buttonLayout,0);
  select(sticks,saved?.sticks,0);
  select(level,saved?.sensitivityLevel,2);
  const sliders = [
    ["sensitivity","sens"], ["zoomSpeed","zoom"], ["vehicleSpeed","vehicle"], ["volume","vol"],
    ["touchSensitivity","touch-sens"]
  ];
  const touchMode = $("touch-mode");
  if (touchMode && ["auto", "on", "off"].includes(saved?.touchMode)) {
    touchMode.value = saved.touchMode;
  }
  const touchFireMode = $("touch-fire-mode");
  if (touchFireMode && ["hip", "ads", "auto"].includes(saved?.touchFireMode)) {
    touchFireMode.value = saved.touchFireMode;
  }
  const touchAdsMode = $("touch-ads-mode");
  if (touchAdsMode && ["hybrid", "tap", "hold"].includes(saved?.touchAdsMode)) {
    touchAdsMode.value = saved.touchAdsMode;
  }
  const touchAimCurve = $("touch-aim-curve");
  if (touchAimCurve && ["accel", "fixed"].includes(saved?.touchAimCurve)) {
    touchAimCurve.value = saved.touchAimCurve;
  }
  const touchGyro = $("touch-gyro");
  if (touchGyro && ["off", "scoped", "always"].includes(saved?.touchGyro)) {
    touchGyro.value = saved.touchGyro;
  }
  const checks = [
    ["invert","invert-y"], ["invertStick","invert-stick"], ["flightStick","flight-stick"],
    ["centeredCrosshair","centered-crosshair"], ["fullscreen","fullscreen-toggle"]
  ];
  for (const [name, id] of sliders) {
    if (Number.isFinite(saved?.[name])) $(id+"-slider").value = saved[name];
  }
  for (const [name, id] of checks) $(id).checked = saved?.[name] === true;
  const fsToggle = $("fullscreen-toggle");
  const fsSupported = app.fullscreenSupported ? app.fullscreenSupported() : true;
  fsToggle.disabled = !fsSupported;
  if (!fsSupported) fsToggle.checked = false;

  function apply(save) {
    const prefs = {buttonLayout:layout.value, sticks:sticks.selectedIndex, sensitivityLevel:level.selectedIndex+1};
    for (const [name, id] of sliders) {
      const slider = $(id+"-slider");
      prefs[name] = slider.valueAsNumber;
      $(id+"-val").textContent = id === "vol" ? slider.value+"%" : slider.valueAsNumber.toFixed(1);
    }
    for (const [name, id] of checks) prefs[name] = $(id).checked;
    if (app.fullscreenSupported && !app.fullscreenSupported()) prefs.fullscreen = false;
    if (touchMode) prefs.touchMode = touchMode.value;
    if (touchFireMode) prefs.touchFireMode = touchFireMode.value;
    if (touchAdsMode) prefs.touchAdsMode = touchAdsMode.value;
    if (touchAimCurve) prefs.touchAimCurve = touchAimCurve.value;
    if (touchGyro) prefs.touchGyro = touchGyro.value;
    app.fullscreenPref = prefs.fullscreen;
    app.touch?.setConfig?.({
      mode: prefs.touchMode || "auto",
      sensitivity: prefs.touchSensitivity ?? 1.4,
      fireMode: prefs.touchFireMode || "hip",
      adsMode: prefs.touchAdsMode || "hybrid",
      aimCurve: prefs.touchAimCurve || "accel",
      gyroMode: prefs.touchGyro || "off",
      requestGyroPermission: Boolean(save && prefs.touchGyro && prefs.touchGyro !== "off"),
    });
    const input = app.input;
    input.layout = layout.selectedIndex;
    input.sticks = prefs.sticks;
    input.lookLevel = level.selectedIndex;
    input.sensitivity = prefs.sensitivity;
    input.zoomSpeed = prefs.zoomSpeed;
    input.vehicleSpeed = prefs.vehicleSpeed;
    input.invertY = prefs.invert;
    input.invertStick = prefs.invertStick;
    input.flightStick = prefs.flightStick;
    input.applySettings();
    if (app.simReady) app.wasm.sim_set_centered_crosshair(prefs.centeredCrosshair);
    app.audio.setVolume(prefs.volume/100);
    if (save) {
      try { localStorage.setItem(KEY,JSON.stringify(prefs)); } catch {}
    }
  }

  app.setFullscreenPreference = (enabled, save = true) => {
    const supported = app.fullscreenSupported ? app.fullscreenSupported() : true;
    const next = supported && Boolean(enabled);
    fsToggle.disabled = !supported;
    if (fsToggle.checked !== next || app.fullscreenPref !== next) {
      fsToggle.checked = next;
      apply(save);
    }
  };

  const touchFields = [touchMode, touchFireMode, touchAdsMode, touchAimCurve, touchGyro].filter(Boolean);
  for (const field of [layout,sticks,level,...touchFields,...sliders.map(([,id])=>$(id+"-slider")),...checks.map(([,id])=>$(id))]) {
    if (field.type === "range") field.oninput = () => apply(true);
    field.onchange = () => {
      if (field === layout) showLayout(data,layout.selectedIndex);
      apply(true);
      if (field === fsToggle) app.setFullscreen?.(fsToggle.checked, { fromSetting: true });
    };
  }
  showLayout(data,layout.selectedIndex);
  apply(false);
  app.syncFullscreenUi?.();
}
