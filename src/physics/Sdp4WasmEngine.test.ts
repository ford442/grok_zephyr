/**
 * The deep-space module (public/sdp4.wasm) against scalar Vallado.
 *
 * Two catalog engines load the same mixed catalog from the shipped artifacts:
 * one never attaches the SDP4 module, so its deep-space records run scalar
 * Vallado `sgp4()` on `elsetrec` inside sgp4.wasm (the oracle); the other
 * hands them to the SoA kernel in sdp4.wasm and merges the results back.
 * Every output must match the oracle bit for bit — the same bar the near-earth
 * kernel holds (`native/build.sh oracle` pins both kernels in float64; this
 * pins the shipped artifacts and the TypeScript merge in float32).
 *
 * Also pins the gating: a catalog without `method == 'd'` never loads the
 * module, and a failed load leaves scalar Vallado in charge.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TLELoader } from '@/data/TLELoader.js';
import { SGP4_DEFERRED_ERROR, Sgp4WasmEngine } from './Sgp4WasmEngine.js';
import { Sdp4WasmEngine } from './Sdp4WasmEngine.js';
import { TlePropagator } from './TlePropagator.js';

/**
 * Near-earth records interleaved with deep space, so merged batches scatter
 * into non-contiguous slots. Deep space covers the three resonance classes
 * (irez 0: GPS, GTO, MEO; 1: GEO, Tundra; 2: Molniya), dpper's Lyddane branch
 * (equatorial GEO, whose perturbed inclination also goes negative) and its
 * direct branch, retrograde, drag, and two records that error inside the
 * window (decay, 6; semi-latus rectum, 4).
 */
const FIXTURE = `STARLINK-1007
1 44713U 19074A   24356.50000000  .00001256  00000-0  11371-3 0  9991
2 44713  53.0000  85.0000 0001000  50.0000 310.0000 15.06397611123456
GPS-DEEP
1 90004U 24001D   24356.00000000 -.00000020  00000-0  00000+0 0  9990
2 90004  55.0000  60.0000 0050000  30.0000 330.0000  2.00560000 10000
GEO-EQUATORIAL
1 90005U 24001E   24356.00000000  .00000000  00000-0  00000+0 0  9990
2 90005   0.0000  85.0000 0002000  10.0000 350.0000  1.00270000 10000
GEO-INCLINED
1 90006U 24001F   24356.00000000  .00000000  00000-0  00000+0 0  9990
2 90006  14.0000 300.0000 0003000 200.0000 160.0000  1.00272000 10000
ISS (ZARYA)
1 25544U 98067A   24356.50000000  .00010000  00000-0  15000-3 0  9990
2 25544  51.6400 120.0000 0002000  90.0000 270.0000 15.50000000123456
MOLNIYA
1 90007U 24001G   24355.50000000  .00000100  00000-0  10000-3 0  9990
2 90007  63.4000 250.0000 7200000 270.0000  20.0000  2.00614000 10000
GTO
1 90008U 24001H   24356.10000000  .00001000  00000-0  50000-3 0  9990
2 90008  27.0000 120.0000 7300000 180.0000  10.0000  2.26000000 10000
TUNDRA
1 90009U 24001J   24356.00000000  .00000000  00000-0  00000+0 0  9990
2 90009  63.4000  40.0000 2700000 270.0000  90.0000  1.00270000 10000
SSO-POLAR
1 90002U 24001B   24355.75000000  .00000200  00000-0  25000-4 0  9990
2 90002  97.6000  10.0000 0012000 120.0000 240.0000 14.90000000 10000
RETRO-MEO
1 90010U 24001K   24356.00000000  .00000000  00000-0  00000+0 0  9990
2 90010 150.0000  10.0000 0100000  45.0000 100.0000  3.50000000 10000
DECAY-HEO
1 90011U 24001L   24356.00000000  .00000000  00000-0  20000-1 0  9990
2 90011  63.4000 100.0000 9500000 270.0000 350.0000  3.50000000 10000
SUBSURFACE-HEO
1 90012U 24001M   24356.00000000  .00000000  00000-0  00000+0 0  9990
2 90012  63.4000 100.0000 9995000 270.0000 180.0000  6.30000000 10000
`;

const NEAR_ONLY = `STARLINK-1007
1 44713U 19074A   24356.50000000  .00001256  00000-0  11371-3 0  9991
2 44713  53.0000  85.0000 0001000  50.0000 310.0000 15.06397611123456
ISS (ZARYA)
1 25544U 98067A   24356.50000000  .00010000  00000-0  15000-3 0  9990
2 25544  51.6400 120.0000 0002000  90.0000 270.0000 15.50000000123456
`;

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../../public');
const tles = TLELoader.parse(FIXTURE);
const NEAR_INDICES = [0, 4, 8];
const DEEP_INDICES = tles.map((_, i) => i).filter((i) => !NEAR_INDICES.includes(i));
const baseUnixMs = Date.UTC(2024, 11, 21, 0, 0, 0);

/** −1 d … +2 d every 20 min, shuffled, so the resonance cache sees both
 *  forward continuation and restarts (backward jumps, sign changes). */
function shuffledTimes(): number[] {
  const times: number[] = [];
  for (let m = -1440; m <= 2880; m += 20) times.push(baseUnixMs + m * 60_000);
  let seed = 12345;
  for (let i = times.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const j = seed % (i + 1);
    [times[i], times[j]] = [times[j], times[i]];
  }
  return times;
}

async function loadEngine(): Promise<Sgp4WasmEngine> {
  const { readFile } = await import('node:fs/promises');
  const engine = await Sgp4WasmEngine.tryLoad({
    moduleUrl: pathToFileURL(join(publicDir, 'sgp4.js')).href,
    wasmBinary: new Uint8Array(await readFile(join(publicDir, 'sgp4.wasm'))),
    locateFile: (path) => pathToFileURL(join(publicDir, path)).href,
  });
  expect(engine).not.toBeNull();
  return engine!;
}

async function sdp4Options() {
  const { readFile } = await import('node:fs/promises');
  return {
    moduleUrl: pathToFileURL(join(publicDir, 'sdp4.js')).href,
    wasmBinary: new Uint8Array(await readFile(join(publicDir, 'sdp4.wasm'))),
    locateFile: (path: string) => pathToFileURL(join(publicDir, path)).href,
  };
}

/** Element-wise identity (0 vs −0 and NaN payloads would show up too). */
function expectSameFloats(actual: Float32Array, expected: Float32Array, what: string): void {
  expect(actual.length, what).toBe(expected.length);
  for (let k = 0; k < expected.length; k++) {
    if (!Object.is(actual[k], expected[k])) {
      expect.fail(`${what}: float ${k} is ${actual[k]}, scalar Vallado gives ${expected[k]}`);
    }
  }
}

describe('sdp4.wasm deep-space kernel', () => {
  let scalar: Sgp4WasmEngine;
  let kernel: Sgp4WasmEngine;

  beforeAll(async () => {
    scalar = await loadEngine();
    kernel = await loadEngine();
    scalar.loadCatalog(tles);
    kernel.loadCatalog(tles);
    expect(await kernel.attachDeepSpaceKernel(await sdp4Options())).toBe(true);
  });

  it('takes over exactly the method == d records', () => {
    expect(scalar.loadedCount).toBe(tles.length);
    expect(scalar.rejected).toBe(0);
    for (let i = 0; i < tles.length; i++) {
      expect(scalar.catalogMethod(i)).toBe(NEAR_INDICES.includes(i) ? 'n' : 'd');
    }
    expect(kernel.deepSpaceCount).toBe(DEEP_INDICES.length);
    expect(kernel.deepSpaceKernel).toBe('sdp4-wasm');
    expect(scalar.deepSpaceKernel).toBe('vallado-scalar');
  });

  it('matches scalar Vallado bit for bit over 3 days, in any time order', () => {
    const codes = new Set<number>();
    for (const t of shuffledTimes()) {
      const ref = scalar.propagateBatchEx(t, 0, tles.length);
      const got = kernel.propagateBatchEx(t, 0, tles.length);
      expect(Array.from(got.errors)).toEqual(Array.from(ref.errors));
      expectSameFloats(got.eci, ref.eci, `state at ${t}`);
      ref.errors.forEach((e) => codes.add(e));
    }
    // The window really does exercise Vallado's error exits, not just the happy path.
    expect(codes.has(4)).toBe(true);
    expect(codes.has(6)).toBe(true);
    expect(codes.has(SGP4_DEFERRED_ERROR)).toBe(false);
  });

  it('gives the same answer whatever the slice (pair / odd tail / near-earth gaps)', () => {
    const t = baseUnixMs + 17 * 3600_000;
    const full = scalar.propagateBatchEx(t, 0, tles.length);
    for (let start = 0; start < tles.length; start++) {
      for (let count = 1; count <= tles.length - start; count++) {
        const slice = kernel.propagateBatchEx(t, start, count);
        expect(Array.from(slice.errors)).toEqual(
          Array.from(full.errors.subarray(start, start + count)),
        );
        expectSameFloats(
          slice.eci,
          full.eci.subarray(start * 6, (start + count) * 6),
          `slice ${start}+${count}`,
        );
      }
    }
  });

  it('packs the same GPU extended elements (re-anchor path)', () => {
    for (const t of shuffledTimes().slice(0, 40)) {
      const ref = scalar.propagateBatchKeplerian(t, 0, tles.length);
      const got = kernel.propagateBatchKeplerian(t, 0, tles.length);
      expectSameFloats(got, ref, `keplerian at ${t}`);
      for (let i = 0; i < tles.length; i++) {
        expect(got[i * 8 + 7]).not.toBe(-SGP4_DEFERRED_ERROR);
      }
    }
    // A slice that starts and ends on deep-space records.
    const t = baseUnixMs + 5 * 3600_000;
    expectSameFloats(
      kernel.propagateBatchKeplerian(t, 1, 6),
      scalar.propagateBatchKeplerian(t, 1, 6),
      'keplerian slice',
    );
  });

  it('propagates many epochs (pass prediction) identically', () => {
    const times = shuffledTimes().slice(0, 37);
    for (let start = 0; start < tles.length; start += 3) {
      const count = Math.min(4, tles.length - start);
      expectSameFloats(
        kernel.propagateEpochs(times, start, count),
        scalar.propagateEpochs(times, start, count),
        `epochs ${start}+${count}`,
      );
    }
  });

  it('hands back to scalar Vallado on a new catalog until re-attached', async () => {
    const other = await loadEngine();
    other.loadCatalog(tles);
    expect(await other.attachDeepSpaceKernel(await sdp4Options())).toBe(true);
    other.loadCatalog(tles);
    expect(other.deepSpaceKernel).toBe('vallado-scalar');
    const t = baseUnixMs + 3600_000;
    expectSameFloats(
      other.propagateBatch(t, 0, tles.length),
      scalar.propagateBatch(t, 0, tles.length),
      'reload',
    );
    expect(await other.attachDeepSpaceKernel()).toBe(true);
    expectSameFloats(
      other.propagateBatch(t, 0, tles.length),
      scalar.propagateBatch(t, 0, tles.length),
      'reattach',
    );
    other.detachDeepSpace();
    expect(other.deepSpaceKernel).toBe('vallado-scalar');
  });
});

describe('sdp4.wasm is fetched only for catalogs that need it', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never loads for an all-near-earth catalog', async () => {
    const load = vi.spyOn(Sdp4WasmEngine, 'tryLoad');
    const engine = await loadEngine();
    engine.loadCatalog(TLELoader.parse(NEAR_ONLY));
    expect(engine.deepSpaceCount).toBe(0);
    expect(await engine.attachDeepSpaceKernel()).toBe(false);
    expect(engine.deepSpaceKernel).toBe('none');

    // The app path too: TlePropagator.initWasm with a Starlink-style catalog.
    const propagator = new TlePropagator();
    propagator.load(TLELoader.parse(NEAR_ONLY));
    expect(await propagator.initWasm()).toBe(true);
    expect(propagator.deepSpaceKernel()).toBe('none');
    expect(load).not.toHaveBeenCalled();
  });

  it('loads once per engine when a deep-space record is present', async () => {
    const load = vi.spyOn(Sdp4WasmEngine, 'tryLoad');
    const engine = await loadEngine();
    engine.loadCatalog(tles);
    expect(await engine.attachDeepSpaceKernel(await sdp4Options())).toBe(true);
    engine.loadCatalog(tles); // a new catalog re-attaches the module it already has
    expect(engine.deepSpaceKernel).toBe('vallado-scalar');
    expect(await engine.attachDeepSpaceKernel()).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    // The app path (here the worker client runs its engine in-process).
    const propagator = new TlePropagator();
    propagator.load(tles);
    expect(await propagator.initWasm()).toBe(true);
    expect(propagator.deepSpaceKernel()).toBe('sdp4-wasm');
  });

  it('keeps scalar Vallado when sdp4.wasm cannot load', async () => {
    vi.spyOn(Sdp4WasmEngine, 'tryLoad').mockResolvedValue(null);
    const engine = await loadEngine();
    engine.loadCatalog(tles);
    expect(await engine.attachDeepSpaceKernel()).toBe(false);
    expect(engine.deepSpaceKernel).toBe('vallado-scalar');
    const ref = await loadEngine();
    ref.loadCatalog(tles);
    const t = baseUnixMs + 9 * 3600_000;
    expectSameFloats(
      engine.propagateBatch(t, 0, tles.length),
      ref.propagateBatch(t, 0, tles.length),
      'fallback',
    );
  });

  it('refuses a handoff it does not understand, leaving nothing loaded', async () => {
    const sdp4 = await Sdp4WasmEngine.tryLoad(await sdp4Options());
    expect(sdp4).not.toBeNull();
    expect(sdp4!.load(new Float64Array(8))).toBe(-2);
    expect(sdp4!.count).toBe(0);
  });
});
