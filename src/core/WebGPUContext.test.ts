import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebGPUContext } from './WebGPUContext.js';
import { resetFleetScaleForTests } from './FleetScale.js';

function adapter(groups: number): GPUAdapter {
  const limits = {
    maxStorageBufferBindingSize: 128 * 1024 * 1024,
    maxBufferSize: 128 * 1024 * 1024,
    maxComputeWorkgroupsPerDimension: groups,
  };
  const device = {
    limits,
    features: new Set(),
    lost: new Promise(() => {}),
    addEventListener: vi.fn(),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn().mockResolvedValue(null),
  };
  return {
    limits,
    features: new Set(),
    requestDevice: vi.fn().mockResolvedValue(device),
  } as unknown as GPUAdapter;
}

function setup(requestAdapter: (options: GPURequestAdapterOptions) => Promise<GPUAdapter | null>) {
  const request = vi.fn(requestAdapter);
  vi.stubGlobal('navigator', {
    gpu: { requestAdapter: request, getPreferredCanvasFormat: () => 'bgra8unorm' },
  });
  vi.stubGlobal('GPUTextureUsage', { RENDER_ATTACHMENT: 16 });
  const canvas = {
    getContext: () => ({ configure: vi.fn(), getConfiguration: () => undefined }),
  } as unknown as HTMLCanvasElement;
  return { request, canvas };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetFleetScaleForTests();
});

describe('WebGPU adapter probing', () => {
  it('probes both adapter types and disables XR when the larger non-XR adapter wins', async () => {
    const xr = adapter(256);
    const normal = adapter(65_535);
    const { request, canvas } = setup((options) =>
      Promise.resolve(options.xrCompatible ? xr : normal),
    );
    const context = new WebGPUContext(canvas, { xrCompatible: true, search: '' });
    const result = await context.initialize();
    expect(result.adapter).toBe(normal);
    expect(context.isXrCompatible()).toBe(false);
    expect(
      request.mock.calls.map(([options]) => [options.powerPreference, !!options.xrCompatible]),
    ).toEqual([
      ['high-performance', true],
      ['high-performance', false],
      ['low-power', true],
      ['low-power', false],
    ]);
  });

  it('retains XR capability when the same adapter is found by a later XR request', async () => {
    const shared = adapter(65_535);
    const { canvas } = setup((options) =>
      Promise.resolve(
        options.xrCompatible && options.powerPreference === 'high-performance' ? null : shared,
      ),
    );
    const context = new WebGPUContext(canvas, { xrCompatible: true, search: '' });
    const result = await context.initialize();
    expect(result.adapter).toBe(shared);
    expect(context.isXrCompatible()).toBe(true);
  });

  it('requests only non-XR core adapters without XR and supports ?gpu=fallback', async () => {
    const shared = adapter(65_535);
    const { request, canvas } = setup(() => Promise.resolve(shared));
    const context = new WebGPUContext(canvas, { xrCompatible: true, search: '?xr=0&gpu=fallback' });
    await context.initialize();
    expect(context.isXrCompatible()).toBe(false);
    expect(request.mock.calls.map(([options]) => options)).toEqual([
      { powerPreference: 'high-performance', featureLevel: 'core', forceFallbackAdapter: true },
      { powerPreference: 'low-power', featureLevel: 'core', forceFallbackAdapter: true },
    ]);
  });

  it('uses the XR-compatible winner and applies fallback to both kinds of probe', async () => {
    const shared = adapter(65_535);
    const { request, canvas } = setup(() => Promise.resolve(shared));
    const context = new WebGPUContext(canvas, { xrCompatible: true, search: '?gpu=fallback' });
    await context.initialize();
    expect(context.isXrCompatible()).toBe(true);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls.every(([options]) => options.forceFallbackAdapter === true)).toBe(
      true,
    );
  });
});
