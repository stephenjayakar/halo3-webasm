# Halo 3 WebAssembly

Run the Rust port in a browser with **up to seven bots**, 11 multiplayer maps, custom rules and local multiplayer. Bots use the supplied game code for combat, driving and objectives. Easy gives you extra reaction time in SWAT.

## Run locally

Use Windows x64. [Set up the tools, reference source, H3EK and MCC](BUILD.md) first. No game assets or compiled binaries are included.

```powershell
python build.py
python scripts/serve.py
```

Open [localhost:8088](http://localhost:8088). Local rooms use Node and WebSockets. **No Cloudflare, OAuth or keys required.**

| Feature | Turn it on or off |
| --- | --- |
| Bots | Lobby → Bots → None or 1–7. Choose Easy through Mythic. |
| Multiplayer | Multiplayer → Create or Join. Use `python scripts/serve.py --solo` to hide rooms and disable the relay. |
| Rules | Game Options → Use once or Save & use. Select a stock preset to reset. |
| Forge | Select Forge locally. Choose a match mode to leave it. |
| Touch and gyro | Settings → Touch controls → Auto, Always on or Off. Gyro has its own switch. |
| Sound and aim | Press M to mute or unmute. Settings controls sensitivity, button layout and centered crosshair. |
| Extra modes | [Enable Gun Game and One in the Chamber](BUILD.md#optional-inputs) with your own scripts. |

Read the [amended upstream license](LICENSE) before use. Keep generated data local.

# Known Issues
* Main Menu has a CSS bug that covers numBots
* Forge doesn't work right now
* Some objects, like traffic cones, don't have physics
* Mobile support is untested

# Attributions
* halo 3 decomp: https://github.com/summers-aaron/halo-3
* Halo 3
