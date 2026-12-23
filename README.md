# Eaglercraft Wispcraft client

Edited by **Lunamix_** .

This repository hosts an Eaglercraft 26.3 client with the Wispcraft bundle, a server picker and
three client-side shortcuts that act on the game itself (hold `C` for 4x zoom, `G` for full bright,
`R` for toggle sprint). There is no separate client settings panel. The Wispcraft Settings tab on
`play.html` holds the Wisp relay and Microsoft account controls and the skin upload, preview and
apply controls on one page.

- Live launcher: https://astrobunnystar.github.io/eaglercraft-wispcraft/
- One-file download: https://github.com/AstroBunnyStar/eaglercraft-wispcraft/releases/latest/download/eaglercraft.html

## Branches

| branch | shape | published at |
| --- | --- | --- |
| `main` | separate files: `index.html` launcher, `play.html` client, `wispcraft.js`, `assets.epk`, `sounds.epk` | GitHub Pages |
| `single-file` | one file: `play.html` holds the bundle, both payloads and the launcher | `eaglercraft.html` on the rolling `single-file-client` release |

`PATCHES.md` records every local change to the vendored bundle and client page. `AGENTS.md` records
the rules for updating both branches.

## Credits

**Editor and owner of this client and repository: Lunamix_ (in-game name th3enforcer).**

Original work and credits that this client is built on:

- **Eaglercraft / EaglercraftX 1.8** - created by **lax1dude**. Contributors: **ayunami2000**
  (bug fixes, WebRTC shared worlds and voice chat, touch support, resource packs and other client
  features) and **cire3** (Gradle plugin and Kotlin DSL work).
- **Eaglercraft 26.x rewrite (Eaglercraft 26.3, "zeus/master")** - made by **ArchMC**.
- **Wispcraft** - the client bundle and its settings UI (Wispcraft 1.0.0, `COMMITHASH 404f79c`,
  from the `DhyeyBG/wispcraft-injector` community fork).
- **Wisp protocol** - by **MercuryWorkshop** (`MercuryWorkshop/wisp-protocol`), used by Wispcraft
  to connect to Java Minecraft servers.

Minecraft and its resources are copyright Mojang Studios / Mojang AB. This is not an official
Mojang or Minecraft product.

All original work stays with the authors named above. Lunamix_'s credit covers editing, maintaining
and publishing this client and repository; it does not claim the original Eaglercraft, EaglercraftX
1.8, 26.x rewrite or Wispcraft work.
