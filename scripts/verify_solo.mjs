import assert from "node:assert/strict";
import {inBrowser} from "./browser_session.mjs";

process.env.H3_VERIFY_SOLO = "1";
await inBrowser(async ({cdp, load, until}) => {
  await load("?map=guardian&bots=1");
  assert(await cdp.evaluate("document.getElementById('multiplayer-btn').hidden"));
  for (const [method, path] of [["GET","rooms"],["GET","ABCDE"],["DELETE","ABCDE"]]) {
    const origin = await cdp.evaluate("location.origin");
    const response = await fetch(origin + "/multiplayer/" + path, {method});
    assert.equal(response.status,404);
  }
  assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,1)"));
  const state = await until(s=>s.hud?.tick > 5, "local match");
  assert.equal(state.hud.scoreboard.length, 2);
  console.log("Solo mode passed with one bot and disabled multiplayer routes");
});
