/**
 * Grok Zephyr - UI Manager
 *
 * Handles HUD updates, stats display, control buttons, and animation controls.
 */

import type { PerformanceStats } from '@/types/index.js';
import type { AnimationPattern } from '@/types/animation.js';
import type { QualityLevel } from '@/core/QualityPresets.js';
import type { PresentationMode } from '@/core/HdrPresentation.js';
import type { Sgp4BenchmarkResult } from '@/physics/Sgp4Benchmark.js';
import type { Sgp4PropagationClassCounts } from '@/physics/TlePropagator.js';
import type { ChipCatalogId } from '@/data/ConstellationGroups.js';
import type { TLECatalogMeta } from '@/data/TLESource.js';
import type { SunLightingMode } from '@/physics/sun.js';
import { QUALITY_PRESETS } from '@/core/QualityPresets.js';
import type { PerformanceProfiler } from '@/utils/PerformanceProfiler.js';
import type { ImageTuningSettings } from '@/core/ImageTuning.js';
import { SHIPPING_IMAGE_TUNING } from '@/core/ImageTuning.js';
import type {
  AnimationUIState,
  ExposureMode,
  IDashboard,
  TonemapMode,
  UIElements,
} from '@/ui/uiTypes.js';
export type { AnimationUIState, ExposureMode, TonemapMode, UIElements } from '@/ui/uiTypes.js';
import {
  createAnimationControls,
  getElements,
  setupConstellationChips,
  setupEventListeners,
  setupMobileMenu,
  setConstellationLegendText,
  updateConstellationChips,
  updateTleCatalogMetaPanel,
  type UIManagerSetupCallbacks,
} from '@/ui/uiManagerSetup.js';
import { formatTleHudEpoch, formatTleHudFetchAge } from '@/app/loadSatelliteOrbitalData.js';
import { readSavedConstellationSelection } from '@/data/ConstellationGroups.js';
import {
  createSimTransportControl,
  syncTransportUi,
  updateSimClockHud,
} from '@/ui/timeScaleControl.js';
import type { SimClock } from '@/app/SimClock.js';
import { lockControlsForNoRenderer } from '@/ui/rendererUnavailable.js';
import { setupControlsCollapse } from '@/ui/controlsCollapse.js';

/**
 * UI Manager
 *
 * Manages all UI updates and interactions including:
 * - View mode buttons
 * - Beam pattern buttons
 * - Animation pattern buttons with speed/loop controls
 * - Physics mode buttons
 * - Stats display
 */
export class UIManager {
  private elements: UIElements;
  private callbacks: UIManagerSetupCallbacks = {
    onViewChange: null,
    onPatternChange: null,
    onAnimationChange: null,
    onPhysicsChange: null,
    onRealismChange: null,
    onSunModeChange: null,
    onConstellationChipClick: null,
    onQualityChange: null,
    onAutoQualityChange: null,
    onSpeedChange: null,
    onLoopToggle: null,
    onDemoToggle: null,
    onDemoAutoToggle: null,
    onEnterVrToggle: null,
    onAudioToggle: null,
    onTrailsToggle: null,
    onIslToggle: null,
    onIslDensityChange: null,
    onConjunctionToggle: null,
    onConjunctionThresholdChange: null,
    onConjunctionDensityToggle: null,
    onBrushToggle: null,
    onBrushModeChange: null,
    onBrushRadiusChange: null,
    onBrushFadeChange: null,
    onBrushColorChange: null,
    onStripsToggle: null,
    onStripsModeChange: null,
    onTrailLengthChange: null,
    onExposureModeChange: null,
    onManualExposureChange: null,
    onExposureAdaptationSpeedChange: null,
    onTonemapModeChange: null,
    onImageTuningChange: null,
    onGodIdleOrbitToggle: null,
    onConstellationGuidesToggle: null,
    onMoonRingGuideToggle: null,
    onMoonScaleHudToggle: null,
  };
  private imageTuningEnforceFloors = true;
  private lastImageTuning: ImageTuningSettings = { ...SHIPPING_IMAGE_TUNING };

  private animationState: AnimationUIState = {
    currentPattern: 'grok',
    speed: 1.0,
    isPlaying: false,
    loop: true,
  };

  private dashboard: IDashboard | null = null;
  private currentQualityLevel: QualityLevel = 'high';
  private demoAutoEnabled = true;
  private visibleCountUnavailableReason: string | null = null;
  private toastTimeout: number | null = null;
  private getClock: (() => SimClock) | null = null;

  constructor() {
    this.elements = getElements();
    setupEventListeners({
      elements: this.elements,
      animationState: this.animationState,
      callbacks: this.callbacks,
      actions: this,
      getDemoAutoEnabled: () => this.demoAutoEnabled,
      getLastImageTuning: () => this.lastImageTuning,
      getImageTuningEnforceFloors: () => this.imageTuningEnforceFloors,
    });
    createAnimationControls(this.elements, this.animationState, this.callbacks);
    setupMobileMenu(this.elements);
    setupControlsCollapse();
    setupConstellationChips(this.elements, this.callbacks);
    this.setConstellationChips(readSavedConstellationSelection(), new Map());
  }

  setActiveButton(index: number): void {
    this.elements.buttons.forEach((btn, i) => {
      btn?.classList.toggle('active', i === index);
    });
  }

  setDemoActive(active: boolean): void {
    this.elements.demoButton?.classList.toggle('active', active);
    this.elements.demoButton.textContent = active ? 'DEMO STOP' : 'CINEMATIC DEMO';
  }

  setDemoAutoEnabled(enabled: boolean): void {
    this.demoAutoEnabled = enabled;
    this.elements.demoAutoButton?.classList.toggle('active', enabled);
    this.elements.demoAutoButton.textContent = enabled ? 'AUTO DEMO: ON' : 'AUTO DEMO: OFF';
  }

  setActivePatternButton(mode: number): void {
    this.elements.patternButtons.forEach((btn) => {
      const btnMode = parseInt(btn?.dataset.pattern || '-1');
      btn?.classList.toggle('active', btnMode === mode);
    });
  }

  setActiveAnimationButton(patternIdx: number): void {
    this.elements.animationButtons.forEach((btn) => {
      const btnPattern = parseInt(btn?.dataset.pattern || '-1');
      btn?.classList.toggle('active', btnPattern === patternIdx);
    });
  }

  setActivePhysicsButton(mode: number): void {
    this.elements.physicsButtons.forEach((btn) => {
      const btnMode = parseInt(btn?.dataset.physics || '-1');
      btn?.classList.toggle('active', btnMode === mode);
    });
  }

  /**
   * Disable the physics modes a renderer cannot run (the WebGL2 fallback stays on
   * circular shells), with the reason on the button and in a visible note — a
   * selectable mode that silently does nothing is worse than a greyed one.
   */
  setPhysicsModesAvailable(available: readonly number[], reason: string): void {
    this.elements.physicsButtons.forEach((btn) => {
      if (!btn) return;
      const mode = parseInt(btn.dataset.physics || '-1');
      const ok = available.includes(mode);
      btn.disabled = !ok;
      btn.setAttribute('aria-disabled', ok ? 'false' : 'true');
      btn.classList.toggle('disabled', !ok);
      if (!ok) btn.title = reason;
    });
    const note = document.getElementById('physicsNote');
    if (note) {
      note.textContent = reason;
      note.hidden = false;
    }
  }

  setActiveSunButton(mode: SunLightingMode): void {
    this.elements.sunButtons.forEach((btn) => {
      const btnMode = btn?.dataset.sun === 'astro' ? 'astro' : 'art';
      btn?.classList.toggle('active', btnMode === mode);
    });
  }

  setActiveRealismButton(enabled: boolean): void {
    this.elements.realismButtons.forEach((btn) => {
      const btnEnabled = btn?.dataset.realism === '1';
      btn?.classList.toggle('active', btnEnabled === enabled);
    });
  }

  setRealismControls(enabled: boolean, catalogAvailable: boolean): void {
    this.setActiveRealismButton(enabled);
    const sgp4Btn = this.elements.realismButtons[1];
    if (sgp4Btn) {
      sgp4Btn.disabled = !catalogAvailable;
      sgp4Btn.setAttribute('aria-disabled', catalogAvailable ? 'false' : 'true');
      sgp4Btn.classList.toggle('disabled', !catalogAvailable);
    }
  }

  setActiveQualityButton(level: QualityLevel): void {
    this.elements.qualityButtons.forEach((btn) => {
      const btnLevel = btn?.dataset.quality;
      btn?.classList.toggle('active', btnLevel === level);
    });
    this.setQualityDisplay(level);
  }

  /** Highlight AUTO; the level readout keeps tracking whatever the governor picks. */
  setAutoQuality(): void {
    this.elements.qualityButtons.forEach((btn) => {
      btn?.classList.toggle('active', btn?.dataset.quality === 'auto');
    });
  }

  /** True while AUTO is the selected mode. */
  isAutoQuality(): boolean {
    return this.elements.qualityButtons.some(
      (btn) => btn?.dataset.quality === 'auto' && btn.classList.contains('active'),
    );
  }

  setQualityDisplay(level: QualityLevel): void {
    const preset = QUALITY_PRESETS[level];
    if (this.elements.quality) {
      this.elements.quality.textContent = `Quality  : ${preset.label}`;
    }

    this.currentQualityLevel = level;
    if (this.dashboard) {
      this.dashboard.updateQualityPreset(level, this.isAutoQuality() ? 'auto' : 'manual');
    }
  }

  setViewMode(modeName: string, altitude: string): void {
    this.elements.viewMode.textContent = `View     : ${modeName}`;
    this.elements.altitude.textContent = `Altitude : ${altitude} km`;
    if (modeName === '720km Horizon') {
      this.elements.horizonIndicator.style.display = 'block';
      this.elements.horizonLimbLine.style.display = 'block';
      this.elements.horizonIndicator.innerHTML = `
        <div>Earth Radius: 6,371 km</div>
        <div>Orbit Altitude: 550 km</div>
        <div>Camera Altitude: 720 km</div>
        <div>Horizon Distance: ~2,970 km</div>
      `;
    } else if (modeName === 'Ground View') {
      this.elements.horizonIndicator.style.display = 'block';
      this.elements.horizonLimbLine.style.display = 'none';
      this.elements.horizonIndicator.innerHTML = `
        <div>Earth Radius: 6,371 km</div>
        <div>Orbit Altitude: 550 km</div>
        <div>Camera Altitude: 0 km (Surface)</div>
        <div>Zenith View: Starlink Constellation</div>
      `;
    } else if (modeName === 'Moon View') {
      this.elements.horizonIndicator.style.display = 'block';
      this.elements.horizonLimbLine.style.display = 'none';
      this.elements.horizonIndicator.innerHTML = `
        <div>Earth-Moon Distance: 384,400 km</div>
        <div>Earth Angular Diameter: ~1.9°</div>
        <div>Constellation Ring: 550 km altitude</div>
        <div>View: Lunar surface toward Earth</div>
      `;
    } else {
      this.elements.horizonIndicator.style.display = 'none';
      this.elements.horizonLimbLine.style.display = 'none';
      this.elements.moonScaleAnnotation.style.display = 'none';
    }
  }

  setMoonScaleAnnotation(visible: boolean): void {
    const el = this.elements.moonScaleAnnotation;
    el.style.display = visible ? 'block' : 'none';
    if (visible) {
      el.textContent = 'Earth Ø 1.9° · Ring @ 550 km';
    }
  }

  setHorizonLimbGuide(normalizedY: number | null): void {
    const line = this.elements.horizonLimbLine;
    if (normalizedY === null || !Number.isFinite(normalizedY)) {
      line.style.display = 'none';
      return;
    }
    line.style.display = 'block';
    const clamped = Math.max(0.02, Math.min(0.98, normalizedY));
    line.style.top = `${(clamped * 100).toFixed(2)}%`;
  }

  setFleetCockpitVisible(visible: boolean): void {
    this.elements.fleetCockpitHud.classList.toggle('visible', visible);
    this.elements.fleetCockpitHud.setAttribute('aria-hidden', visible ? 'false' : 'true');
  }

  setFleetCockpitTelemetry(
    speedKms: number,
    altitudeKm: number,
    headingDeg: number,
    nearbyCount: number,
  ): void {
    this.elements.fleetHudSpeed.textContent = `${speedKms.toFixed(2)} km/s`;
    this.elements.fleetHudAltitude.textContent = `${Math.round(altitudeKm)} km`;
    this.elements.fleetHudHeading.textContent = `${Math.round(headingDeg)}°`;
    this.elements.fleetHudNearby.textContent = String(nearbyCount);
  }

  setFleetCockpitDrift(reticlePxX: number, reticlePxY: number, hudJitterPx: number): void {
    this.elements.fleetReticle.style.transform = `translate(${reticlePxX.toFixed(1)}px, ${reticlePxY.toFixed(1)}px)`;
    const jitter = `translate(${hudJitterPx.toFixed(2)}px, ${(-hudJitterPx * 0.6).toFixed(2)}px)`;
    this.elements.fleetHudLeft.style.transform = jitter;
    this.elements.fleetHudRight.style.transform = jitter;
  }

  setTuningProfile(label: string): void {
    this.elements.tuningProfile.textContent = `Tuning   : ${label}`;
  }

  setFPS(fps: number): void {
    this.elements.fps.textContent = `FPS      : ${fps}`;
  }

  setGrowthHud(text: string | null): void {
    let el = document.getElementById('s-era');
    if (!el) {
      el = document.createElement('div');
      el.id = 's-era';
      el.className = 'stat';
      this.elements.fleet.parentElement?.insertBefore(el, this.elements.fleet.nextSibling);
    }
    el.textContent = text ?? '';
    el.hidden = !text;
  }

  setGrowthTransport(progress: number, playing: boolean): void {
    const scrub = document.getElementById('growthScrub') as HTMLInputElement | null;
    const play = document.getElementById('growthPlay');
    const label = document.getElementById('growthEraLabel');
    if (scrub && document.activeElement !== scrub) scrub.value = String(progress);
    if (play) {
      play.textContent = playing ? 'PAUSE' : 'GROW';
      play.classList.toggle('active', playing);
    }
    if (label && !playing && progress >= 1) label.textContent = 'Full constellation';
  }

  setFleetCount(count: number, reductionNote?: string): void {
    const suffix = reductionNote ? `  (${reductionNote})` : '';
    this.elements.fleet.textContent = `Fleet    : ${count.toLocaleString()}${suffix}`;
  }

  setVisibleCount(count: number): void {
    if (this.visibleCountUnavailableReason) return;
    this.elements.visible.textContent = `Visible  : ${count.toLocaleString()}`;
  }

  /** A renderer with no cull count says so instead of showing "--" forever or a guess. */
  setVisibleCountUnavailable(reason: string): void {
    this.visibleCountUnavailableReason = reason;
    this.elements.visible.textContent = `Visible  : n/a (${reason})`;
    this.elements.visible.title = `Not measured: ${reason}.`;
  }

  setDataSource(label: string): void {
    let el = document.getElementById('s-datasrc');
    if (!el) {
      el = document.createElement('div');
      el.id = 's-datasrc';
      el.className = 'stat';
      this.elements.fleet.parentElement?.insertBefore(el, this.elements.fleet.nextSibling);
    }
    el.textContent = `Source   : ${label}`;
  }

  setConstellationLegend(text: string): void {
    setConstellationLegendText(this.elements, text);
  }

  setConstellationChips(
    enabledIds: readonly ChipCatalogId[],
    groupCounts: ReadonlyMap<number, number>,
    visibility?: readonly boolean[],
  ): void {
    const vis = visibility ?? [true, true, true, true, true];
    updateConstellationChips(this.elements, enabledIds, groupCounts, vis);
  }

  setTleCatalogMeta(meta: TLECatalogMeta | null): void {
    this.elements.tleEpoch.textContent = `TLE Epoch: ${formatTleHudEpoch(meta)}`;
    this.elements.tleAge.textContent = `TLE Age  : ${formatTleHudFetchAge(meta)}`;
    updateTleCatalogMetaPanel(this.elements, meta);
  }

  setAnimationState(state: Partial<AnimationUIState>): void {
    this.animationState = { ...this.animationState, ...state };

    const speedSlider = document.getElementById('animSpeed') as HTMLInputElement;
    const speedValue = document.getElementById('animSpeedValue');
    const loopCheckbox = document.getElementById('animLoop') as HTMLInputElement;

    if (speedSlider && state.speed !== undefined) {
      speedSlider.value = state.speed.toString();
      if (speedValue) speedValue.textContent = state.speed.toFixed(2) + 'x';
    }

    if (loopCheckbox && state.loop !== undefined) {
      loopCheckbox.checked = state.loop;
    }
  }

  updateStats(stats: PerformanceStats): void {
    this.setFPS(stats.fps);
    this.setVisibleCount(stats.visibleSatellites);

    if (this.dashboard) {
      this.dashboard.updateStats(stats);
    }
  }

  async initializeDashboard(profiler: PerformanceProfiler): Promise<void> {
    if (!this.dashboard) {
      const { PerformanceDashboard } = await import('@/ui/PerformanceDashboard.js');
      this.dashboard = new PerformanceDashboard(profiler);
      this.dashboard.initialize();
      this.dashboard.updateQualityPreset(
        this.currentQualityLevel,
        this.isAutoQuality() ? 'auto' : 'manual',
      );
    }
  }

  setPresentationMode(mode: PresentationMode): void {
    if (this.dashboard) {
      this.dashboard.updatePresentationMode(mode);
    }
  }

  setGpuCapabilities(line: string): void {
    if (this.dashboard) {
      this.dashboard.updateGpuCapabilities(line);
    }
  }

  updateSgp4Benchmark(result: Sgp4BenchmarkResult | null, backend: 'wasm' | 'js'): void {
    if (this.dashboard) {
      this.dashboard.updateSgp4Benchmark(result, backend);
    }
  }

  updateSgp4Propagators(counts: Sgp4PropagationClassCounts | null): void {
    if (this.dashboard) {
      this.dashboard.updateSgp4Propagators(counts);
    }
  }

  updateSgp4Reanchor(mainThreadMs: number): void {
    if (this.dashboard) {
      this.dashboard.updateSgp4Reanchor(mainThreadMs);
    }
  }

  destroyDashboard(): void {
    if (this.dashboard) {
      this.dashboard.destroy();
      this.dashboard = null;
    }
  }

  /**
   * No renderer exists: show neutral stats, force the demo off and lock the
   * controls so nothing changes state behind a blank canvas.
   */
  setRendererUnavailable(reason: string): void {
    this.setDemoActive(false);
    this.setDemoAutoEnabled(false);
    this.elements.altitude.textContent = 'Altitude : —';
    this.elements.viewMode.textContent = 'View     : —';
    this.elements.fleet.textContent = 'Fleet    : —';
    // "--" alone reads as "still loading"; say that nothing is being measured.
    this.elements.fps.textContent = 'FPS      : n/a (no renderer)';
    this.elements.visible.textContent = 'Visible  : n/a (no renderer)';
    this.elements.fps.title = this.elements.visible.title =
      'No renderer is running, so nothing is measured.';
    lockControlsForNoRenderer(reason);
  }

  showError(message: string, title = 'WebGPU Error'): void {
    this.elements.error.style.display = 'block';
    this.elements.error.innerHTML = `<b>${title}</b><br>${message}`;
  }

  hideError(): void {
    this.elements.error.style.display = 'none';
  }

  onViewModeChange(callback: (index: number) => void): void {
    this.callbacks.onViewChange = callback;
  }

  onPatternChange(callback: (mode: number) => void): void {
    this.callbacks.onPatternChange = callback;
  }

  onAnimationChange(callback: (pattern: AnimationPattern) => void): void {
    this.callbacks.onAnimationChange = callback;
  }

  onPhysicsChange(callback: (mode: number) => void): void {
    this.callbacks.onPhysicsChange = callback;
  }

  onRealismChange(callback: (enabled: boolean) => void): void {
    this.callbacks.onRealismChange = callback;
  }

  onSunModeChange(callback: (mode: SunLightingMode) => void): void {
    this.callbacks.onSunModeChange = callback;
  }

  onConstellationChipClick(callback: (catalogId: ChipCatalogId, shiftKey: boolean) => void): void {
    this.callbacks.onConstellationChipClick = callback;
  }

  onAutoQualityChange(callback: () => void): void {
    this.callbacks.onAutoQualityChange = callback;
  }

  /** Transient HUD hint, e.g. when the governor changes level. */
  showToast(message: string, durationMs = 2600): void {
    let toast = document.getElementById('hud-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'hud-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('visible');
    if (this.toastTimeout !== null) clearTimeout(this.toastTimeout);
    this.toastTimeout = window.setTimeout(() => {
      toast?.classList.remove('visible');
      this.toastTimeout = null;
    }, durationMs);
  }

  onQualityChange(callback: (level: QualityLevel) => void): void {
    this.callbacks.onQualityChange = callback;
  }

  onSpeedChange(callback: (speed: number) => void): void {
    this.callbacks.onSpeedChange = callback;
  }

  onLoopToggle(callback: (loop: boolean) => void): void {
    this.callbacks.onLoopToggle = callback;
  }

  onDemoToggle(callback: () => void): void {
    this.callbacks.onDemoToggle = callback;
  }

  onDemoAutoToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onDemoAutoToggle = callback;
  }

  onEnterVrToggle(callback: () => void): void {
    this.callbacks.onEnterVrToggle = callback;
  }

  /** Show/hide the Enter VR control (capability-gated). */
  setEnterVrVisible(visible: boolean): void {
    const btn = this.elements.enterVrButton;
    if (!btn) return;
    btn.style.display = visible ? '' : 'none';
  }

  setEnterVrActive(active: boolean): void {
    const btn = this.elements.enterVrButton;
    if (!btn) return;
    btn.classList.toggle('active', active);
    btn.textContent = active ? 'EXIT VR' : 'ENTER VR';
    btn.setAttribute('aria-label', active ? 'Exit immersive VR' : 'Enter immersive VR');
  }

  setEnterVrEnabled(enabled: boolean, title?: string): void {
    const btn = this.elements.enterVrButton;
    if (!btn) return;
    btn.disabled = !enabled;
    if (title) btn.title = title;
  }

  onAudioToggle(callback: (muted: boolean) => void): void {
    this.callbacks.onAudioToggle = callback;
  }

  onTrailsToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onTrailsToggle = callback;
  }

  onIslToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onIslToggle = callback;
  }

  onIslDensityChange(callback: (density: number) => void): void {
    this.callbacks.onIslDensityChange = callback;
  }

  onTrailLengthChange(callback: (mode: 'short' | 'medium' | 'long') => void): void {
    this.callbacks.onTrailLengthChange = callback;
  }

  onExposureModeChange(callback: (mode: ExposureMode) => void): void {
    this.callbacks.onExposureModeChange = callback;
  }

  onManualExposureChange(callback: (value: number) => void): void {
    this.callbacks.onManualExposureChange = callback;
  }

  onExposureAdaptationSpeedChange(callback: (value: number) => void): void {
    this.callbacks.onExposureAdaptationSpeedChange = callback;
  }

  onTonemapModeChange(callback: (mode: TonemapMode) => void): void {
    this.callbacks.onTonemapModeChange = callback;
  }

  onImageTuningChange(callback: (settings: ImageTuningSettings) => void): void {
    this.callbacks.onImageTuningChange = callback;
  }

  onConjunctionToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onConjunctionToggle = callback;
  }

  onConjunctionThresholdChange(callback: (km: number) => void): void {
    this.callbacks.onConjunctionThresholdChange = callback;
  }

  onConjunctionDensityToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onConjunctionDensityToggle = callback;
  }

  onBrushToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onBrushToggle = callback;
  }

  onBrushModeChange(callback: (mode: 'point' | 'spray' | 'ring') => void): void {
    this.callbacks.onBrushModeChange = callback;
  }

  onBrushRadiusChange(callback: (km: number) => void): void {
    this.callbacks.onBrushRadiusChange = callback;
  }

  onBrushFadeChange(callback: (seconds: number) => void): void {
    this.callbacks.onBrushFadeChange = callback;
  }

  onBrushColorChange(callback: (css: string) => void): void {
    this.callbacks.onBrushColorChange = callback;
  }

  onStripsToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onStripsToggle = callback;
  }

  onStripsModeChange(callback: (mode: 'wave' | 'chase' | 'beat' | 'sparkle') => void): void {
    this.callbacks.onStripsModeChange = callback;
  }

  onGodIdleOrbitToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onGodIdleOrbitToggle = callback;
  }

  onConstellationGuidesToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onConstellationGuidesToggle = callback;
  }

  onMoonRingGuideToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onMoonRingGuideToggle = callback;
  }

  onMoonScaleHudToggle(callback: (enabled: boolean) => void): void {
    this.callbacks.onMoonScaleHudToggle = callback;
  }

  setGodIdleOrbitEnabled(enabled: boolean): void {
    const el = this.elements.godIdleOrbitToggle;
    if (el) el.checked = enabled;
  }

  setConstellationGuidesEnabled(enabled: boolean): void {
    const el = this.elements.constellationGuidesToggle;
    if (el) el.checked = enabled;
  }

  setImageTuningControls(
    settings: ImageTuningSettings,
    options?: { enforceFloors?: boolean },
  ): void {
    this.lastImageTuning = { ...settings };
    if (options?.enforceFloors !== undefined) {
      this.imageTuningEnforceFloors = options.enforceFloors;
    }
    const sliders = [
      {
        el: this.elements.tuneBloomThresholdSlider,
        val: settings.bloomThreshold,
        label: this.elements.tuneBloomThresholdValue,
        decimals: 2,
      },
      {
        el: this.elements.tuneBloomKneeSlider,
        val: settings.bloomKnee,
        label: this.elements.tuneBloomKneeValue,
        decimals: 2,
      },
      {
        el: this.elements.tuneBloomIntensitySlider,
        val: settings.bloomIntensity,
        label: this.elements.tuneBloomIntensityValue,
        decimals: 2,
      },
      {
        el: this.elements.tuneSatCoreSlider,
        val: settings.satCoreOuter,
        label: this.elements.tuneSatCoreValue,
        decimals: 2,
      },
      {
        el: this.elements.tuneSatFalloffSlider,
        val: settings.satCoreInner,
        label: this.elements.tuneSatFalloffValue,
        decimals: 2,
      },
      {
        el: this.elements.tuneAnimIntensitySlider,
        val: settings.animationMasterIntensity,
        label: this.elements.tuneAnimIntensityValue,
        decimals: 2,
      },
    ] as const;
    for (const { el, val, label, decimals } of sliders) {
      if (el) el.value = String(val);
      if (label) label.textContent = val.toFixed(decimals);
    }
  }

  setAudioMuted(muted: boolean): void {
    const btn = this.elements.audioToggleButton;
    if (!btn) return;
    btn.textContent = muted ? 'AUDIO OFF' : 'AUDIO ON';
    btn.classList.toggle('active', !muted);
    btn.setAttribute('aria-pressed', muted ? 'false' : 'true');
    btn.setAttribute('title', muted ? 'Enable audio' : 'Mute audio');
    // A fresh toggle clears any earlier "unavailable" message.
    this.setAudioStatus('');
  }

  /**
   * Audio could not start (no Web Audio, no output device, blocked). Revert the
   * toggle to off and say why; clicking again retries.
   */
  setAudioUnavailable(reason: string): void {
    const btn = this.elements.audioToggleButton;
    if (btn) {
      btn.textContent = 'AUDIO N/A';
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('title', `${reason} Click to retry.`);
    }
    this.setAudioStatus(reason);
  }

  private setAudioStatus(text: string): void {
    const el = document.getElementById('audioStatus');
    if (el) el.textContent = text;
  }

  setIslEnabled(enabled: boolean): void {
    const btn = this.elements.islToggleButton;
    if (!btn) return;
    btn.textContent = enabled ? 'ISL LIGHT SHOW ON' : 'ISL LIGHT SHOW OFF';
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  setIslDensity(density: number): void {
    const slider = this.elements.islDensitySlider;
    const label = this.elements.islDensityValue;
    if (slider) slider.value = String(density);
    if (label) label.textContent = `${Math.round(density * 100)}%`;
  }

  setConjunctionsEnabled(enabled: boolean): void {
    const btn = this.elements.conjunctionToggleButton;
    if (!btn) return;
    btn.textContent = enabled ? 'CLOSE APPROACH ON' : 'CLOSE APPROACH OFF';
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  setConjunctionDensityEnabled(enabled: boolean): void {
    const btn = this.elements.conjunctionDensityButton;
    if (!btn) return;
    btn.textContent = enabled ? 'DENSITY ON' : 'DENSITY OFF';
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  /** Disable the control outright where the pass cannot run (WebGL2 fallback). */
  setConjunctionsAvailable(available: boolean): void {
    const btn = this.elements.conjunctionToggleButton;
    const slider = this.elements.conjunctionThresholdSlider;
    if (btn) {
      btn.disabled = !available;
      btn.setAttribute('aria-disabled', available ? 'false' : 'true');
    }
    if (slider) slider.disabled = !available;
  }

  setConjunctionThresholdKm(km: number): void {
    const slider = this.elements.conjunctionThresholdSlider;
    const label = this.elements.conjunctionThresholdValue;
    if (slider) slider.value = String(km);
    if (label) label.textContent = `${km} km`;
  }

  /** Pair count plus its caveats; see formatConjunctionStatus. */
  setConjunctionStatus(text: string): void {
    const el = this.elements.conjunctionStatus;
    if (el) el.textContent = text;
  }

  /** Frame/data honesty line shown next to the control. */
  setConjunctionDisclaimer(text: string): void {
    const el = this.elements.conjunctionDisclaimer;
    if (el) el.textContent = text;
  }

  setBrushEnabled(enabled: boolean): void {
    const btn = this.elements.brushToggleButton;
    if (!btn) return;
    btn.textContent = enabled ? 'BRUSH ON' : 'BRUSH OFF';
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  /** Disable the controls outright where the pass cannot run (WebGL2 fallback). */
  setBrushAvailable(available: boolean): void {
    const {
      brushToggleButton,
      brushModeSelect,
      brushRadiusSlider,
      brushFadeSlider,
      brushColorInput,
    } = this.elements;
    if (brushToggleButton) {
      brushToggleButton.disabled = !available;
      brushToggleButton.setAttribute('aria-disabled', available ? 'false' : 'true');
    }
    for (const el of [brushModeSelect, brushRadiusSlider, brushFadeSlider, brushColorInput]) {
      if (el) el.disabled = !available;
    }
  }

  setBrushMode(mode: 'point' | 'spray' | 'ring'): void {
    if (this.elements.brushModeSelect) this.elements.brushModeSelect.value = mode;
  }

  setBrushRadiusKm(km: number): void {
    if (this.elements.brushRadiusSlider) this.elements.brushRadiusSlider.value = String(km);
    if (this.elements.brushRadiusValue)
      this.elements.brushRadiusValue.textContent = `${Math.round(km)} km`;
  }

  setBrushFadeSeconds(seconds: number): void {
    if (this.elements.brushFadeSlider) this.elements.brushFadeSlider.value = String(seconds);
    if (this.elements.brushFadeValue)
      this.elements.brushFadeValue.textContent = `${seconds.toFixed(1)} s`;
  }

  setBrushColor(css: string): void {
    if (this.elements.brushColorInput) this.elements.brushColorInput.value = css;
  }

  setBrushStatus(text: string): void {
    const el = this.elements.brushStatus;
    if (el) el.textContent = text;
  }

  setStripsEnabled(enabled: boolean): void {
    const btn = this.elements.stripsToggleButton;
    if (!btn) return;
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  /** Disable the controls outright where the pass cannot run (WebGL2 fallback). */
  setStripsAvailable(available: boolean): void {
    const { stripsToggleButton, stripsModeSelect } = this.elements;
    if (stripsToggleButton) {
      stripsToggleButton.disabled = !available;
      stripsToggleButton.setAttribute('aria-disabled', available ? 'false' : 'true');
    }
    if (stripsModeSelect) stripsModeSelect.disabled = !available;
  }

  setStripsMode(mode: 'wave' | 'chase' | 'beat' | 'sparkle'): void {
    if (this.elements.stripsModeSelect) this.elements.stripsModeSelect.value = mode;
  }

  setStripsStatus(text: string): void {
    const el = this.elements.stripsStatus;
    if (el) el.textContent = text;
  }

  setTrailsEnabled(enabled: boolean): void {
    const btn = this.elements.trailsToggleButton;
    if (!btn) return;
    btn.textContent = enabled ? 'TRAILS ON' : 'TRAILS OFF';
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  }

  setTrailLengthMode(mode: 'short' | 'medium' | 'long'): void {
    const sel = this.elements.trailsLengthSelect;
    if (!sel) return;
    sel.value = mode;
  }

  setExposureControls(settings: {
    mode: ExposureMode;
    manualExposure: number;
    adaptationSpeed: number;
    tonemapMode: TonemapMode;
  }): void {
    const modeSel = this.elements.exposureModeSelect;
    const manualSlider = this.elements.manualExposureSlider;
    const manualValue = this.elements.manualExposureValue;
    const speedSlider = this.elements.exposureSpeedSlider;
    const speedValue = this.elements.exposureSpeedValue;
    const tonemapSel = this.elements.tonemapModeSelect;

    if (modeSel) modeSel.value = settings.mode;
    if (manualSlider) {
      manualSlider.value = settings.manualExposure.toFixed(2);
      manualSlider.disabled = settings.mode === 'auto';
    }
    if (manualValue) {
      manualValue.textContent = `${settings.manualExposure.toFixed(2)}x`;
    }
    if (speedSlider) {
      speedSlider.value = settings.adaptationSpeed.toFixed(1);
    }
    if (speedValue) {
      speedValue.textContent = settings.adaptationSpeed.toFixed(1);
    }
    if (tonemapSel) {
      tonemapSel.value = String(settings.tonemapMode);
    }
  }

  createSimTransport(getClock: () => SimClock): void {
    this.getClock = getClock;
    createSimTransportControl({
      elements: this.elements,
      getClock,
    });
  }

  updateSimClock(clock: SimClock): void {
    updateSimClockHud(this.elements, clock);
    if (this.getClock) {
      syncTransportUi({ elements: this.elements, getClock: this.getClock });
    }
  }

  /** @deprecated Use updateSimClock */
  updateSimTime(_simTime: number): void {
    if (this.getClock) {
      this.updateSimClock(this.getClock());
    }
  }

  /** @deprecated SimClock is the source of truth; kept for API compatibility. */
  onTimeScaleChange(_callback: (scale: number) => void): void {
    // Rate changes flow through SimClock transport UI.
  }

  getButtons(): HTMLButtonElement[] {
    return this.elements.buttons;
  }

  static createUI(): string {
    return `
      <div id="ui">
        <div class="title">◈ GROK ZEPHYR</div>
        <div class="stat" id="s-alt">Altitude : 720 km</div>
        <div class="stat" id="s-fleet">Fleet    : 1,048,576</div>
        <div class="stat" id="s-fps">FPS      : --</div>
        <div class="stat" id="s-view">View     : 720km Horizon</div>
        <div class="stat" id="s-visible">Visible  : --</div>
      </div>
      <div id="controls">
        <section class="control-group control-group-view" aria-label="View Modes">
          <div class="group-label">VIEW MODES</div>
          <div class="view-btn-grid">
            <button class="vbtn active" id="btn0">720km HORIZON</button>
            <button class="vbtn" id="btn1">GOD VIEW</button>
            <button class="vbtn" id="btn2">FLEET POV</button>
            <button class="vbtn" id="btn3">GROUND VIEW</button>
            <button class="vbtn" id="btn4">MOON VIEW</button>
            <button class="vbtn" id="btn5">SKYLINE</button>
          </div>
          <div class="view-extra-row">
            <button class="vbtn" id="btnDemo" data-no-interrupt-demo="true">CINEMATIC DEMO</button>
            <button class="vbtn active" id="btnDemoAuto">AUTO DEMO: ON</button>
          </div>
        </section>
      </div>
      <div id="horizon-limb-line" aria-hidden="true"></div>
      <div id="horizon-indicator">
        <div>Earth Radius: 6,371 km</div>
        <div>Orbit Altitude: 550 km</div>
        <div>Camera Altitude: 720 km</div>
        <div>Horizon Distance: ~2,970 km</div>
      </div>
      <div id="error"></div>
    `;
  }
}
