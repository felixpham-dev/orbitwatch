# Credits and Licenses

OrbitWatch includes an optional HD planetary texture set under `public/textures/hd/`. The entries below cover those files; machine-readable dimensions, file sizes, source URLs, licenses, credits, and modifications are in [`textures/hd/MANIFEST.json`](textures/hd/MANIFEST.json).

## Planetary Imagery

### `earth_day_4096.webp`
- **Title:** Blue Marble: Next Generation with Topography and Bathymetry — December 2004 (`world.topo.bathy.200412.3x5400x2700.jpg`)
- **Creator:** NASA Earth Observatory / NASA Goddard Space Flight Center; Blue Marble data courtesy of Reto Stockli (NASA/GSFC)
- **Source:** https://eoimages.gsfc.nasa.gov/images/imagerecords/73000/73909/world.topo.bathy.200412.3x5400x2700.jpg (retrieved via the Internet Archive Wayback Machine snapshot of 2026-10-28 because the NASA host timed out from the build environment)
- **License:** Public domain (NASA; U.S. Government work; not copyrighted)
- **Modifications:** Resized from 5400×2700 to 4096×2048; JPEG converted to WebP (quality 90).

### `earth_night_4096.webp`
- **Title:** Earth night map (`8k_earth_nightmap.jpg`), Solar Textures pack
- **Creator:** Solar System Scope — Solar Textures (textures based on NASA elevation and imagery data)
- **Source:** https://www.solarsystemscope.com/textures/download/8k_earth_nightmap.jpg (pack page: https://www.solarsystemscope.com/textures/)
- **License:** Creative Commons Attribution 4.0 International (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- **Modifications:** Resized from 8192×4096 to 4096×2048; JPEG converted to WebP (quality 88).

### `earth_clouds_4096.webp`
- **Title:** Earth clouds map (`8k_earth_clouds.jpg`), Solar Textures pack
- **Creator:** Solar System Scope — Solar Textures (textures based on NASA elevation and imagery data)
- **Source:** https://www.solarsystemscope.com/textures/download/8k_earth_clouds.jpg (pack page: https://www.solarsystemscope.com/textures/)
- **License:** Creative Commons Attribution 4.0 International (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- **Modifications:** Resized from 8192×4096 to 4096×2048; JPEG converted to RGBA WebP with cloud luminance stored in the alpha channel (RGB set to white) so the shader samples cloud density from alpha.

### `earth_specular_2048.webp`
- **Title:** Earth specular map (`2k_earth_specular_map.tif`), Solar Textures pack
- **Creator:** Solar System Scope — Solar Textures (textures based on NASA elevation and imagery data)
- **Source:** https://www.solarsystemscope.com/textures/download/2k_earth_specular_map.tif (pack page: https://www.solarsystemscope.com/textures/)
- **License:** Creative Commons Attribution 4.0 International (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- **Modifications:** Converted from TIFF to WebP (quality 90) at the native 2048×1024 resolution; no resize.

### `earth_normal_2048.webp`
- **Title:** Earth normal map (`2k_earth_normal_map.tif`), Solar Textures pack
- **Creator:** Solar System Scope — Solar Textures (textures based on NASA elevation and imagery data)
- **Source:** https://www.solarsystemscope.com/textures/download/2k_earth_normal_map.tif (pack page: https://www.solarsystemscope.com/textures/)
- **License:** Creative Commons Attribution 4.0 International (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- **Modifications:** Converted from TIFF to WebP (quality 90) at the native 2048×1024 resolution; no resize.

### `moon_color_4096.webp`
- **Title:** CGI Moon Kit — LROC WAC color map, with poles, 4K (`lroc_color_poles_4k.tif`)
- **Creator:** NASA's Scientific Visualization Studio (visualizer: Ernie Wright); LROC WAC data from the Lunar Reconnaissance Orbiter Camera (LROC) team. Credit requested by NASA SVS: "NASA's Scientific Visualization Studio."
- **Source:** https://svs.gsfc.nasa.gov/vis/a000000/a004700/a004720/lroc_color_poles_4k.tif (gallery page: https://svs.gsfc.nasa.gov/4720)
- **License:** Public domain (NASA; U.S. Government work; not copyrighted)
- **Modifications:** Converted from 8-bit sRGB TIFF to WebP (quality 90) at the native 4096×2048 resolution; no resize.

### `moon_normal_2048.webp`
- **Title:** CGI Moon Kit — derived LOLA lunar normal map, 2K (`moon_normal_2048.webp`)
- **Creator:** Derived for OrbitWatch from the NASA SVS LOLA DEM (`ldem_16.tif`); source elevation data from the Lunar Reconnaissance Orbiter Laser Altimeter (LOLA) team. This is a derived product, not an original NASA product.
- **Source:** https://svs.gsfc.nasa.gov/vis/a000000/a004700/a004720/ldem_16.tif (gallery page: https://svs.gsfc.nasa.gov/4720)
- **License:** Public domain (NASA LOLA source data, U.S. Government work); the derived normal map is provided under the same terms.
- **Modifications:** Resampled the 5760×2880 LOLA 16 pixels-per-degree DEM to 4096×2048; computed spherical finite-difference normals with 2× vertical exaggeration and a polar slope clamp; downsampled the resulting normal map to 2048×1024; encoded as tangent-space RGB WebP (quality 90).

### `moon_color_8192.webp`
- **Title:** CGI Moon Kit — LROC WAC color map, with poles, 8K (`lroc_color_poles_8k.tif`)
- **Creator:** NASA's Scientific Visualization Studio (visualizer: Ernie Wright); LROC WAC data from the Lunar Reconnaissance Orbiter Camera (LROC) team. Credit requested by NASA SVS: "NASA's Scientific Visualization Studio."
- **Source:** https://assets.science.nasa.gov/content/dam/science/cds/svs/a000000/a004700/a004720/lroc_color_poles_8k.tif (gallery page: https://svs.gsfc.nasa.gov/4720)
- **License:** Public domain (NASA; U.S. Government work; not copyrighted)
- **Modifications:** Converted from 8-bit sRGB TIFF to WebP (quality 86) at the native 8192×4096 resolution; no resize. Loaded lazily on desktop when Moonfall is opened so the live tracker payload is unchanged.

### `moon_normal_4096.webp`
- **Title:** CGI Moon Kit — derived LOLA lunar normal map, 4K (`moon_normal_4096.webp`)
- **Creator:** Derived for OrbitWatch from the NASA SVS LOLA DEM (`ldem_16.tif`); source elevation data from the Lunar Reconnaissance Orbiter Laser Altimeter (LOLA) team. This is a derived product, not an original NASA product.
- **Source:** https://assets.science.nasa.gov/content/dam/science/cds/svs/a000000/a004700/a004720/ldem_16.tif (gallery page: https://svs.gsfc.nasa.gov/4720)
- **License:** Public domain (NASA LOLA source data, U.S. Government work); the derived normal map is provided under the same terms.
- **Modifications:** Resampled the 5760×2880 LOLA 16 pixels-per-degree DEM to 4096×2048; computed spherical finite-difference normals with 2× vertical exaggeration and a polar slope clamp; encoded as tangent-space RGB WebP (quality 90).

### `moon_detail_normal_2048.webp`
- **Title:** Procedural lunar regolith detail normal map (`moon_detail_normal_2048.webp`)
- **Creator:** Generated for OrbitWatch (seeded periodic FFT terrain + stamped craters); no third-party source data.
- **Source:** Procedural, bundled with OrbitWatch.
- **License:** Original work generated for OrbitWatch.
- **Modifications:** 2048×2048 tileable tangent-space normal map computed from periodic height-field gradients; WebP (quality 90). Loaded lazily on Moonfall for the close-up ground POV.

### `moon_detail_albedo_2048.webp`
- **Title:** Procedural lunar regolith detail albedo tile (`moon_detail_albedo_2048.webp`)
- **Creator:** Generated for OrbitWatch from the same seeded height/crater field as the detail normal map; no third-party source data.
- **Source:** Procedural, bundled with OrbitWatch.
- **License:** Original work generated for OrbitWatch.
- **Modifications:** 2048×2048 tileable grayscale albedo detail, WebP (quality 84). Loaded lazily on Moonfall for the close-up ground POV.

## Moonfall Ground-POV Land Mask

`src/moonfall/landMask.ts` embeds a 1° land/water bitmask (360 columns × 180 rows) rasterised offline from Natural Earth 1:50m land polygons. It is used only to snap the fixed Moonfall ground-POV vantage to the nearest land cell (and to keep land-impact points exact); it is not a survey boundary.

- **Dataset:** Natural Earth 1:50m land (`ne_50m_land.geojson`)
- **Creator:** Natural Earth (naturalearthdata.com)
- **Source:** https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_50m_land.geojson
- **License:** Public domain (Natural Earth terms of use: https://www.naturalearthdata.com/about/terms-of-use/)
- **Modifications:** Rasterised to a 360×180 majority-land bit grid, encoded as base64 bits (LSB-first row-major north to south).

## Libraries

- **three.js** 0.187.0 — MIT License — https://threejs.org/ (source: https://github.com/mrdoob/three.js). Copyright © 2010-2026 three.js authors.
- **astronomy-engine** 2.1.19 — MIT License — https://github.com/cosinekitty/astronomy
- **satellite.js** 7.2.0 — MIT License — https://github.com/shashwatak/satellite-js. Copyright © 2013 Shashwat Kandadai, UCSC Jack Baskin School of Engineering.
- **Vite** 8.4.3 — MIT License — https://vite.dev/ (source: https://github.com/vitejs/vite)

Full license texts for these packages are included with their distributions in `node_modules/`.

## Public-Domain and CC BY Compliance

NASA imagery listed above is public-domain U.S. Government work and is credited to the producing NASA center, team, and creators. NASA SVS requests the credit "NASA's Scientific Visualization Studio", which is provided for the lunar maps. NASA does not endorse OrbitWatch or any derivative work.

The Solar System Scope textures (`earth_night_4096.webp`, `earth_clouds_4096.webp`, `earth_specular_2048.webp`, `earth_normal_2048.webp`) are licensed under CC BY 4.0. Attribution is given to Solar System Scope — Solar Textures, with the license linked above; modifications (resizing and conversion to WebP) are stated above and in `MANIFEST.json`. No endorsement by Solar System Scope is implied. Anyone redistributing these files must retain this attribution, the modification notice, and a link to the license.

**Not affiliated with or endorsed by NASA/ESA; NASA Insignia/logos not used.**

## Not Included

- No requested HD texture target is missing: all eleven files listed above are present in `public/textures/hd/`.
- Direct downloads from `eoimages.gsfc.nasa.gov` timed out from the build environment. The Blue Marble topography-and-bathymetry source was recovered from the Internet Archive Wayback Machine snapshot of the official NASA file; a separate NASA Black Marble 2016 original was not downloaded.
- `earth_night_4096.webp` therefore uses the Solar System Scope night map (CC BY 4.0) rather than NASA's Black Marble 2016, as the brief permits.
- The Solar System Scope 8K day map (`8k_earth_daymap.jpg`) was downloaded for evaluation but is not shipped; `earth_day_4096.webp` uses NASA Blue Marble Next Generation with Topography and Bathymetry.
- No original source downloads, preview images, or unused candidate textures are stored in `public/textures/hd/`.
