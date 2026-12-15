# Orbitwatch

**Every active satellite, live in 3D — free in a browser tab.**

**Live:** https://orbitalwatch.pages.dev

Orbitwatch propagates the whole active satellite catalog (≈17,000 objects, SGP4) on a Three.js globe. Scrub time forward and backward, filter the swarm, click any object to trace its orbit and ground track, and see which satellites are above your horizon right now plus the next passes over your location.

No backend, no database, no API keys. It is a static site that runs entirely in the browser and fits comfortably on Cloudflare Pages' free tier.

## Features

- **3D Earth** — day/night shader with NASA city lights, sun glint, cloud layer, atmosphere halo, procedural starfield, bloom.
- **17k satellites** — positions propagated in a Web Worker with `satellite.js` (SGP4) from an OMM/GP snapshot; colour-coded by category (Stations, Starlink, OneWeb, Navigation, Weather, Science, Other) with filter chips, including **None** to hide every satellite and just look at Earth.
- **Time machine** — play/pause, speeds from 1× to 1 day/s, jump back to *Now*.
- **Inspect anything** — click a point (or search / pick a row) for live altitude, speed, sub-point, period, apogee/perigee, the real ECI orbit trace and ground track.
- **Over me** — set your latitude/longitude, use browser geolocation, or click **⌖ Pick** then the globe: live list of satellites above your horizon with elevation, compass bearing and range, plus the next 24 h passes (≥ 5°) for the selected satellite. Passes where the satellite is sunlit while your sky is dark (sun below −6°) are highlighted **Visible**.
- **Shareable views** — the Share button copies a link encoding the selected satellite, observer location, paused time and speed; state still lives in the browser, and your location is stored in `localStorage` only.
- **ORBITAL Sandbox (preview)** — switch **LIVE → SANDBOX** to fly a demo vessel on two-body Kepler segments around Earth and Moon, patched at the Moon's sphere of influence (66,100 km). Pick a launch site for a due-east 400 km insertion, or shape the conic with the orbit editor (perigee, apogee, inclination, RAAN, argument of perigee, true anomaly). Plan an impulsive burn on a future maneuver node (prograde / normal Δv, cyan preview conic), warp to it (auto-stops at the node and at SOI crossings), burn against a finite Δv budget, and chase a real catalog target such as the ISS with live range / relative-speed readouts. Six missions (**Orbit 101, Polar orbit, Geostationary, Deorbit burn, Catch the ISS, Lunar encounter**) lock the orbit editor, enforce a Δv budget and store personal bests in `localStorage`. An optional **Tutorial** button in the sandbox panel opens a 7-step walkthrough (controls, maneuver nodes, mission recipes, targets, Moon patched conics); it never opens on its own. Simplified physics: spherical Earth and Moon, low-precision Keplerian Moon ephemeris, no atmosphere, staging or drag; one burn node at a time (`docs/PLAN.md` Phase B).
- **MOONFALL (hypothetical impact)** — a third mode that starts from the real current lunar state (Brown lunar theory via `astronomy-engine`, true-equator-of-date frame, Earth GMST and Sun) and asks: what if a retrograde brake (≈0.8 km/s) dropped the Moon onto an Earth-impacting two-body transfer? It computes the ~5-day fall, contact time, impact coordinates, ~9.9 km/s impact speed and equilibrium tide growth (from ~0.3 m to tens of km), with a live HUD, timeline, cinematic auto camera (drag to take over; **Auto cam** resumes), and tidal deformation of Earth and clouds. Following the giant-impact picture, the rigid Moon is not torn apart by the fluid Roche limit (18,400 km): it stretches and glows with tidal cracks until contact, while the ~9,500 km rigid-body limit is reached only moments before impact. At contact it shatters: Earth's crust breaks into cooling raft plates over a glowing magma ocean with hot fracture edges, a burning atmosphere, 140 tumbling crust/Moon chunks, 1,500 soft vapour-plume blobs, ~26k molten ejecta particles and a rotating 7,000-point warm debris disk, plus flash, shockwave, camera pullback/shake and a synthesised impact rumble (Web Audio, after the brake click). Honest limits: the brake is a hypothetical external intervention, the tidal bulge visual is exaggerated ×120, and the crust plates, chunks, plume, lava shader and ejecta disk are a stylised visualization — not a hydrocode simulation; Earth is not destroyed (impact speed is below escape velocity), it becomes a global magma ocean as shown.

## Quick start

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # typecheck + production bundle in dist/
npm run preview      # serve dist/ on http://localhost:4173
npm run check        # assert-based self-check of orbit math, catalog, transforms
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
index.html            HUD markup (panels, time bar, loading overlay)
src/main.ts           app state, UI wiring, main loop, worker I/O
src/scene.ts          Three.js scene: Earth shaders, stars, satellite points, orbit/ground lines, bloom, picking
src/worker.ts         Web Worker: json2satrec init, bulk SGP4 positions, details, visible-now, pass prediction
src/lib/orbitMath.ts  coordinate conventions, sun direction helper, formatting
src/lib/categories.ts name-based category heuristic + palette
src/types.ts          shared message/catalog types
scripts/              catalog fetch + self-check
public/textures/      NASA Earth maps (via three.js r187 examples)
public/data/          catalog snapshot (generated)
```

Coordinate conventions (covered by `npm run check`):

- Satellites and orbit lines live in the ECI frame mapped to scene axes `(x, z, −y)` in Earth radii, so ECI north (+z) is Three.js +Y.
- The Earth group is rotated by `rotation.y = GMST`; ground markers use `latLonToEarthLocal`, matching `SphereGeometry` equirectangular UVs. `eciToGeodetic` → lat/lon round-trips with the sub-point.
- Sun direction comes from `satellite.sunPos(jday)`; the Earth shader mixes day/night textures around the terminator.

Why a snapshot and a worker: no runtime calls to third-party APIs (CelesTrak, NASA, etc.), predictable cost, and 17k SGP4 propagations stay off the main thread. Positions are refreshed ~10×/s; details/passes/visible-now are computed on demand.

## Known limitations (MVP)

- SGP4 is fitted to each element set; accuracy drifts over days after the snapshot epoch — refresh the snapshot for best accuracy.
- The globe treats Earth as a sphere (WGS84 geodetic vs geocentric latitude differs ~0.2° max) — fine for a visual tracker, not for antenna pointing.
- "Over me" lists all catalogued objects above the horizon, including high-altitude navigation/GEO satellites — not only visually bright passes, and no sunlit/darkness check.
- SGP4 outliers (corrupt elements) are hidden beyond 10 Earth radii.
- No URL-encoded state or accounts; location is local-only.

## Roadmap

- **Sandbox / Moonfall next:** multi-node maneuver queue, finite-burn ascent, more Moonfall scenarios (flyby, grazing impact) and a performance pass on low-end GPUs/mobile.
- 2D fallback list, constellation groups (Starlink shells), timezone-aware pass export.

## Attribution & licenses

- Orbit propagation: [satellite.js](https://github.com/shashwatak/satellite-js) (MIT).
- Catalog: CelesTrak GP data (OMM JSON) — credit CelesTrak; snapshot committed for offline/free static hosting.
- Earth and Moon textures: NASA imagery via [three.js](https://threejs.org) r187 examples (public domain / three.js repository).
- Lunar ephemeris: [astronomy-engine](https://github.com/cosinekitty/astronomy) (MIT), Brown lunar theory.
- 3D engine: [three.js](https://threejs.org) (MIT). Build: Vite (MIT), TypeScript (Apache-2.0).
- Code in this repository: MIT.
