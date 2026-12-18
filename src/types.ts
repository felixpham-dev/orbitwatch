export type Cat = 'stations' | 'starlink' | 'oneweb' | 'navigation' | 'weather' | 'science' | 'other';

/** Trimmed CelesTrak GP (OMM) record — fields match what satellite.js json2satrec reads. */
export interface SatRecord {
  OBJECT_NAME: string;
  OBJECT_ID: string;
  EPOCH: string;
  MEAN_MOTION: number;
  ECCENTRICITY: number;
  INCLINATION: number;
  RA_OF_ASC_NODE: number;
  ARG_OF_PERICENTER: number;
  MEAN_ANOMALY: number;
  EPHEMERIS_TYPE: number;
  CLASSIFICATION_TYPE: string;
  NORAD_CAT_ID: number;
  ELEMENT_SET_NO: number;
  REV_AT_EPOCH: number;
  BSTAR: number;
  MEAN_MOTION_DOT: number;
  MEAN_MOTION_DDOT: number;
}

export interface Snapshot {
  generatedAt: string;
  source: string;
  count: number;
  sats: SatRecord[];
}

export interface SatInfo {
  index: number;
  name: string;
  norad: number;
  intl: string;
  altitudeKm: number;
  speedKmS: number;
  lat: number;
  lon: number;
  periodMin: number;
  inclinationDeg: number;
  eccentricity: number;
  apogeeKm: number;
  perigeeKm: number;
}

export interface VisibleItem {
  index: number;
  el: number;
  az: number;
  rangeKm: number;
}

export interface EciState {
  r: { x: number; y: number; z: number };
  v: { x: number; y: number; z: number };
}

export interface PassItem {
  rise: number;
  peak: number;
  set: number;
  maxEl: number;
  riseAz: number;
  peakAz: number;
  setAz: number;
  /** Sunlit while the observer's sky is dark — potentially visible to the naked eye. */
  visible: boolean;
}

export type WorkerRequest =
  | { type: 'init'; sats: SatRecord[] }
  | { type: 'positions'; t: number; seq: number }
  | { type: 'details'; index: number; t: number; seq: number }
  | { type: 'visibleNow'; t: number; lat: number; lon: number; seq: number }
  | { type: 'passes'; index: number; t: number; lat: number; lon: number; hours: number; seq: number }
  | { type: 'satState'; index: number; t: number; seq: number }
  | { type: 'skyfallInit'; t: number; seq: number };

export type WorkerResponse =
  | { type: 'ready'; count: number }
  | { type: 'positions'; t: number; seq: number; positions: Float32Array }
  | { type: 'details'; t: number; seq: number; info: SatInfo; orbit: Float32Array; groundTrack: Float32Array }
  | { type: 'visibleNow'; t: number; seq: number; items: VisibleItem[] }
  | { type: 'passes'; t: number; seq: number; index: number; passes: PassItem[] }
  | { type: 'satState'; t: number; seq: number; index: number; state: EciState | null }
  | { type: 'skyfallInit'; t: number; seq: number; states: Float32Array; valid: Uint8Array };
