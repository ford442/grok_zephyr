import type { QualityLevel } from '@/core/QualityPresets.js';
import { SimClock } from '@/app/SimClock.js';
import { GroundStationController } from '@/ground/GroundStationController.js';
import type { SunLightingMode } from '@/physics/sun.js';
import { DEFAULT_CONJUNCTION_THRESHOLD_KM } from '@/types/conjunction.js';

/** Simulation timing, quality, and pattern mode — single source of truth. */
export class SimulationState {
  readonly clock = new SimClock();
  readonly groundStations = new GroundStationController();

  demoAutoEnabled = true;
  lastUserActivityTime = performance.now() * 0.001;

  currentQualityLevel: QualityLevel = 'high';
  qualityAtmosphereHaze = 0.28;
  qualityAtmosphereScatteringEnabled = false;
  taaEnabled = true;

  currentPatternMode = 1;
  currentAnimationPattern = 0;
  currentPhysicsMode = 0;
  realismMode = false;
  /** Art = cinematic XY sun (default / visual baselines). Astro = UTC geometric sun. */
  sunMode: SunLightingMode = 'art';
  /** `?frame=gcrf` request; only honoured while `sunMode === 'astro'` (docs/FRAMES.md). */
  gcrfRequested = false;
  /**
   * true = Earth surface/ground-view sampling rotates by true GMST (agrees
   * with ground-station ECEF↔ECI); false = legacy sim-time-only spin used
   * for ART-mode visual baselines. Always true when `sunMode === 'astro'`
   * regardless of this flag — see `earthRotationModeFor()` in UniformWriter.ts.
   */
  earthRotationEnabled = false;
  islEnabled = true;
  islDensity = 0.35;
  /** null = follow quality preset; otherwise last user toggle. */
  islUserOverride: boolean | null = null;
  /**
   * Close-approach visualization. Off by default — it allocates GPU buffers
   * that do not fit alongside a 1M fleet, and it is a teaching overlay rather
   * than part of the default scene (see docs/CONJUNCTIONS.md).
   */
  conjunctionsEnabled = false;
  conjunctionThresholdKm = DEFAULT_CONJUNCTION_THRESHOLD_KM;
  /** Shell-density heat overlay, drawn from the same hash table. */
  conjunctionDensityEnabled = false;
  /** null = follow quality preset; otherwise last user toggle. */
  conjunctionsUserOverride: boolean | null = null;
  /** Why the pass could not be enabled (buffer budget), for the HUD. */
  conjunctionUnavailableReason: string | null = null;
  /** Skyline view: 0=auto mix, 1=LED, 2=laser, 3=spots, 4=neon, 5=all */
  skylineDisplayMode: 0 | 1 | 2 | 3 | 4 | 5 = 0;
  hasTleCatalog = false;
  patternSeed = 0;
  patternAnimationStart = 0;

  /** Seconds since epoch — prefer `clock.simTime`. */
  get simTime(): number {
    return this.clock.simTime;
  }

  set simTime(value: number) {
    this.clock.setSimTime(value, 'scrub');
  }

  /** Sim seconds per wall second (0 = paused) — prefer `clock.rate`. */
  get timeScale(): number {
    return this.clock.rate;
  }

  set timeScale(value: number) {
    this.clock.setRate(value);
  }
}
