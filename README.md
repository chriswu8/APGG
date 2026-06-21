# APGG — Animal & Plant Guessing Game

A private, chat-based **20-questions** game for two people (built for a
long-distance couple). One player is the **Keeper** and secretly picks an animal
or plant from a curated catalog; the other is the **Guesser** and asks free-text
yes/no questions, then makes a final guess. Roles swap each round.

Same architecture as the sibling **Wurdle** project: a zero-dependency Node HTTP
server that is authoritative for all game state, a static mobile-first front-end,
live co-op sync by ~2s polling, and a Capacitor Android wrapper that live-loads
the UI from the PC over Tailscale.

## How a round works

1. One player **creates a room** and gets a short join code (e.g. `K7QM`); the
   partner **joins with that code**. Each picks a display name — no accounts.
2. The **Keeper** picks a mode (🐾 Animal / 🌿 Plant), searches the catalog by
   common name, and secretly selects an entry. The secret + its full catalog data
   live only on the server and are sent only to the Keeper.
3. The **Guesser** types yes/no questions ("Does it have fur?", "Can it fly?").
   The Keeper answers with quick-tap buttons (**Yes / No / Sort of / Not sure /
   I don't know**) and/or a free-text reply. Everything streams to both phones as
   a chat thread.
4. To answer accurately, the Keeper (only) sees the secret's **phylogeny**,
   **profile**, and **good clue**.
5. The Guesser submits a **final guess** any time (ideally picked from catalog
   search). Correct → round won, full entry revealed to both, result recorded.
   Wrong → keep going.
6. The Keeper can **Reveal / give up** to end the round.
7. Roles swap; either player starts the next round.

The secret is never sent to the Guesser. It is spliced into a response only by a
single `viewFor(room, viewerId)` function — for the Keeper mid-round, or for both
once the round ends — so no endpoint can leak it by accident.

## Stats

The **Stats** tab shows each player's guesser win-streak, best streak, solve
rate, and — the headline quality metric — the **fewest questions** used on a
solve (lower is sharper). A full round history lists mode, secret, who guessed,
questions used, and win/give-up.

## The catalogs

`AnimalGuessingCatalog.txt` (145 entries) and `PlantGuessingCatalog.txt` (160
entries) share one format parsed by `lib/catalog.js`:

```
### <Common name>.
Phylogeny. Kingdom > Phylum > Class > Order > Family > Genus > species.
Profile. <range, diet, habits, facts, status>.
Game notes. Good clue: <hint>.   (or "Pair carefully with …")
```

Each entry parses to `{ name, phylogeny[], speciesBinomial, profile, gameNotes,
goodClue }`. Verify the parse any time with:

```sh
npm run check:catalog
```

## Run it

```sh
npm start          # node server.js — APGG on http://localhost:3100
npm run check:catalog
node test/flow-test.js     # end-to-end flow + secret-redaction test
node test/reveal-test.js   # give-up / reveal flow
node test/notify-test.js   # turn-notifications (needs PORT=3199 APGG_PRESENCE_MS=0 node server.js)
```

State persists to `data/state.json` (rooms, players, rounds, history). Back it up
if you don't want to lose history; there are no destructive operations.

## Turn notifications (ntfy)

Get a buzz on your phone when it's your turn — even with APGG closed — so you can
play asynchronously across time zones. Uses [ntfy](https://ntfy.sh) (free, no
account); the server publishes to each player's private topic via built-in
`https` (still zero npm deps).

Each player, once: open APGG → tap the **🔔** in the top bar → **Turn on
notifications** → install the **ntfy** app → subscribe to the topic shown →
**Send test**. After that the server pings *the other* player when it's their
turn (question asked, answer given, secret set, give-up, reveal, win, new round,
partner joined).

- The secret is **never** included in a notification sent to the guesser before
  the reveal.
- A player who's actively in the app (polled within `APGG_PRESENCE_MS`, default
  25 s) isn't buzzed — they'll see it live. Set `APGG_PRESENCE_MS=0` to always notify.
- Topics are server-generated and unguessable (`apgg-<random>`); only your own
  topic is ever sent to your device. Self-host ntfy by setting `NTFY_HOST`.

## Set up your own copy (with Tailscale)

APGG has no accounts, no cloud, and no secrets to configure — you host the
server on your own PC and reach it from your phones over
[Tailscale](https://tailscale.com) (a free WireGuard mesh that works at home and
long-distance). Nothing is exposed to the public internet.

1. **Install Tailscale** on your PC and each phone, all signed into the *same*
   tailnet. Find your PC's Tailscale IP with `tailscale ip -4` (looks like
   `100.x.y.z`).
2. **Run the server** on the PC: `npm start` (Node 18+, no dependencies). It
   listens on port `3100`.
3. **Play in a browser** right away at `http://<your-tailscale-ip>:3100` on
   either phone — that's the whole game. (Or `http://localhost:3100` on the PC.)
4. **(Optional) Install the Android app** for a home-screen icon and turn
   notifications — see below.

> The server address lives in one place: `mobile/capacitor.config.json` (created
> from `mobile/capacitor.config.template.json`). The served pages figure out
> their own address automatically, so there's no IP hardcoded anywhere else.

## Android app (Capacitor)

```sh
cd mobile
cp capacitor.config.template.json capacitor.config.json   # then set server.url to your Tailscale IP:3100
npm install
node build-icons.js && npx capacitor-assets generate --android   # app icon + splash
npm run sync                 # copy ../public -> www, set API base, cap sync
cd android
./gradlew.bat assembleDebug  # APK at app/build/outputs/apk/debug/app-debug.apk
```

Toolchain: JDK 21, Android SDK (platforms;android-36, build-tools;36.0.0),
Capacitor 8.4.0 / AGP 8.13 / Gradle 8.14.3, compileSdk/targetSdk 36, minSdk 24,
`usesCleartextTraffic=true` (the app loads its UI over plain HTTP from your PC).
Once built, the server also hosts the APK + an install page at
`/APGG.apk` and `/install.html` so phones can install over Tailscale.
Front-end edits are live-loaded — cold-restart the app (no rebuild); server
changes need a server restart.

## Auto-start the server at logon

```powershell
powershell -ExecutionPolicy Bypass -File register-apgg-task.ps1
```

Registers an `APGGServer` scheduled task that starts the hidden server at logon
and restarts it on crash. Coexists with Wurdle's `WurdleServer` task.

## Files

```
server.js                  # the server (rooms, rounds, chat, secret redaction, stats)
lib/catalog.js             # catalog parser (run directly to verify counts)
AnimalGuessingCatalog.txt  # 145 animal entries
PlantGuessingCatalog.txt   # 160 plant entries
public/                    # the front-end (HTML/CSS/JS, manifest, icon) — single source of truth
test/flow-test.js          # two-client end-to-end test incl. the redaction invariant
data/state.json            # created at runtime: rooms, players, rounds, history
mobile/                    # Capacitor Android wrapper (live-loads public/ from the server)
start-apgg.vbs             # launches the server with no console window
register-apgg-task.ps1     # registers the APGGServer logon task
```

`APP_VERSION` (in `public/app.js`, shown small on the Stats tab) is bumped on
front-end changes so you can confirm a device pulled a live update.
