import type { Cat } from '../types.ts';

export const CATS: Cat[] = ['stations', 'starlink', 'oneweb', 'navigation', 'weather', 'science', 'other'];

export const CAT_META: Record<Cat, { label: string; color: string }> = {
  stations: { label: 'Stations', color: '#ffc857' },
  starlink: { label: 'Starlink', color: '#4ea8ff' },
  oneweb: { label: 'OneWeb', color: '#b28dff' },
  navigation: { label: 'Navigation', color: '#4be3a2' },
  weather: { label: 'Weather', color: '#ff7b9c' },
  science: { label: 'Science', color: '#ffe14d' },
  other: { label: 'Other', color: '#8aa0b8' },
};

const STATION = /\b(ISS|ZARYA|TIANGONG|TIANHE|TIANZHOU|SHENZHOU|SOYUZ|PROGRESS|CYGNUS|DRAGON|HTV|WENTIAN|MENGTIAN)\b/;
const NAVIGATION = /\b(GPS|NAVSTAR|GLONASS|GALILEO|BEIDOU|BDS|IRNSS|NAVIC|QZSS|QZS)\b/;
const WEATHER = /\b(NOAA|GOES|METEOSAT|METEOR|HIMAWARI|FENGYUN|FY|JPSS|SUOMI|ELEKTRO|INSAT|DMSP|MTG|GOMS|ARKTIKA)\b/;
const SCIENCE =
  /\b(HUBBLE|HST|JWST|CHANDRA|XMM|INTEGRAL|GAIA|TESS|CHEOPS|EUCLID|FERMI|SWIFT|NUSTAR|IXPE|SPEKTR|GRACE|SWARM|CALIPSO|CLOUDSAT|AQUA|TERRA|AURA|LANDSAT|SENTINEL|ICESAT|OSTM|JASON|SMAP|CYGNSS|ATMOS|AEOLUS|PACE|EARTHCARE|BIOMASS|SWOT|TEMPO|GEDI|OCO)\b/;

export function categorize(name: string): Cat {
  const n = name.toUpperCase();
  if (n.includes('STARLINK')) return 'starlink';
  if (n.includes('ONEWEB')) return 'oneweb';
  if (STATION.test(n)) return 'stations';
  if (NAVIGATION.test(n)) return 'navigation';
  if (WEATHER.test(n)) return 'weather';
  if (SCIENCE.test(n)) return 'science';
  return 'other';
}
