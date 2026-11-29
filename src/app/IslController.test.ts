import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { AppRuntime } from './AppRuntime.js';
import { applyIslForQuality, writeIslParams } from './IslController.js';
import { calculateSatelliteBufferBudget } from '@/core/buffer/BufferAllocator.js';
import { ISL_PARAM_BYTES, MAX_ISL_LINKS } from '@/types/isl.js';
import { UIManager } from '@/ui/UIManager.js';

function runtime(): AppRuntime {
  return {
    simulation: {
      islEnabled: true,
      islUserOverride: true,
      islDensity: 0.35,
      realismMode: true,
      clock: { simTime: 12 },
    },
    selectedSatelliteIndex: 7,
    a11y: { prefersReducedMotion: false },
    buffers: { getTleRealCount: () => 6000, getBuffers: () => ({ islParams: {} }) },
    context: { writeBuffer: vi.fn() },
    ui: { setIslEnabled: vi.fn() },
  } as unknown as AppRuntime;
}

describe('ISL light show', () => {
  it('packs pulse settings into the existing uniform and holds time for reduced motion', () => {
    const rt = runtime();
    const write = vi.spyOn(rt.context!, 'writeBuffer');
    writeIslParams(rt);
    const data = write.mock.calls[0][1] as ArrayBuffer;
    expect(data.byteLength).toBe(ISL_PARAM_BYTES);
    expect(ISL_PARAM_BYTES).toBe(32);
    const u32 = new Uint32Array(data);
    const f32 = new Float32Array(data);
    expect([u32[0], u32[2], u32[3], u32[5], u32[7]]).toEqual([1, 7, 6000, 1, 1]);
    expect(f32[1]).toBeCloseTo(0.35);
    expect(f32[4]).toBe(12);
    expect(f32[6]).toBeCloseTo(0.35);

    rt.a11y = { prefersReducedMotion: true } as AppRuntime['a11y'];
    Object.assign(rt.simulation.clock, { simTime: 20 });
    writeIslParams(rt);
    expect(new Float32Array(write.mock.calls[1][1] as ArrayBuffer)[4]).toBe(0);
    rt.simulation.islEnabled = false;
    writeIslParams(rt);
    expect(new Uint32Array(write.mock.calls[2][1] as ArrayBuffer)[7]).toBe(0);
  });

  it('keeps the existing ISL budget and quality gating', () => {
    expect(MAX_ISL_LINKS).toBe(131072);
    expect(calculateSatelliteBufferBudget(1048576).breakdown.isl).toBe(4 * 1024 * 1024);
    const rt = runtime();
    applyIslForQuality(rt, true);
    expect(rt.simulation.islEnabled).toBe(false);
    applyIslForQuality(rt, false);
    expect(rt.simulation.islEnabled).toBe(true);
  });

  it('keeps focused pulses distinct and assigns a stable phase per fiber', () => {
    const shader = readFileSync(new URL('../shaders/render/isl.wgsl', import.meta.url), 'utf8');
    expect(shader).toContain('@builtin(instance_index) instance: u32');
    expect(shader).toContain('@interpolate(flat) phase: f32');
    expect(shader).toContain('var hash = instance;');
    expect(shader).toContain('fract(params.time * params.pulse_speed + in.phase)');
    expect(shader).toContain('fract(params.time * 1.8 - in.uv.x)');
    expect(shader).toContain('else if (params.pulse_enabled != 0u)');
    expect(shader).toContain('start.w <= 0.001');
    const compute = readFileSync(new URL('../shaders/compute/isl.wgsl', import.meta.url), 'utf8');
    for (const field of ['pulse_speed: f32', 'pulse_enabled: u32']) {
      expect(shader).toContain(field);
      expect(compute).toContain(field);
    }
  });

  it('describes the HUD and panel as a light show, not a network', () => {
    const forbidden = /rout(?:e|es|ed|ing)|throughput|bandwidth|packet|network|communicat/i;
    const button = {
      textContent: '',
      classList: { toggle: vi.fn() },
      setAttribute: vi.fn(),
    };
    const ui = { elements: { islToggleButton: button } } as unknown as UIManager;
    for (const enabled of [true, false]) {
      UIManager.prototype.setIslEnabled.call(ui, enabled);
      expect(button.textContent).toMatch(/light show/i);
      expect(button.textContent).not.toMatch(forbidden);
    }
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    const section = /<section id="isl-controls"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    expect(section).toMatch(/light show only/i);
    expect(section).not.toMatch(forbidden);
  });
});
