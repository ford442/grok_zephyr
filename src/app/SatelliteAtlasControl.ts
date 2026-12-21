import type { AppRuntime } from '@/app/AppRuntime.js';

export function setupSatelliteAtlasControl(rt: AppRuntime): void {
  const atlasButton = document.getElementById('atlasToggle') as HTMLButtonElement | null;
  const atlasStatus = document.getElementById('atlasStatus');
  if (!atlasButton || !atlasStatus || !rt.pipeline) return;

  const showAtlas = (loaded: boolean, unavailable = false): void => {
    atlasButton.setAttribute('aria-pressed', String(loaded));
    atlasStatus.textContent = unavailable
      ? 'Atlas: unavailable — using procedural colors'
      : loaded
        ? 'Atlas: population — ground track (sphere)'
        : 'Atlas: off';
  };
  const initiallyLoaded = rt.pipeline.isSatelliteAtlasLoaded();
  showAtlas(
    initiallyLoaded,
    new URLSearchParams(location.search).get('atlas')?.toLowerCase() === 'population' &&
      !initiallyLoaded,
  );
  atlasButton.disabled = false;
  atlasButton.onclick = async () => {
    const pipeline = rt.pipeline;
    if (!pipeline) return;
    atlasButton.disabled = true;
    const mode = pipeline.isSatelliteAtlasLoaded() ? 'off' : 'population';
    try {
      const loaded = await pipeline.setSatelliteAtlas(mode);
      if (rt.pipeline !== pipeline) return;
      showAtlas(loaded, mode === 'population' && !loaded);
      const url = new URL(location.href);
      url.searchParams.set('atlas', loaded ? 'population' : 'off');
      history.replaceState(history.state, '', url);
    } catch (error) {
      console.warn('[SatelliteAtlas] could not change atlas:', error);
      if (rt.pipeline === pipeline) showAtlas(pipeline.isSatelliteAtlasLoaded(), true);
    } finally {
      if (rt.pipeline === pipeline) atlasButton.disabled = false;
    }
  };
}
