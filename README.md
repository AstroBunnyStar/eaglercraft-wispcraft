# eaglercraft wispcraft client

Edited by **Lunamix_**.

an eaglercraft 26.3 client with wispcraft bundled in, that i edited and host on github pages. it has a server picker and a few shortcuts that work right inside the game.

- play in the browser: <https://astrobunnystar.github.io/eaglercraft-wispcraft/>
- download the one-file client: <https://github.com/AstroBunnyStar/eaglercraft-wispcraft/releases/latest/download/eaglercraft.html>

## what's in it

- **the client:** eaglercraft 26.3 on `play.html`. if the launcher isn't your thing, that page is the game.
- **wisp and skin settings:** the Edit Profile panel (the Edit Profile icon on the title screen) holds the Wisp relay, your microsoft account controls and skin upload, preview and apply, all on one page. there is no separate wisp settings entry and no separate client settings panel.
- **in-game shortcuts:** hold `C` for 4x zoom, `G` for full bright, `R` to toggle sprint. these act on the game itself.
- **phones and touch:** touch devices get the client's own on-screen touch controls (movement pad, tap to break and place, jump/sneak buttons, chat and the game menu). the page runs in portrait or landscape, keeps the game inside the safe area of a notched phone and fits the Edit Profile panel to the screen. desktop browsers get no touch controls.
- **performance mode:** a small **Performance** button (top-left, hidden while the Edit Profile panel or mouse capture is open) offers **Auto**, **Low**, **Full** and **Reset to defaults**. Auto lowers the client settings on phones, low-memory machines (4 GB or less), software renderers and any device whose last session ran under 24 FPS, and caps the FPS limit at the measured display rate. Low does the same on any machine. Full keeps your own client settings, and Reset puts the values it changed back. Settings apply on the next page reload.
- **server picker:** the launcher can list servers and write the one you pick into `servers.dat`, so a join works without hand-editing an entry.
- **diagnose page:** `diagnose.html` is a small check page for when a school network or browser gives you grief.

## branches

| branch | shape | published at |
| --- | --- | --- |
| `main` | separate files: `index.html` launcher, `play.html` client, `wispcraft.js`, `assets.epk`, `sounds.epk` | github pages |
| `single-file` | one file: `play.html` holds the bundle, both payloads and the launcher | `eaglercraft.html` on the rolling `single-file-client` release |

`PATCHES.md` records every local change to the vendored bundle and client page. `AGENTS.md` has the rules for updating both branches, including the bit about keeping shared files identical. if you're just here to play, you don't need either.

## credits

**Editor and owner of this client and repository: Lunamix_.**

i didn't write eaglercraft or wispcraft. this client is built on other people's work:

- **Eaglercraft / EaglercraftX 1.8**: created by **lax1dude**. contributors: **ayunami2000** (bug fixes, WebRTC shared worlds and voice chat, touch support, resource packs and other client features) and **cire3** (gradle plugin and kotlin dsl work).
- **Eaglercraft 26.x rewrite (Eaglercraft 26.3, "zeus/master")**: made by **ArchMC**.
- **Wispcraft**: the client bundle and its settings ui (Wispcraft 1.0.0, `COMMITHASH 404f79c`, from the `DhyeyBG/wispcraft-injector` community fork).
- **Wisp protocol**: by **MercuryWorkshop** (`MercuryWorkshop/wisp-protocol`). wispcraft uses it to connect to java minecraft servers.

minecraft and its resources are copyright Mojang Studios / Mojang AB. this is not an official Mojang or Minecraft product.

all original work stays with the authors above. my credit covers editing, maintaining and publishing this client and repo. it does not claim the original Eaglercraft, EaglercraftX 1.8, 26.x rewrite or Wispcraft work.
