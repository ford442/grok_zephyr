import type { WebGPUContext } from '@/core/WebGPUContext.js';

export type SatelliteAtlasMode = 'off' | 'population';

export function parseSatelliteAtlas(search: string): SatelliteAtlasMode {
  return new URLSearchParams(search).get('atlas')?.toLowerCase() === 'population'
    ? 'population'
    : 'off';
}

export interface SatelliteAtlas {
  texture: GPUTexture;
  view: GPUTextureView;
  sampler: GPUSampler;
  loaded: boolean;
  destroy(): void;
}

export async function loadSatelliteAtlas(
  context: WebGPUContext,
  mode: SatelliteAtlasMode,
  isCurrent: () => boolean = () => true,
): Promise<SatelliteAtlas> {
  const device = context.getDevice();
  const sampler = device.createSampler({
    addressModeU: 'repeat',
    addressModeV: 'clamp-to-edge',
    magFilter: 'linear',
    minFilter: 'linear',
  });
  let texture: GPUTexture | null = null;
  if (mode === 'population') {
    try {
      const response = await fetch(new URL('atlas/population.png', window.location.href));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const image = await createImageBitmap(await response.blob());
      try {
        if (!isCurrent()) throw new Error('atlas load cancelled');
        if (image.width < 2 || image.width > 1024 || image.height < 2 || image.height > 512) {
          throw new Error('atlas dimensions out of range');
        }
        texture = device.createTexture({
          label: 'satellite-atlas',
          size: [image.width, image.height],
          format: 'rgba8unorm',
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT,
        });
        device.queue.copyExternalImageToTexture({ source: image }, { texture }, [
          image.width,
          image.height,
        ]);
      } finally {
        image.close();
      }
    } catch (error) {
      texture?.destroy();
      texture = null;
      if (!isCurrent()) throw error;
      console.warn('[SatelliteAtlas] unavailable:', error);
    }
  }
  const loaded = texture !== null;
  if (!texture) {
    texture = device.createTexture({
      label: 'satellite-atlas-placeholder',
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture },
      new Uint8Array([0, 0, 0, 255]),
      { bytesPerRow: 4 },
      [1, 1],
    );
  }
  const result = texture;
  return {
    texture: result,
    view: result.createView(),
    sampler,
    loaded,
    destroy: () => result.destroy(),
  };
}
