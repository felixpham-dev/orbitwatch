export interface SharedView {
  satNorad: number | null;
  lat: number | null;
  lon: number | null;
  tMs: number | null;
  speed: number | null;
}

export interface ShareInput {
  satNorad?: number | null;
  lat?: number | null;
  lon?: number | null;
  tMs?: number | null;
  speed?: number | null;
}

const EPOCH_MIN = Date.UTC(1900, 0, 1);
const EPOCH_MAX = Date.UTC(2100, 0, 1);

function finiteNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Parse shareable view params from a query string; invalid params become null. */
export function parseShareParams(search: string): SharedView {
  const p = new URLSearchParams(search);
  const out: SharedView = { satNorad: null, lat: null, lon: null, tMs: null, speed: null };

  const satRaw = p.get('sat');
  if (satRaw !== null && /^\d+$/.test(satRaw)) {
    const n = Number(satRaw);
    if (Number.isInteger(n) && n > 0 && n <= 999_999) out.satNorad = n;
  }

  const lat = finiteNumber(p.get('lat'));
  const lon = finiteNumber(p.get('lon'));
  if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
    out.lat = lat;
    out.lon = lon;
  }

  const tRaw = p.get('t');
  if (tRaw !== null && tRaw.trim() !== '') {
    const ms = /^\d+$/.test(tRaw) ? Number(tRaw) * 1000 : Date.parse(tRaw);
    if (Number.isFinite(ms) && ms >= EPOCH_MIN && ms <= EPOCH_MAX) out.tMs = Math.round(ms);
  }

  const speed = finiteNumber(p.get('speed'));
  if (speed !== null && speed > 0 && speed <= 1_000_000) out.speed = speed;

  return out;
}

/** Build a query string (no leading '?') for the current view. */
export function buildShareQuery(view: ShareInput): string {
  const p = new URLSearchParams();
  if (view.satNorad != null && Number.isInteger(view.satNorad) && view.satNorad > 0) p.set('sat', String(view.satNorad));
  if (view.lat != null && view.lon != null && Number.isFinite(view.lat) && Number.isFinite(view.lon)) {
    p.set('lat', String(Number(view.lat.toFixed(4))));
    p.set('lon', String(Number(view.lon.toFixed(4))));
  }
  if (view.tMs != null && Number.isFinite(view.tMs)) p.set('t', String(Math.floor(view.tMs / 1000)));
  if (view.speed != null && Number.isFinite(view.speed) && view.speed > 0) p.set('speed', String(view.speed));
  return p.toString();
}
