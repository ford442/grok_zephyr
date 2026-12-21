import { resolveBackgroundMode, setBackgroundMode } from '@/core/background.js';
import { getActiveFleetSize } from '@/core/FleetScale.js';
import { formatConjunctionStatus } from '@/app/ConjunctionController.js';
import type { CameraState } from '@/camera/CameraController.js';
import type { ViewMode } from '@/types/index.js';
import { skylineEmissiveScale } from '@/core/ViewTuningProfile.js';
import { v3dot, v3norm, smoothstep } from '@/utils/math.js';
import { getBackgroundModeIndex } from '@/core/background.js';
import { estimateVisibleSatellites, recordPassTimings } from '@/app/FrameProfilerEstimates.js';
import { resolveCullBenchmarkMode } from '@/core/CullingOptions.js';
import { getDrawableSize } from '@/app/MobilePresentation.js';
import {
  applyGroundPresetEffects,
  applyHorizonViewEffects,
  applyGodViewEffects,
  applyFleetViewEffects,
  applyViewTuning,
} from '@/app/ViewModeCoordinator.js';
import {
  buildConstellationStats,
  resolveViewDescriptor,
  sunPositionForRuntime,
  writeUniforms,
} from '@/app/UniformWriter.js';
import type { AppRuntime } from '@/app/AppRuntime.js';
import { writeIslParams } from '@/app/IslController.js';
import { syncStrips } from '@/app/StripsController.js';
import { StripsMode } from '@/physics/skyStrips.js';
import { tickGrowth } from '@/growth/GrowthController.js';
import type { SatelliteFrameBuffers } from '@/core/buffer/bufferTypes.js';
import { OffscreenCapture, isOffscreenCaptureEnabled } from '@/capture/OffscreenCapture.js';
import { stationGpuState } from '@/ground/GroundStation.js';
import {
  dispatchGpuTrailWork,
  isGpuTrailDriven,
  recordTrailSamplesForCamera,
  updateTrailGeometryCpu,
} from '@/app/frameLoop/trails.js';

function frameBuffers(rt: AppRuntime): SatelliteFrameBuffers | null {
  return rt.buffers;
}

export class FrameLoopState {
  animationId = 0;
  isRunning = false;
  lastTime = 0;
  benchCullMode = resolveCullBenchmarkMode();
  benchCullLastSwitch = 0;
  benchCullViewIndex = 0;
  offscreenCapture: OffscreenCapture | null = null;
}

/**
 * View-independent compute: orbital propagation, beams, ISL topology and close
 * approaches. Encoded once per frame — the XR path runs it once for both eyes.
 */
export function encodeViewIndependentCompute(
  rt: AppRuntime,
  encoder: GPUCommandEncoder,
  time: number,
  viewMode: ViewMode,
): { conjunctionsActive: boolean } {
  const pipeline = rt.pipeline;
  if (!pipeline) return { conjunctionsActive: false };

  rt.profiler.beginGPUTimestamp('orbital');
  pipeline.encodeComputePass(encoder);
  rt.profiler.endGPUTimestamp('orbital');

  // History ring was just written by the orbital pass. Expand ribbons before
  // the trail draw. CPU sampling stays a no-op while this path is live.
  dispatchGpuTrailWork(rt, encoder);

  rt.profiler.beginGPUTimestamp('beam');
  pipeline.encodeBeamComputePass(encoder);
  rt.profiler.endGPUTimestamp('beam');

  if (rt.simulation.islEnabled && viewMode !== 'ground') {
    writeIslParams(rt);
    pipeline.encodeIslComputePass(encoder);
  }

  // Close approaches: no dispatches, no readback and no bound buffers unless
  // the feature is on. Skipped in ground view for the same reason ISL is —
  // the markers are orbital-scale and meaningless from the surface.
  const conjunctionsActive = rt.simulation.conjunctionsEnabled && viewMode !== 'ground';
  if (conjunctionsActive) {
    pipeline.writeConjunctionParams(true, rt.simulation.conjunctionThresholdKm, time);
    rt.profiler.beginGPUTimestamp('conjunction');
    pipeline.encodeConjunctionComputePass(encoder);
    rt.profiler.endGPUTimestamp('conjunction');
  }
  return { conjunctionsActive };
}

export interface ViewDependentSceneOptions {
  cameraState: CameraState;
  simTime: number;
  conjunctionsActive: boolean;
  /** Scene variant to draw. XR always passes 'horizon-720' (no ground/skyline/moon). */
  viewMode: ViewMode;
}

/**
 * View-dependent work for the view whose `Uni` block is current: frustum cull,
 * scene, ISL / conjunction draws, trails, overlays and volumetric beams into the
 * HDR target. XR encodes this once per eye after copying that eye's block in.
 */
export function encodeViewDependentScene(
  rt: AppRuntime,
  encoder: GPUCommandEncoder,
  opts: ViewDependentSceneOptions,
): void {
  const pipeline = rt.pipeline;
  if (!pipeline || !rt.earthVertexBuffer || !rt.earthIndexBuffer) return;
  const { cameraState, simTime, conjunctionsActive, viewMode } = opts;

  if (pipeline.isGpuCullingEnabled()) {
    rt.profiler.beginGPUTimestamp('cull');
    pipeline.encodeCullPass(encoder);
    rt.profiler.endGPUTimestamp('cull');
  }

  rt.profiler.beginGPUTimestamp('scene');
  if (viewMode === 'ground') {
    const hz = rt.groundObserver.getHorizonSettings();
    pipeline.setGroundViewParams(hz.oceanBias, hz.urbanGlow, hz.overlayFade, hz.hazeBoost);
    pipeline.encodeGroundScenePass(encoder);
  } else {
    pipeline.encodeScenePass(
      encoder,
      rt.earthVertexBuffer,
      rt.earthIndexBuffer,
      rt.earthIndexCount,
      viewMode === 'moon',
    );
    if (rt.simulation.islEnabled) {
      pipeline.encodeIslPass(encoder);
    }
    if (conjunctionsActive) {
      if (rt.simulation.conjunctionDensityEnabled) {
        pipeline.encodeConjunctionDensityPass(encoder);
      }
      pipeline.encodeConjunctionPass(encoder);
    }
  }

  if (rt.trailRenderer) {
    pipeline.encodeTrailPass(encoder, rt.trailRenderer);
  }

  if (viewMode === 'god' && rt.constellationGuides?.isEnabled()) {
    pipeline.encodeConstellationGuidesPass(encoder, rt.constellationGuides);
  }

  if (viewMode === 'moon') {
    rt.moonRingGuide?.setSubtleRing(true);
    pipeline.encodeMoonOverlayPass(encoder, rt.moonRingGuide);
    rt.ui.setMoonScaleAnnotation(rt.moonScaleHudEnabled);
  } else {
    rt.ui.setMoonScaleAnnotation(false);
  }

  // A timestamp scope can't nest, so 'scene' closes here and reopens after
  // volumetrics gets its own — skyline below still lands back in 'scene'.
  rt.profiler.endGPUTimestamp('scene');

  if (rt.volumetricBeamRenderer) {
    rt.profiler.beginGPUTimestamp('volumetrics');
    rt.volumetricBeamRenderer.encodeRaymarchPass(encoder);
    rt.volumetricBeamRenderer.encodeCompositePass(encoder, pipeline.getHDRView());
    rt.profiler.endGPUTimestamp('volumetrics');
  }

  rt.profiler.beginGPUTimestamp('scene');

  if (viewMode === 'skyline' && rt.context) {
    rt.skyline.setObserver(cameraState.position);
    const { width: canvasW, height: canvasH } = rt.context.getCanvasSize();
    const cityViewProj = rt.skyline.computeCityViewProj(
      cameraState.position,
      cameraState.target,
      cameraState.up,
      canvasW / canvasH,
      cameraState.fov,
    );
    const sunPosSky = sunPositionForRuntime(rt);
    const sunDir = v3norm(sunPosSky);
    const up = v3norm(cameraState.position);
    let nightFactor = smoothstep(0.1, -0.1, v3dot(up, sunDir));
    nightFactor = Math.max(nightFactor, 0.94);
    rt.skyline.updateUniform(
      rt.context.getDevice(),
      cityViewProj,
      cameraState.position,
      sunDir,
      nightFactor,
      simTime,
      skylineEmissiveScale(rt.view.imageTuning.coreBoost),
      rt.simulation.skylineDisplayMode,
    );
    pipeline.encodeSkylinePass(encoder, rt.skyline.buildingCount);
  }

  rt.profiler.endGPUTimestamp('scene');
}

export function createWebGPURenderLoop(rt: AppRuntime): (timestamp: number) => void {
  const render = (timestamp: number): void => {
    if (
      !rt.loop.isRunning ||
      !rt.context ||
      !rt.pipeline ||
      !rt.earthVertexBuffer ||
      !rt.earthIndexBuffer
    ) {
      return;
    }

    const size = getDrawableSize(rt);
    if (!size) {
      rt.loop.animationId = requestAnimationFrame(render);
      return;
    }
    const { width, height } = size;
    if (width !== rt.canvas.width || height !== rt.canvas.height) {
      rt.handleResize();
    }

    if (isOffscreenCaptureEnabled() && rt.context && !rt.loop.offscreenCapture) {
      rt.loop.offscreenCapture = new OffscreenCapture(
        rt.context.getDevice(),
        rt.context.getFormat(),
      );
    }

    const time = timestamp * 0.001;
    const deltaTime = Math.min(time - rt.loop.lastTime, 0.1);
    rt.loop.lastTime = time;
    rt.simulation.clock.tick(deltaTime);
    tickGrowth(rt, deltaTime);
    const simTime = rt.simulation.clock.simTime;

    applyViewTuning(rt, time);
    applyGroundPresetEffects(rt, deltaTime);
    // Reduced motion suppresses camera motion the user did not ask for:
    // idle drift, idle orbit, and the auto-starting cinematic.
    const calmMotion = rt.a11y?.prefersReducedMotion ?? false;
    if (!calmMotion) {
      rt.camera.updateHorizonDrift(time, deltaTime);
      rt.camera.updateGodIdleOrbit(time, deltaTime);
    }

    if (
      !calmMotion &&
      rt.simulation.demoAutoEnabled &&
      !rt.camera.isCinematicActive() &&
      time - rt.simulation.lastUserActivityTime >= rt.demoIdleTimeoutSeconds
    ) {
      rt.camera.startCinematic(time);
    }

    setBackgroundMode(resolveBackgroundMode(rt.camera.getViewMode()));
    rt.profiler.beginFrame(timestamp);

    if (rt.camera.getViewMode() === 'ground') {
      rt.groundObserver.update();
    }

    rt.camera.setFleetHostIndex(rt.fleetHostIndex);
    rt.camera.setGroundStation(rt.simulation.groundStations.active, rt.simulation.clock.simUtcMs);
    const simBuffers = frameBuffers(rt);
    const cameraState = rt.camera.calculateCamera(
      (idx, t) => simBuffers!.calculateSatellitePosition(idx, t),
      (idx, t) => simBuffers!.calculateSatelliteVelocity(idx, t),
      time,
    );
    // Mono path: one ViewDescriptor from camera (stereo/XR can pass explicit descriptors).
    const viewDesc = resolveViewDescriptor(rt, time, cameraState, width, height);
    const viewProjection = viewDesc.viewProjection;
    const guideSatellite =
      rt.selectedSatelliteIndex >= 0
        ? simBuffers!.calculateSatellitePosition(rt.selectedSatelliteIndex, simTime)
        : null;
    rt.groundStationGuides.update({
      station: rt.simulation.groundStations.active,
      utcMs: rt.simulation.clock.simUtcMs,
      satellite: guideSatellite,
      camera: cameraState,
      viewProjection,
      showFootprint: rt.simulation.groundStations.showFootprint,
      showLos: rt.simulation.groundStations.showLos,
    });
    const sunPos = sunPositionForRuntime(rt);
    applyHorizonViewEffects(rt, cameraState, viewProjection, sunPos, height);
    applyGodViewEffects(rt, cameraState);
    applyFleetViewEffects(rt, simTime);
    const gpuTrails = isGpuTrailDriven(rt);
    if (!gpuTrails) {
      recordTrailSamplesForCamera(rt, simTime, cameraState);
    }

    if (rt.focusManager) {
      rt.focusManager.setCameraPosition(cameraState.position);
      rt.focusManager.setConstellationStats(buildConstellationStats(rt));
      rt.focusManager.update(simTime);
    }
    rt.groundStationPanel?.tick();

    if (rt.trailRenderer && !gpuTrails) {
      updateTrailGeometryCpu(rt, simTime, cameraState);
    }
    writeUniforms(rt, time, deltaTime, cameraState, viewDesc);
    simBuffers?.tickSgp4Reanchor(simTime);
    if (rt.buffers) {
      rt.ui.updateSgp4Reanchor(rt.buffers.getLastReanchorMainMs());
    }
    rt.pipeline.updateDepthOfFieldFocus(
      cameraState.position,
      rt.selectedSatelliteIndex,
      time,
      deltaTime,
      (idx, t) => simBuffers!.calculateSatellitePosition(idx, t),
    );

    const encoder = rt.context.createCommandEncoder('frame');

    const viewMode = rt.camera.getViewMode();
    const { conjunctionsActive } = encodeViewIndependentCompute(rt, encoder, time, viewMode);

    // Sky Strips (low half of the scratch) then Light Brush (high half). Each
    // pass preserves the other's bits, so both show at once.
    rt.pipeline.setAnimScratchUsers({
      brush: rt.brush.ownsScratch(),
      strips: rt.strips.usesScratch(),
    });
    if (rt.strips.usesScratch()) {
      const strips = rt.strips;
      const bands = strips.enabled && strips.mode === StripsMode.BEAT ? rt.audio.getBands() : null;
      if (strips.enabled) syncStrips(rt, bands !== null);
      // Null when idle; one CLEAR dispatch right after it stops drawing.
      const stripsParams = strips.tick(deltaTime, { bands, reducedMotion: calmMotion });
      if (stripsParams) rt.pipeline.encodeStripsPass(encoder, stripsParams);
    }

    // Light Brush: builds stamps against this frame's camera and dispatches only
    // while a stroke is live or paint is still fading.
    const brushParams = rt.brush.tick(deltaTime, {
      cameraPosition: cameraState.position,
      cameraUp: cameraState.up,
      view: viewDesc.view,
      projection: viewDesc.projection,
      getRect: () => rt.canvas.getBoundingClientRect(),
    });
    if (brushParams) {
      rt.pipeline.encodeBrushPass(encoder, brushParams);
    }

    encodeViewDependentScene(rt, encoder, {
      cameraState,
      simTime,
      conjunctionsActive,
      viewMode,
    });

    rt.profiler.beginGPUTimestamp('post');
    const sceneSourceView = rt.pipeline.encodeDepthOfFieldPasses(encoder);
    const motionBlurSourceView = rt.pipeline.encodeMotionBlurPass(encoder, sceneSourceView);
    rt.pipeline.encodeAutoExposurePasses(encoder, motionBlurSourceView, deltaTime);
    rt.profiler.endGPUTimestamp('post');

    rt.profiler.beginGPUTimestamp('bloom');
    rt.pipeline.encodeBloomPasses(encoder, motionBlurSourceView);
    rt.profiler.endGPUTimestamp('bloom');

    rt.profiler.beginGPUTimestamp('post');

    const { width: canvasWidth, height: canvasHeight } = rt.context.getCanvasSize();
    const offscreen = rt.loop.offscreenCapture;
    const screenView = offscreen
      ? offscreen.getColorView(canvasWidth, canvasHeight)
      : rt.context.getContext().getCurrentTexture().createView();

    if (rt.postProcessStack) {
      rt.pipeline.encodeCompositePass(
        encoder,
        rt.pipeline.getCompositeIntermediateView(),
        canvasWidth,
        canvasHeight,
        motionBlurSourceView,
      );
      rt.postProcessStack.execute(
        encoder,
        rt.pipeline.getCompositeIntermediateView(),
        screenView,
        canvasWidth,
        canvasHeight,
        deltaTime,
      );
    } else {
      rt.pipeline.encodeCompositePass(
        encoder,
        screenView,
        canvasWidth,
        canvasHeight,
        motionBlurSourceView,
      );
    }

    rt.profiler.endGPUTimestamp('post');
    rt.profiler.resolveTimestamps(encoder);

    offscreen?.encodeReadback(encoder);

    rt.context.submit([encoder.finish()]);
    void offscreen?.finishReadback();

    if (!rt.profiler.hasGpuTimings()) {
      recordPassTimings(rt);
    }
    void rt.profiler.readbackTimestamps();

    if (conjunctionsActive) {
      void rt.pipeline.consumeConjunctionStats().then((stats) => {
        if (!stats) return;
        const fleetSize = getActiveFleetSize();
        rt.profiler.setConjunctionCoverage({ binned: stats.binned, fleet: fleetSize });
        rt.ui.setConjunctionStatus(
          formatConjunctionStatus({
            enabled: true,
            pairCount: stats.pairCount,
            truncated: stats.truncated,
            fleetSize,
            unavailableReason: rt.simulation.conjunctionUnavailableReason,
          }),
        );
      });
    } else {
      rt.profiler.setConjunctionCoverage(null);
      rt.ui.setConjunctionStatus(
        formatConjunctionStatus({
          enabled: false,
          pairCount: 0,
          truncated: false,
          fleetSize: getActiveFleetSize(),
          unavailableReason: rt.simulation.conjunctionUnavailableReason,
        }),
      );
    }

    if (rt.pipeline.isGpuCullingEnabled()) {
      void rt.pipeline.consumeVisibleSatelliteCount().then((count) => {
        if (count !== null) {
          rt.lastVisibleCount = count;
          rt.profiler.setVisibleSatellites(count);
        }
      });
    }

    if (rt.loop.benchCullMode && time - rt.loop.benchCullLastSwitch >= 5) {
      rt.loop.benchCullLastSwitch = time;
      rt.loop.benchCullViewIndex = (rt.loop.benchCullViewIndex + 1) % 6;
      rt.camera.setViewMode(rt.loop.benchCullViewIndex);
      const timings = rt.profiler.getDetailedTimings();
      console.log(
        `[bench=cull] mode=${rt.loop.benchCullViewIndex} cull=${timings.cull.toFixed(2)}ms scene=${timings.scene.toFixed(2)}ms`,
      );
    }

    const stats = rt.profiler.endFrame(timestamp);
    if (stats) {
      if (rt.pipeline.isGpuCullingEnabled() && rt.lastVisibleCount > 0) {
        stats.visibleSatellites = rt.lastVisibleCount;
      } else {
        stats.visibleSatellites = estimateVisibleSatellites(rt);
      }
      rt.ui.updateStats(stats);
      rt.ui.updateSimClock(rt.simulation.clock);
    }

    rt.loop.animationId = requestAnimationFrame(render);
  };
  return render;
}

export function createWebGLRenderLoop(rt: AppRuntime): (timestamp: number) => void {
  // Own FPS meter: the profiler's stats callback also feeds the quality governor,
  // which is WebGPU-only, so the fallback loop does not go through it.
  let fpsFrames = 0;
  let fpsSinceMs = performance.now();
  const render = (timestamp: number): void => {
    if (!rt.loop.isRunning || !rt.webglRenderer || !rt.webglOrbital) return;

    const size = getDrawableSize(rt);
    if (size && (size.width !== rt.canvas.width || size.height !== rt.canvas.height)) {
      rt.handleResize();
    }

    const time = timestamp * 0.001;
    const deltaTime = Math.min(time - rt.loop.lastTime, 0.1);
    rt.loop.lastTime = time;
    rt.simulation.clock.tick(deltaTime);
    tickGrowth(rt, deltaTime);
    const simTime = rt.simulation.clock.simTime;

    applyViewTuning(rt, time);
    applyGroundPresetEffects(rt, deltaTime);
    // Reduced motion suppresses camera motion the user did not ask for:
    // idle drift, idle orbit, and the auto-starting cinematic.
    const calmMotion = rt.a11y?.prefersReducedMotion ?? false;
    if (!calmMotion) {
      rt.camera.updateHorizonDrift(time, deltaTime);
      rt.camera.updateGodIdleOrbit(time, deltaTime);
    }

    if (
      !calmMotion &&
      rt.simulation.demoAutoEnabled &&
      !rt.camera.isCinematicActive() &&
      time - rt.simulation.lastUserActivityTime >= rt.demoIdleTimeoutSeconds
    ) {
      rt.camera.startCinematic(time);
    }

    setBackgroundMode(resolveBackgroundMode(rt.camera.getViewMode()));
    if (rt.camera.getViewMode() === 'ground') {
      rt.groundObserver.update();
    }

    const aspect = rt.canvas.width / Math.max(1, rt.canvas.height);
    const orbital = rt.webglOrbital;
    rt.camera.setFleetHostIndex(rt.fleetHostIndex);
    rt.camera.setGroundStation(rt.simulation.groundStations.active, rt.simulation.clock.simUtcMs);
    const cameraState = rt.camera.calculateCamera(
      (idx, t) => orbital.calculatePosition(idx, t),
      (idx, t) => orbital.calculateVelocity(idx, t),
      time,
    );
    const { viewProjection } = rt.camera.buildViewProjection(cameraState, aspect);
    const guideSatellite =
      rt.selectedSatelliteIndex >= 0
        ? orbital.calculatePosition(rt.selectedSatelliteIndex, simTime)
        : null;
    rt.groundStationGuides.update({
      station: rt.simulation.groundStations.active,
      utcMs: rt.simulation.clock.simUtcMs,
      satellite: guideSatellite,
      camera: cameraState,
      viewProjection,
      showFootprint: rt.simulation.groundStations.showFootprint,
      showLos: rt.simulation.groundStations.showLos,
    });
    const sun = sunPositionForRuntime(rt);
    applyHorizonViewEffects(rt, cameraState, viewProjection, sun, rt.canvas.height);
    applyGodViewEffects(rt, cameraState);
    applyFleetViewEffects(rt, simTime);

    if (rt.focusManager) {
      rt.focusManager.setCameraPosition(cameraState.position);
      rt.focusManager.setConstellationStats(buildConstellationStats(rt));
      rt.focusManager.update(simTime);
    }
    rt.groundStationPanel?.tick();

    const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1;
    const fleetHostVel =
      rt.camera.getViewMode() === 'sat-pov'
        ? orbital.calculateVelocity(rt.fleetHostIndex, simTime)
        : undefined;

    rt.webglRenderer.renderFrame({
      viewProj: viewProjection,
      cameraPos: cameraState.position,
      sunDir: [sun[0] / sunLen, sun[1] / sunLen, sun[2] / sunLen],
      simTime,
      time,
      backgroundMode: getBackgroundModeIndex(),
      viewMode: rt.camera.getViewModeIndex(),
      timeScale: rt.simulation.clock.rate,
      hostVelocity: fleetHostVel,
      station: stationGpuState(rt.simulation.groundStations.active, rt.simulation.clock.simUtcMs),
      selectedSatellite: rt.selectedSatelliteIndex,
    });

    rt.ui.updateSimClock(rt.simulation.clock);

    fpsFrames++;
    if (timestamp - fpsSinceMs >= 500) {
      rt.ui.setFPS(Math.round((fpsFrames * 1000) / (timestamp - fpsSinceMs)));
      fpsFrames = 0;
      fpsSinceMs = timestamp;
    }

    rt.loop.animationId = requestAnimationFrame(render);
  };
  return render;
}

export function startWebGPULoop(rt: AppRuntime): void {
  if (rt.loop.isRunning) return;
  rt.loop.isRunning = true;
  rt.loop.animationId = requestAnimationFrame(createWebGPURenderLoop(rt));
}

export function startWebGLLoop(rt: AppRuntime): void {
  rt.loop.isRunning = true;
  rt.loop.lastTime = performance.now() * 0.001;
  rt.loop.animationId = requestAnimationFrame(createWebGLRenderLoop(rt));
}

export function stopLoop(rt: AppRuntime): void {
  rt.loop.isRunning = false;
  cancelAnimationFrame(rt.loop.animationId);
  rt.loop.offscreenCapture?.destroy();
  rt.loop.offscreenCapture = null;
}
