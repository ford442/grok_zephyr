import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebGPUContext } from '@/core/WebGPUContext.js';
import { CONSTANTS } from '@/types/constants.js';
import { SHELL_RADII_KM } from '@/core/OrbitalElements.js';
import { loadSatelliteAtlas, parseSatelliteAtlas } from './SatelliteAtlas.js';

afterEach(() => vi.unstubAllGlobals());

describe('satellite atlas', () => {
  it('is opt-in and rejects unknown modes', () => {
    expect(parseSatelliteAtlas('')).toBe('off');
    expect(parseSatelliteAtlas('?atlas=off')).toBe('off');
    expect(parseSatelliteAtlas('?atlas=population')).toBe('population');
    expect(parseSatelliteAtlas('?atlas=POPULATION')).toBe('population');
    expect(parseSatelliteAtlas('?atlas=other')).toBe('off');
  });

  it('uses a placeholder without fetching when off, and on load failure', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 });
    const destroy = vi.fn();
    const createTexture = vi.fn(() => ({ createView: () => ({}), destroy }));
    const writeTexture = vi.fn();
    const context = {
      getDevice: () => ({ createSampler: () => ({}), createTexture, queue: { writeTexture } }),
    } as unknown as WebGPUContext;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const off = await loadSatelliteAtlas(context, 'off');
    expect(fetch).not.toHaveBeenCalled();
    expect(off.loaded).toBe(false);
    expect(createTexture).toHaveBeenLastCalledWith(
      expect.objectContaining({ size: [1, 1], format: 'rgba8unorm' }),
    );
    const failed = await loadSatelliteAtlas(context, 'population');
    expect(fetch).toHaveBeenCalledOnce();
    expect(failed.loaded).toBe(false);
    expect(writeTexture).toHaveBeenCalledTimes(2);
    off.destroy();
    failed.destroy();
    expect(destroy).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('uploads the plate as RGBA8 and rejects oversized images', async () => {
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob()) }),
    );
    const close = vi.fn();
    const image = { width: 1024, height: 512, close };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(image));
    const createTexture = vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() }));
    const copyExternalImageToTexture = vi.fn();
    const context = {
      getDevice: () => ({
        createSampler: () => ({}),
        createTexture,
        queue: { copyExternalImageToTexture, writeTexture: vi.fn() },
      }),
    } as unknown as WebGPUContext;
    const loaded = await loadSatelliteAtlas(context, 'population');
    expect(loaded.loaded).toBe(true);
    expect(createTexture).toHaveBeenLastCalledWith(
      expect.objectContaining({ size: [1024, 512], format: 'rgba8unorm' }),
    );
    expect(copyExternalImageToTexture).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    image.width = 1025;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejected = await loadSatelliteAtlas(context, 'population');
    expect(rejected.loaded).toBe(false);
    expect(createTexture).toHaveBeenLastCalledWith(expect.objectContaining({ size: [1, 1] }));
    expect(copyExternalImageToTexture).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(2);
    loaded.destroy();
    rejected.destroy();
    warn.mockRestore();
  });

  it('does not upload or create a placeholder after a pending load is cancelled', async () => {
    vi.stubGlobal('window', { location: { href: 'https://example.test/' } });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob()) }),
    );
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 1024, height: 512, close }),
    );
    const createTexture = vi.fn();
    const context = {
      getDevice: () => ({ createSampler: () => ({}), createTexture }),
    } as unknown as WebGPUContext;
    await expect(loadSatelliteAtlas(context, 'population', () => false)).rejects.toThrow(
      'cancelled',
    );
    expect(close).toHaveBeenCalledOnce();
    expect(createTexture).not.toHaveBeenCalled();
  });

  it('keeps shell and Earth rotation tied to existing data', () => {
    const orbital = readFileSync('src/shaders/compute/orbital.wgsl', 'utf8');
    const shader = readFileSync('src/shaders/render/satellites.wgsl', 'utf8');
    expect(SHELL_RADII_KM.indexOf(CONSTANTS.ORBIT_RADIUS_KM)).toBe(1);
    expect(orbital).toContain('((u32(e.w) >> 8u) & 255u) << 9u');
    expect(shader).toContain('(packedData >> 9u) == atlas_shell_index');
    expect(shader).toContain('textureDimensions(atlasMap).x > 1u');
    expect(shader).toContain('atan2(n.y, n.x) - uni.earth_rotation_rad');
    expect(shader).toContain('asin(clamp(n.z, -1.0, 1.0))');
  });

  it('describes a painted spherical visualization, not a live measurement', () => {
    const html = readFileSync('index.html', 'utf8');
    // Collapse whitespace: the formatter may wrap the copy across lines.
    const section = (
      /<section id="atlas-controls"[\s\S]*?<\/section>/.exec(html)?.[0] ?? ''
    ).replace(/\s+/g, ' ');
    expect(section).toContain('Ground track (sphere)');
    expect(section).toContain('not population data');
    expect(section).not.toMatch(/measured emissions|GDP|live demographic feed/i);
  });
});
