import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  SHELL_MEAN_MOTIONS,
  SHELL_RADII_KM,
  shellPipelineConstants,
} from '@/core/OrbitalElements.js';
import { SAT_VERT, SAT_PICK_VERT } from '@/webgl/shaders.js';

const wgsl = readFileSync(new URL('../shaders/compute/orbital.wgsl', import.meta.url), 'utf8');

describe('shell tables have one source (OrbitalElements.ts)', () => {
  it('keeps the shipped values', () => {
    expect(SHELL_RADII_KM).toEqual([6711, 6921, 7521]);
    expect(SHELL_MEAN_MOTIONS).toEqual([0.001153, 0.001097, 0.000946]);
  });

  it('declares every override id the pipeline supplies, with no literal tables', () => {
    const ids = Object.keys(shellPipelineConstants());
    expect(ids).toHaveLength(SHELL_RADII_KM.length + SHELL_MEAN_MOTIONS.length);
    for (const id of ids) expect(wgsl).toMatch(new RegExp(`^override ${id}: f32;`, 'm'));
    const declared = [...wgsl.matchAll(/^override (shell_\w+):/gm)].map((m) => m[1]);
    expect(declared.sort()).toEqual([...ids].sort());
    expect(wgsl).not.toMatch(/\b(6711|6921|7521)\b|0\.001153|0\.001097|0\.000946/);
  });

  it('passes the TS numbers as override values', () => {
    const c = shellPipelineConstants();
    SHELL_RADII_KM.forEach((r, i) => expect(c[`shell_radius_km_${i}`]).toBe(r));
    SHELL_MEAN_MOTIONS.forEach((n, i) => expect(c[`shell_motion_${i}`]).toBe(n));
  });

  it('interpolates the TS numbers into the GLSL shell arrays', () => {
    for (const src of [SAT_VERT, SAT_PICK_VERT]) {
      expect(src).toContain('float SHELL_RADII[3]  = float[3](6711.0, 6921.0, 7521.0);');
      expect(src).toContain('float SHELL_MOTION[3] = float[3](0.001153, 0.001097, 0.000946);');
    }
  });
});
