/**
 * Focus Manager
 * Selects satellites by raycast and keeps the camera locked to the chosen satellite.
 */

import type { Vec3 } from '@/types/index.js';
import type { CameraController } from '@/camera/CameraController.js';
import type { SatelliteCatalog } from '@/data/SatelliteCatalog.js';
import { mat4inv, v3dot, v3len, v3norm, v3scale, v3sub } from '@/utils/math.js';
import { CONSTANTS } from '@/types/constants.js';
import { SHELL_MEAN_MOTIONS, SHELL_RADII_KM } from '@/core/OrbitalElements.js';
import { sgp4ErrorLabel } from '@/physics/extendedElements.js';
import type { Sgp4PropagationClass } from '@/physics/TlePropagator.js';

/** Inspector copy per propagation class — deliberately not an SSA claim. */
const PROPAGATION_LABELS: Record<Sgp4PropagationClass, string> = {
  'sgp4-gpu': 'GPU SGP4 (LEO)',
  'sdp4-cpu': 'CPU SDP4 (deep space)',
  j2: 'J2 fallback',
};
import { getActiveFleetSize } from '@/core/FleetScale.js';

export type FocusSelection = {
  index: number;
  position: Vec3;
  velocity: Vec3;
  altitude: number;
  speed: number;
};

export type FocusSelectionCallback = (selection: FocusSelection | null) => void;

/** Live constellation-level data shown in the stats section of the inspector */
export type ConstellationStats = {
  viewModeName: string;
  physicsModeName: string;
  timeScale: number;
  dataSource: string;
  visibleCount: number;
  animationPattern: string;
};

const SHELL_NAMES = ['340 km', '550 km', '1,150 km'];

/** Threshold above which time-scale labels use the k× abbreviation (e.g. 1000× → 1.0k×) */
const TIME_SCALE_K_THRESHOLD = 1000;

/** Orbital data used for inspector live updates and legacy raycast. */
export interface FocusBufferSource {
  getOrbitalElementData(): Float32Array;
  calculateSatellitePosition(index: number, time: number): Vec3;
  calculateSatelliteVelocity(index: number, time: number): Vec3;
  getSgp4Status?(index: number): {
    error: number | null;
    epochJd: number;
    propagation?: Sgp4PropagationClass | null;
  };
}

export class FocusManager {
  private selectedIndex = -1;
  private focusOverlay: HTMLDivElement;
  private previousModeIndex = 0;
  private currentTime = 0;
  private cameraPosition: Vec3 = [0, 0, 0];
  private constellationStats: ConstellationStats = {
    viewModeName: '—',
    physicsModeName: '—',
    timeScale: 1,
    dataSource: '—',
    visibleCount: 0,
    animationPattern: 'None',
  };
  private catalog: SatelliteCatalog | null = null;
  private catalogSimTime = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private camera: CameraController,
    private buffers: FocusBufferSource,
    private selectionChanged: FocusSelectionCallback,
  ) {
    this.focusOverlay = this.createOverlay();
    this.hideOverlay();
  }

  isFocused(): boolean {
    return this.selectedIndex >= 0;
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  /** Update the current camera position for distance-from-camera calculations. */
  setCameraPosition(pos: Vec3): void {
    this.cameraPosition = pos;
  }

  /** Update the live constellation stats shown in the bottom section of the inspector. */
  setConstellationStats(stats: ConstellationStats): void {
    this.constellationStats = stats;
  }

  setCatalog(catalog: SatelliteCatalog): void {
    this.catalog = catalog;
  }

  /** Highlight + inspector without changing camera mode. */
  showSelection(
    selection: FocusSelection,
    catalog: SatelliteCatalog,
    simTime: number,
  ): void {
    this.selectedIndex = selection.index;
    this.catalog = catalog;
    this.catalogSimTime = simTime;
    this.selectionChanged(selection);
    this.showOverlay(selection);
  }

  /** Camera follow / Fleet POV ride — uses FocusManager orbit lock. */
  followSelection(selection: FocusSelection): void {
    this.selectedIndex = selection.index;
    this.previousModeIndex = this.camera.getViewModeIndex();
    this.camera.setFocusSatellite(selection.index, 70, this.currentTime);
    this.selectionChanged(selection);
    this.showOverlay(selection);
  }

  selectSatellite(selection: FocusSelection): void {
    this.followSelection(selection);
  }

  releaseFocus(): void {
    if (this.selectedIndex < 0) return;
    const wasFollowing = this.camera.getFocusSatelliteIndex() !== null;
    this.selectedIndex = -1;
    this.hideOverlay();
    if (wasFollowing) {
      this.camera.clearFocus();
      this.camera.setViewMode(this.previousModeIndex);
    }
    this.selectionChanged(null);
  }

  update(time: number): void {
    this.currentTime = time;
    if (this.selectedIndex < 0) return;

    const position = this.buffers.calculateSatellitePosition(this.selectedIndex, time);
    const velocityDir = this.buffers.calculateSatelliteVelocity(this.selectedIndex, time);
    const speed = this.getOrbitalSpeed(this.selectedIndex);
    const velocity = v3scale(velocityDir, speed);

    const altitude = Math.max(0, v3len(position) - CONSTANTS.EARTH_RADIUS_KM);
    this.catalogSimTime = time;
    this.updateOverlay({
      index: this.selectedIndex,
      position,
      velocity,
      altitude,
      speed,
    });
  }

  raycast(
    clientX: number,
    clientY: number,
    cameraState: { position: Vec3; target: Vec3; up: Vec3 },
    viewProjection: Float32Array,
    time: number,
  ): FocusSelection | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * 2.0 - 1.0;
    const y = 1.0 - ((clientY - rect.top) / rect.height) * 2.0;

    const invVP = mat4inv(viewProjection);
    const near = this.unproject(invVP, [x, y, 0, 1]);
    const far = this.unproject(invVP, [x, y, 1, 1]);
    const rayOrigin = cameraState.position;
    const rayDir = v3norm(v3sub(far, near));

    const coarseStep = 1024;
    const coarseThreshold2 = 300 * 300;
    let bestIndex = -1;
    let bestDist2 = Number.POSITIVE_INFINITY;

    for (let idx = 0; idx < getActiveFleetSize(); idx += coarseStep) {
      const pos = this.buffers.calculateSatellitePosition(idx, time);
      const dist2 = this.pointToRayDist2(pos, rayOrigin, rayDir);
      if (dist2 < bestDist2 && this.isPointInFront(pos, rayOrigin, rayDir)) {
        bestDist2 = dist2;
        bestIndex = idx;
      }
    }

    if (bestIndex < 0 || bestDist2 > coarseThreshold2) {
      return null;
    }

    const windowRadius = 8192;
    const start = Math.max(0, bestIndex - windowRadius);
    const end = Math.min(getActiveFleetSize() - 1, bestIndex + windowRadius);
    let closestIndex = -1;
    let closestDist2 = Number.POSITIVE_INFINITY;

    for (let idx = start; idx <= end; idx++) {
      const pos = this.buffers.calculateSatellitePosition(idx, time);
      if (!this.isPointInFront(pos, rayOrigin, rayDir)) continue;
      const dist2 = this.pointToRayDist2(pos, rayOrigin, rayDir);
      if (dist2 < closestDist2) {
        closestDist2 = dist2;
        closestIndex = idx;
      }
    }

    if (closestIndex < 0 || closestDist2 > 150 * 150) {
      return null;
    }

    const position = this.buffers.calculateSatellitePosition(closestIndex, time);
    const velocityDir = this.buffers.calculateSatelliteVelocity(closestIndex, time);
    const speed = this.getOrbitalSpeed(closestIndex);
    const velocity = v3scale(velocityDir, speed);
    const altitude = Math.max(0, v3len(position) - CONSTANTS.EARTH_RADIUS_KM);

    return { index: closestIndex, position, velocity, altitude, speed };
  }

  private getOrbitalSpeed(index: number): number {
    const data = this.buffers.getOrbitalElementData();
    const i = index * 4;
    const shellData = data[i + 3];
    const shellIndex = (shellData >> 8) & 0xff;
    const radius = SHELL_RADII_KM[shellIndex] ?? SHELL_RADII_KM[1];
    const meanMotion = SHELL_MEAN_MOTIONS[shellIndex] ?? SHELL_MEAN_MOTIONS[1];
    return radius * meanMotion;
  }

  private unproject(inv: Float32Array, point: [number, number, number, number]): Vec3 {
    const x = point[0];
    const y = point[1];
    const z = point[2];
    const w = point[3];
    const xp = inv[0] * x + inv[4] * y + inv[8] * z + inv[12] * w;
    const yp = inv[1] * x + inv[5] * y + inv[9] * z + inv[13] * w;
    const zp = inv[2] * x + inv[6] * y + inv[10] * z + inv[14] * w;
    const wp = inv[3] * x + inv[7] * y + inv[11] * z + inv[15] * w;
    return [xp / wp, yp / wp, zp / wp];
  }

  private pointToRayDist2(point: Vec3, origin: Vec3, direction: Vec3): number {
    const difference = v3sub(point, origin);
    const t = v3dot(difference, direction);
    const closest = v3sub(difference, v3scale(direction, t));
    return v3dot(closest, closest);
  }

  private isPointInFront(point: Vec3, origin: Vec3, direction: Vec3): boolean {
    const difference = v3sub(point, origin);
    return v3dot(difference, direction) > 0.0;
  }

  private createOverlay(): HTMLDivElement {
    const overlay = document.createElement('div');
    overlay.id = 'satellite-focus-info';
    overlay.className = 'satellite-inspector';
    document.body.appendChild(overlay);
    // Use event delegation so the close button works regardless of innerHTML re-renders.
    overlay.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('.inspector-close-btn')) {
        this.releaseFocus();
      } else if (target.closest('.inspector-follow-btn')) {
        overlay.dispatchEvent(new CustomEvent('satellite-follow', { bubbles: true }));
      } else if (target.closest('.inspector-frame-btn')) {
        overlay.dispatchEvent(new CustomEvent('satellite-frame-god', { bubbles: true }));
      }
    });
    return overlay;
  }

  private showOverlay(selection: FocusSelection): void {
    this.focusOverlay.classList.remove('satellite-inspector--hidden');
    this.focusOverlay.classList.add('satellite-inspector--visible');
    this.updateOverlay(selection);
  }

  private hideOverlay(): void {
    this.focusOverlay.classList.remove('satellite-inspector--visible');
    this.focusOverlay.classList.add('satellite-inspector--hidden');
  }

  private getShellIndex(satelliteIndex: number): number {
    const data = this.buffers.getOrbitalElementData();
    // The fourth float of each satellite's orbital-element entry is bit-packed:
    //   bits 15-8 → shell index (0 = 340 km, 1 = 550 km, 2 = 1 150 km)
    //   bits  7-0 → colour index
    const shellData = data[satelliteIndex * 4 + 3];
    return (shellData >> 8) & 0xff;
  }

  private updateOverlay(selection: FocusSelection): void {
    const { index, altitude, speed, position, velocity } = selection;

    const shellIndex = this.getShellIndex(index);
    const shellName = SHELL_NAMES[shellIndex] ?? `Shell ${shellIndex}`;
    const identity = this.catalog?.getIdentity(index);
    const live = this.catalog?.buildLiveMetadata(
      index,
      position,
      this.catalogSimTime,
      this.buffers.getOrbitalElementData(),
      speed,
    );

    const distFromCamera = v3len(v3sub(position, this.cameraPosition));
    const stats = this.constellationStats;
    const timeScaleLabel =
      stats.timeScale >= TIME_SCALE_K_THRESHOLD
        ? `${(stats.timeScale / TIME_SCALE_K_THRESHOLD).toFixed(1)}k×`
        : `${stats.timeScale.toFixed(0)}×`;

    const title = identity?.name ?? `SAT #${index.toLocaleString()}`;
    const noradLine =
      identity?.noradId !== null && identity?.noradId !== undefined
        ? `<div class="inspector-row">
            <span class="inspector-label">NORAD</span>
            <span class="inspector-value inspector-accent">${identity.noradId}</span>
          </div>`
        : '';
    const proceduralLine =
      identity?.kind === 'procedural'
        ? `<div class="inspector-row">
            <span class="inspector-label">Walker</span>
            <span class="inspector-value">plane ${identity.plane} · slot ${identity.slot}</span>
          </div>`
        : '';
    const orbitLines = live
      ? `<div class="inspector-row">
          <span class="inspector-label">Inclination</span>
          <span class="inspector-value">${live.inclinationDeg.toFixed(2)}°</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Period</span>
          <span class="inspector-value">${live.periodMin.toFixed(1)} min</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Subpoint</span>
          <span class="inspector-value inspector-mono">${live.latLonLabel}</span>
        </div>`
      : '';

    this.focusOverlay.innerHTML = `
      <div class="inspector-header">
        <span class="inspector-title"><span aria-label="Satellite">🛰</span> ${title}</span>
        <button class="inspector-close-btn" title="Close (Esc or double-click)">✕</button>
      </div>
      <div class="inspector-separator"></div>
      <div class="inspector-section">
        <div class="inspector-row">
          <span class="inspector-label">Index</span>
          <span class="inspector-value">#${index.toLocaleString()}</span>
        </div>
        ${noradLine}
        ${proceduralLine}
        <div class="inspector-row">
          <span class="inspector-label">Shell</span>
          <span class="inspector-value inspector-accent">${shellName} orbit</span>
        </div>
        ${
          this.buffers.getSgp4Status
            ? (() => {
                const status = this.buffers.getSgp4Status!(index);
                const sgp4Text =
                  status.error !== null
                    ? `SGP4 ${sgp4ErrorLabel(status.error)}`
                    : status.epochJd > 0
                      ? `SGP4 ok · epoch ${status.epochJd.toFixed(5)} JD`
                      : '';
                const propagationRow =
                  status.error === null && status.propagation
                    ? `<div class="inspector-row">
          <span class="inspector-label">Propagator</span>
          <span class="inspector-value">${PROPAGATION_LABELS[status.propagation]}</span>
        </div>`
                    : '';
                return (
                  (sgp4Text
                    ? `<div class="inspector-row">
          <span class="inspector-label">SGP4</span>
          <span class="inspector-value">${status.error !== null ? '⚠ ' : ''}${sgp4Text}</span>
        </div>`
                    : '') + propagationRow
                );
              })()
            : ''
        }
        <div class="inspector-row">
          <span class="inspector-label">Altitude</span>
          <span class="inspector-value">${altitude.toFixed(1)} km</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Speed</span>
          <span class="inspector-value">${speed.toFixed(3)} km/s</span>
        </div>
        ${orbitLines}
        <div class="inspector-row">
          <span class="inspector-label">Distance</span>
          <span class="inspector-value">${distFromCamera.toFixed(0)} km</span>
        </div>
        <div class="inspector-row inspector-row--secondary">
          <span class="inspector-label">Velocity</span>
          <span class="inspector-value inspector-mono">${velocity[0].toFixed(2)}, ${velocity[1].toFixed(2)}, ${velocity[2].toFixed(2)}</span>
        </div>
      </div>
      <div class="inspector-actions">
        <button class="inspector-follow-btn" type="button">Follow</button>
        <button class="inspector-frame-btn" type="button">Frame in God View</button>
      </div>
      <div class="inspector-divider">
        <span class="inspector-section-title">CONSTELLATION</span>
      </div>
      <div class="inspector-section inspector-section--stats">
        <div class="inspector-row">
          <span class="inspector-label">View</span>
          <span class="inspector-value">${stats.viewModeName}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Physics</span>
          <span class="inspector-value">${stats.physicsModeName}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Time Scale</span>
          <span class="inspector-value inspector-accent">${timeScaleLabel}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Visible</span>
          <span class="inspector-value">${stats.visibleCount.toLocaleString()}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-label">Source</span>
          <span class="inspector-value">${stats.dataSource}</span>
        </div>
      </div>
      <div class="inspector-hint">Esc / double-click to clear selection</div>
    `;
  }
}
