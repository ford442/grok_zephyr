import { afterEach, expect, it, vi } from 'vitest';
import type { AppRuntime } from './AppRuntime.js';
import { setupSatelliteAtlasControl } from './SatelliteAtlasControl.js';

afterEach(() => vi.unstubAllGlobals());

it('refreshes recovery state and ignores the old pipeline’s pending toggle', async () => {
  const attributes: Record<string, string> = {};
  const button = {
    disabled: true,
    onclick: null as (() => Promise<void>) | null,
    setAttribute: (name: string, value: string) => {
      attributes[name] = value;
    },
  };
  const status = { textContent: '' };
  vi.stubGlobal('document', {
    getElementById: (id: string) =>
      id === 'atlasToggle' ? button : id === 'atlasStatus' ? status : null,
  });
  vi.stubGlobal('location', {
    search: '?atlas=population',
    href: 'https://example.test/?atlas=population',
  });
  const replaceState = vi.fn();
  vi.stubGlobal('history', { state: null, replaceState });
  let finish!: (loaded: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const oldPipeline = { isSatelliteAtlasLoaded: () => false, setSatelliteAtlas: () => pending };
  const rt = { pipeline: oldPipeline } as unknown as AppRuntime;
  setupSatelliteAtlasControl(rt);
  expect(status.textContent).toContain('unavailable');
  const click = button.onclick!();
  expect(button.disabled).toBe(true);

  rt.pipeline = { isSatelliteAtlasLoaded: () => true } as AppRuntime['pipeline'];
  setupSatelliteAtlasControl(rt);
  expect(attributes['aria-pressed']).toBe('true');
  expect(status.textContent).toContain('ground track (sphere)');
  finish(false);
  await click;
  expect(attributes['aria-pressed']).toBe('true');
  expect(button.disabled).toBe(false);
  expect(replaceState).not.toHaveBeenCalled();
});
