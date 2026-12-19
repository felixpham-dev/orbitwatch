# Orbitwatch

**Every active satellite, live in 3D — free in a browser tab.**

### [▶ Open Orbitwatch live](https://orbitalwatch.pages.dev)

![Orbitwatch Live mode: 17k satellites orbiting a day/night Earth, with the ISS selected](screenshots/live.webp)

Orbitwatch turns the whole active satellite catalog (≈17,000 objects, propagated with SGP4) into a living Three.js globe. Scrub time forward and backward, filter the swarm, click any satellite to trace its orbit and ground track, and see what is above your horizon right now plus the next passes over your location.

And because a sandbox is more fun with stakes, Orbitwatch is four modes in one: **LIVE** traffic, an **orbital mechanics playground** where you can fly a spacecraft around Earth and the Moon, **MOONFALL**, a grounded what-if that drops the real Moon onto Earth and shows the physics — and the aftermath — of a giant impact, and **SKYFALL**, a hypothetical intervention that brakes every satellite out of orbit.

No backend, no database, no API keys. It is a static site that runs entirely in the browser and fits comfortably on Cloudflare Pages' free tier.

---

## Four ways to explore

### 1. Live orbital traffic

- **3D Earth** — day/night shader with city lights, ocean sun glint, drifting clouds, atmosphere halo, procedural starfield and restrained bloom. Desktop loads a 4K HD Earth texture set; phones use a lightweight 2K Earth set. The Moon uses a 4K color + 2K normal map on all devices and upgrades lazily to 8K color + 4K normal (plus a tiled procedural close-up detail tile) on desktop when Moonfall opens.
- **17k satellites** — positions propagated in a Web Worker with `satellite.js` (SGP4) from an OMM/GP snapshot; colour-coded by category (**Stations, Starlink, OneWeb, Navigation, Weather, Science, Other**) with filter chips — including **None** to hide every satellite and just look at Earth.
- **Time machine** — play/pause, speeds from 1× to 1 day/s, jump back to *Now*.
- **Inspect anything** — click a point (or search / pick a row) for live altitude, speed, sub-point, period, apogee/perigee, the real ECI orbit trace and ground track.
- **Over me** — set your latitude/longitude, use browser geolocation, or click **⌖ Pick** and then the globe: live list of satellites above your horizon with elevation, compass bearing and range, plus the next 24 h passes (≥ 5°) for the selected satellite. Passes where the satellite is sunlit while your sky is dark (sun below −6°) are highlighted **Visible**.
- **Shareable views** — the Share button copies a link encoding the selected satellite, observer location, paused time and speed. State lives in the browser, and your location is stored in `localStorage` only.

### 2. ORBITAL Sandbox

![ORBITAL Sandbox with orbit editor, mission picker and live telemetry](screenshots/sandbox.webp)

Switch **LIVE → SANDBOX** to fly a demo vessel on two-body Kepler segments around Earth and the Moon, patched at the Moon's sphere of influence (66,100 km).

- Pick a launch site for a due-east 400 km insertion, or shape the conic with the orbit editor (perigee, apogee, inclination, RAAN, argument of perigee, true anomaly).
- Plan an impulsive burn on a future maneuver node (prograde / normal Δv, cyan preview conic), warp to it (auto-stops at the node and at SOI crossings), burn against a finite Δv budget, and chase a real catalog target such as the ISS with live range / relative-speed readouts.
- Six missions — **Orbit 101, Polar orbit, Geostationary, Deorbit burn, Catch the ISS, Lunar encounter** — lock the orbit editor, enforce a Δv budget and store personal bests in `localStorage`.
- An optional **Tutorial** button opens a 7-step walkthrough (controls, maneuver nodes, mission recipes, targets, Moon patched conics); it never opens on its own.

Simplified physics on purpose: spherical Earth and Moon, low-precision Keplerian Moon ephemeris, no atmosphere, staging or drag; one burn node at a time.

### 3. MOONFALL — a hypothetical lunar impact

![MOONFALL: the tidally stretched Moon two minutes before contact](screenshots/moonfall-tidal-stress.webp)

MOONFALL starts from the **real current lunar state** (Brown lunar theory via `astronomy-engine`, true-equator-of-date frame, Earth GMST and Sun) and asks one question: *what if a retrograde brake of ~0.85 km/s dropped the Moon onto a canonical ~45° Earth-impacting transfer?*

- **Physics first.** Perigee is solved numerically for 45° incidence from local vertical. Contact happens at ~9.88 km/s Earth-centred (~9.5 km/s ground-relative), 8,108 km from Earth's centre. Equilibrium tide uses the body response h₂H (h₂ = 0.61): ~0.22 m today, growing to ~23 km at contact.
- **Tidal stress, not instant shattering.** Following the giant-impact picture, the Moon stays coherent to contact: tidal locking orients its near side toward Earth, while it stretches into a teardrop with glowing tidal cracks. The fluid Roche limit (18,400 km) is shown as an idealised reference; the rigid-body idealisation (~9,500 km) is reached only moments before impact.
- **A living HUD.** Live distance, speed, impact site, tide h₂H, fluid Roche state, timeline, cinematic auto camera (drag to take over; **Auto cam** resumes), smooth ~22 s auto pacing, and pause/resume through the entire fall *and* aftermath. An impact rumble is synthesised in Web Audio on the brake click (respects `prefers-reduced-motion`).
- **Ground POV.** Toggle **Ground POV** to switch from orbit view to a fixed observer on land at ground level — placed at the computed impact point when it is on land, otherwise snapped to the nearest 1° land cell from Natural Earth (never user-selectable). A stylised procedural biome horizon (mountain ridge, plains, or a generic city skyline) is chosen deterministically from the observer coordinates, with matching foreground ground texture; the camera keeps the horizon in frame while the Moon is small, then pans up as it looms. The Moon is drawn at true angular size and spherical shape against a true-day/night sky, with normal-map relief, a crisp airless terminator, and a tiled procedural regolith/crater detail layer that stays sharp as the camera closes to a few km altitude (desktop upgrades to NASA's 8K LROC color and 4K LOLA-derived normal maps on entering Moonfall). POV Auto pacing slows the final approach so the Moon grows from ~0.5° to filling the sky, with slight tidal cracks visible. At contact the feed whites out into an ember sky with a contact plate; switch back to **Orbit view** for the re-entry/aftermath camera. Copy states the assumptions: horizon/terrain, close-up surface detail, sky and flash are stylised; the horizon is generic rather than the real place; Earth's rotation during the ~5-day fall is not shown; at sea the vantage is the nearest land rather than ground zero; and an observer at the impact point would not survive contact.

At contact the Moon shatters. Earth's crust breaks into warped Voronoi basalt rafts over a blackbody-graded magma ocean with thin glowing rifts and an impact melt pool, while steam clouds and a warm atmosphere pulse and decay. Twenty-six thousand molten ejecta particles die on atmospheric return, irregular smoke and vapour puffs drift off, 96 matte rock and Moon chunks follow ballistic arcs that can never tunnel the crust, and a 9,000-streak Keplerian debris disk shears out around the planet.

![MOONFALL contact: fireball, molten ejecta and shattered Moon rocks](screenshots/moonfall-contact.webp)

![MOONFALL aftermath: cooling basalt rafts, glowing rifts and a debris disk](screenshots/moonfall-aftermath.webp)

**What is real, and what is not.** The brake itself is a hypothetical external intervention. The tidal bulge is exaggerated ×10 for visibility (capped at 0.1 Earth radii), and the crust plates, chunks, plume, lava shader and debris disk are a stylised visualisation — not a hydrocode simulation. Earth is *not* destroyed: the impact speed is below escape velocity, so the planet survives and becomes a global magma ocean, as shown. The in-app **What is real** panel states the observed, computed and illustrative parts for every run.

### 4. SKYFALL — the sky falls. Earth stays.

![SKYFALL before the brake: the catalogued satellites around a day/night Earth](screenshots/skyfall-catalog.webp)

SKYFALL starts from the real active catalog (16,966 objects in the current snapshot), with each valid object propagated by SGP4 at this moment, and asks: *what if a hypothetical intervention braked every satellite onto a re-entry trajectory?*

- **Per-object deorbit burn.** Every valid object gets its own retrograde tangential brake targeting an 80 km perigee — from a few m/s for orbits already near the target to ~1.6 km/s for high orbits — and then falls on a two-body Kepler ellipse. LEO satellites re-enter within ~40–50 minutes; the long-period high-orbit tail stretches to ~55 hours.
- **A 42-second, four-beat visualisation.** Auto pacing compresses the whole fall, including the slow tail, into a cinematic ~42 s run: intact catalog → brake → sky burns with warm re-entry streaks → limb pass → quiet orbit. Drag the globe to take over the camera; **Auto cam** resumes, or switch it off. Pause/play and speeds (1 min/s, 10 min/s, 1 h/s) let you explore; **Reduce motion** (and `prefers-reduced-motion`) replaces streaming trails and camera moves with three clean static frames.
- **Hero re-entries and markers.** Ten deterministic hero objects (large stations, telescopes, high-orbit satellites and heavy rocket bodies) get illustrative breakup flashes and fragments; survivor markers show computed entry points, not landing forecasts. A timeline and live metrics track tracked/valid SGP4 states, re-entries, estimated surviving debris mass, energy, and the comparison with MOONFALL (~10¹⁶× smaller).
- **Honest numbers.** Catalog launch mass (~13,000 t) and surviving debris (~960 t) are order-of-magnitude estimates (±2–3×). Re-entry energy is ~1×10¹⁴ J ≈ 100 kt TNT, spread across the upper atmosphere over hours — not one explosion. In the quiet end state the HUD reads **“0 in orbit · Earth still here.”**

![SKYFALL cascade: warm re-entry streaks across a night-side Earth](screenshots/skyfall-cascade.webp)

![SKYFALL quiet orbit: an empty Earth with city lights still on](screenshots/skyfall-quiet.webp)

**What is real, and what is not.** The catalog, SGP4 states, GMST orientation, rotation of the Earth and per-object Kepler trajectories are computed. The brake itself is a hypothetical capability. Collisions, debris cascades, ablation physics and service loss are not modelled; masses, energy and survivors are estimates; hero bursts, fragments and survivor markers are illustrative. Skyfall hides pass predictions while satellites are no longer in stable orbit. The in-app **What is real** panel separates Observed / Computed / Estimated / Illustrative.

---

## Quick start

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # typecheck + production bundle in dist/
npm run preview      # serve dist/ on http://localhost:4173
npm run check        # assert-based self-check of orbit math, catalog, transforms, Moonfall/Skyfall
npm run fetch:sats   # refresh public/data/satellites.json from CelesTrak
```

Node 22+ is recommended (`scripts/fetch-satellites.mjs` and `scripts/selfcheck.mjs` import TypeScript modules directly via Node's native type stripping).

## Deploy to Cloudflare Pages (free)

Dashboard → **Workers & Pages → Create → Pages**, connect this repo:

| Setting | Value |
| --- | --- |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Environment variables | none |

Or from the CLI:

```bash
npm run build
npx wrangler pages deploy dist --project-name orbitalwatch
```

`wrangler.toml` already sets `pages_build_output_dir = "dist"`. `public/_headers` marks hashed `/assets/*` immutable and caches textures/data. Everything is static: no Functions, no D1, no R2 required (largest file: `satellites.json` ≈ 7.2 MB, well under the 25 MiB/file limit; Cloudflare compresses it on the edge).

## Data refresh

`public/data/satellites.json` is a trimmed snapshot of CelesTrak GP data (`GROUP=active,stations`, OMM JSON). Refresh it periodically:

```bash
npm run fetch:sats
```

- CelesTrak rate-limits re-downloads of unchanged GP data (HTTP 403 *"GP data has not updated since your last successful download"*). The script merges into the existing snapshot, so a partial refresh (one group refused) never drops satellites; if nothing was fetched it keeps the old file and exits 0.
- `npm run check` uses the snapshot timestamp and ISS elements — run it after refreshing, or if the snapshot gets very old.
- For a hands-off setup, run `npm run fetch:sats` on a daily GitHub Actions schedule and let Cloudflare Pages rebuild on commit.

## Architecture

```
index.html               HUD markup (panels, time bar, loading overlay, Moonfall and Skyfall panels)
src/main.ts              app state, UI wiring, main loop, worker I/O, Moonfall UI/audio, Skyfall mode wiring
src/scene.ts             Three.js scene: Earth/Moon shaders, POV biome terrain, satellite points, sandbox/impact FX, Skyfall trails/FX/camera
src/worker.ts            Web Worker: json2satrec init, bulk SGP4 positions, details, visible-now, passes, skyfallInit
src/moonfall/sim.ts      real lunar state, 45°-entry transfer solve, tides, Roche limits, impact site
src/moonfall/pov.ts      fixed ground-POV land vantage, Moon angular size, deterministic terrain-biome picker
src/moonfall/landMask.ts 1° land/water bitmask rasterised from Natural Earth 1:50m land (public domain)
src/skyfall/sim.ts       deterministic brake-to-80 km re-entry scenario: masses, entry events, energy, survivors
src/skyfall/orbit.ts     targeted retrograde brake, two-body helpers, GMST/ECEF, horizon footprint
src/skyfall/mass.ts      launch-mass estimates by name/category (±2–3×)
src/skyfall/hero.ts      deterministic hero/fragment selection and survivor marker sampling
src/skyfall/trailLayer.ts GPU instanced re-entry trail ribbons (HDR shader, desktop/mobile caps)
src/skyfall/fxLayer.ts   pooled hero burst/fragment sprites and Earth-local survivor markers
src/skyfall/controller.ts Skyfall clock/state machine, timeline/metrics, Auto cam, reduced motion
src/sandbox/physics.ts   Kepler propagation, J2 secular rates, burns, conics, SOI patching
src/sandbox/challenges.ts six missions, evaluation and personal-best helpers
src/lib/orbitMath.ts     coordinate conventions, sun direction helper, formatting
src/lib/shareState.ts    URL state encode/decode for shareable views
src/lib/categories.ts    name-based category heuristic + palette
src/types.ts             shared message/catalog types
scripts/                 catalog fetch + assert-based self-check (254 assertions)
public/textures/         low-res fallback Earth maps; hd/ has the 4K Earth set and 4K/8K Moon color, normal and detail tiles
public/data/             catalog snapshot (generated)
screenshots/             demo captures for this README
```

Coordinate conventions (covered by `npm run check`):

- Satellites and orbit lines live in the ECI frame mapped to scene axes `(x, z, −y)` in Earth radii, so ECI north (+z) is Three.js +Y.
- The Earth group is rotated by `rotation.y = GMST`; ground markers use `latLonToEarthLocal`, matching `SphereGeometry` equirectangular UVs. `eciToGeodetic` → lat/lon round-trips with the sub-point.
- Sun direction comes from `satellite.sunPos(jday)`; the Earth shader mixes day/night textures around the terminator.
- Moonfall uses DE440 GM values, IUGG mean Earth radius (6,371.0088 km) and true-of-date Moon state, so the fall and impact site follow the real sky at the moment you press Brake.
- Skyfall starts from SGP4 ECI states at the current epoch, then propagates each braked object with two-body Kepler motion in ECI; entry latitude/longitude rotates the state to ECEF with GMST. Its trail vertices stay in the same ECI scene frame as LIVE.
- Moonfall's ground POV places the observer at the computed contact point in the real-Earth frame (or the nearest 1° Natural Earth land cell) and fixes the local horizon to that contact-time orientation; the ~5-day fall's Earth rotation is intentionally not animated in POV. The Moon's view direction/size come from the real two-body state, shown without the orbit view's illustrative ×10 tidal stretch. The biome horizon (`plain` / `mountain` / `city`) is a deterministic function of the observer coordinates, not real land cover, elevation or skyline.

Why a snapshot and a worker: no runtime calls to third-party APIs (CelesTrak, NASA, etc.), predictable cost, and 17k SGP4 propagations stay off the main thread. Positions are refreshed ~10×/s; details, passes and visible-now are computed on demand.

## Limits & honesty

- SGP4 is fitted to each element set; accuracy drifts over days after the snapshot epoch — refresh the snapshot for best accuracy.
- The globe treats Earth as a sphere (WGS84 geodetic vs geocentric latitude differs ~0.2° max) — fine for a visual tracker, not for antenna pointing.
- **Over me** lists all catalogued objects above the horizon, including high-altitude navigation/GEO satellites — not only visually bright passes. It is hidden in SKYFALL, where objects are no longer in stable orbit.
- SGP4 outliers (corrupt elements) are hidden beyond 10 Earth radii.
- Sandbox uses simplified two-body patched-conic physics; Moonfall and Skyfall are deterministic two-body scenarios with illustrative visuals, not validated impact or ablation models. Skyfall's targeted brake is hypothetical, and its mass/energy/survivor figures are order-of-magnitude estimates; collisions, debris cascades and service loss are not simulated. Moonfall's ground POV is a fixed-observer illustration: the biome horizon and ground texture, close-up procedural regolith/crater detail, ground flash/ember sky and tidal cracks are stylised; the horizon is not the real place, and its Auto pacing is slowed near contact for readability.
- No accounts; observer location stays in your browser.

## Roadmap

- **Sandbox / Moonfall next:** multi-node maneuver queue, finite-burn ascent, selectable Moonfall scenarios (grazing impact, flyby) and a performance pass on low-end GPUs/mobile.
- **Skyfall follow-ups:** natural-decay / thrusters-off variant and camera tracking of hero breakups (currently fixed limb beat).
- 2D fallback list, constellation groups (Starlink shells), timezone-aware pass export.

## Attribution & licenses

- Orbit propagation: [satellite.js](https://github.com/shashwatak/satellite-js) (MIT).
- Catalog: CelesTrak GP data (OMM JSON) — credit CelesTrak; snapshot committed for offline/free static hosting.
- Earth base textures: NASA imagery via [three.js](https://threejs.org) r187 examples (public domain / three.js repository).
- HD texture set (`public/textures/hd/`): NASA Blue Marble Earth map, NASA SVS LROC Moon color (4K and lazy 8K) and derived NASA LOLA lunar normal maps (2K and lazy 4K) (public domain), Solar System Scope Earth night/clouds/specular/normal maps (CC BY 4.0), and original procedural Moon close-up detail tiles generated for OrbitWatch. Full sources, modifications and license notices are in [CREDITS.md](public/CREDITS.md) and `public/textures/hd/MANIFEST.json`. Orbitwatch is not affiliated with or endorsed by NASA or Solar System Scope.
- Lunar ephemeris: [astronomy-engine](https://github.com/cosinekitty/astronomy) (MIT), Brown lunar theory.
- Ground-POV land mask: [Natural Earth](https://www.naturalearthdata.com/) 1:50m land polygons (public domain), rasterised offline to a 1° bitmask; used only to keep the fixed vantage on land. The POV horizon biome and close-up regolith/crater detail tile are procedural OrbitWatch artwork, not Earth/Moon survey data.
- 3D engine: [three.js](https://threejs.org) (MIT). Build: Vite (MIT), TypeScript (Apache-2.0).
- Skyfall visuals are procedural (no new third-party textures or audio); launch-mass estimates are order-of-magnitude figures from public spacecraft specifications, not an official catalog.
- Code in this repository: MIT.

*LIVE, Sandbox and Moonfall screenshots were captured from the live site on 2026-12-16; Skyfall screenshots are from the production build on 2026-12-18.*
