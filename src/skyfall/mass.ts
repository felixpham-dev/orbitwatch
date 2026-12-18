// Launch-mass estimates in kg, illustrative only (±factor 2–3).

const RULES: Array<[RegExp, number]> = [
  [/\bCREW DRAGON\b/, 12000],
  [/\bCYGNUS\b/, 6700],
  [/\bPROGRESS\b/, 7000],
  [/\bSOYUZ\b/, 7000],
  [/\bSHENZHOU\b/, 8000],
  [/\bTIANZHOU\b/, 13500],
  [/\bONEWEB\b/, 150],
  [/^ISS\s*\(ZARYA\)/, 420000],
  [/^ISS\b/, 2000],
  [/^CSS\s*\((TIANHE|WENTIAN|MENGTIAN)\)/, 23333],
  [/^TIANGONG\b/, 70000],
  [/(^|\W)HST(\W|$)/, 11100],
  [/\b(CUBESAT|CUBE-SAT|FLOCK|DOVE|LEMUR|SPHERE|3U|6U)\b/, 3],
  [/\b(GPS|NAVSTAR|GLONASS|GALILEO|BEIDOU|BDS|IRNSS|NAVIC|QZSS|QZS)\b/, 2000],
  [/\b(GOES|METEOSAT|HIMAWARI|INSAT|ELEKTRO|GOMS|MTG|FY-?4|FENGYUN\s*4)\b/, 5000],
  [/\b(NOAA|DMSP|SUOMI|JPSS|METEOR|FY-?[123]|FENGYUN\s*[123]|WEATHER)\b/, 2500],
  [
    /\b(SENTINEL|LANDSAT|TERRA|AQUA|AURA|WORLDVIEW|GEOEYE|PLEIADES|SPOT|RAPIDEYE|SKYSAT|ICESAT|GRACE|SWOT|SMAP|JASON|OSTM|CALIPSO|CLOUDSAT|GAOFEN|JILIN|SUPERVIEW|RESURS|KANOPUS|CBERS)\b/,
    1500,
  ],
  [
    /\b(INTELSAT|SES|EUTELSAT|INMARSAT|TDRS|DIRECTV|DISH|ECHOSTAR|TELSTAR|GALAXY|ANIK|ASTRA|HOTBIRD|AMC|HISPASAT|TURKSAT|ARABSAT|NILESAT|CHINASAT|ZHONGXING|APSTAR|ASIASAT|GSAT|JCSAT|SUPERBIRD|BSAT|OPTUS|SIRIUS|XM|THURAYA|SKYNET|VIASAT)\b/,
    4500,
  ],
  [/\bIRIDIUM\b/, 860],
  [/\b(GLOBALSTAR|O3B)\b/, 800],
  [/\b(NROL|MILSTAR|AEHF|WGS|SBIRS|DSP|YAOGAN|COSMOS|USA\s*\d+)\b/, 3000],
  [
    /\b(JWST|CHANDRA|XMM|INTEGRAL|GAIA|TESS|CHEOPS|EUCLID|FERMI|SWIFT|NUSTAR|IXPE|SPEKTR|SWARM|CYGNSS|ATMOS|AEOLUS|PACE|EARTHCARE|BIOMASS|TEMPO|GEDI|OCO|SOLAR|SOHO|HINODE)\b/,
    5000,
  ],
];

function fallbackMass(category: string): number {
  switch (category) {
    case 'stations':
      return 420000;
    case 'starlink':
      return 306;
    case 'oneweb':
      return 150;
    case 'navigation':
      return 2000;
    case 'weather':
      return 3000;
    case 'science':
      return 5000;
    default:
      return 500;
  }
}

export function estimateSatMassKg(name: string, category?: string): number {
  const n = String(name ?? '').trim().toUpperCase();
  const c = String(category ?? '').trim().toLowerCase();

  const starlink = /^STARLINK-(\d+)/.exec(n);
  if (starlink) {
    const id = Number(starlink[1]);
    // [DTC] marks Direct-to-Cell variants; newer V2 minis are also denser.
    if (/\[DTC\]/.test(n) || id >= 30000) return 800;
    if (id <= 1999) return 260;
    return 306;
  }

  for (const [re, mass] of RULES) {
    if (re.test(n)) return mass;
  }

  return fallbackMass(c);
}
