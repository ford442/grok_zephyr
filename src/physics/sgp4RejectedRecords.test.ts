/**
 * A rejected TLE keeps its catalog index.
 *
 * TypeScript keys GPU slots, names, NORAD ids, group colours and growth dates
 * on TLE position, so the WASM catalog must not compact rejects out. Every
 * output path is compared slot for slot with satellite.js, on the main-thread
 * engine and through the real sgp4.worker.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TLELoader } from '@/data/TLELoader.js';
import { OrbitalDataStore } from '@/core/orbital/OrbitalDataStore.js';
import { Sgp4ReanchorService } from '@/core/orbital/Sgp4ReanchorService.js';
import type { TLEData } from '@/types/index.js';
import { TlePropagator } from './TlePropagator.js';
import { Sgp4WasmEngine } from './Sgp4WasmEngine.js';
import { Sdp4WasmEngine } from './Sdp4WasmEngine.js';
import { SHELL_RADII_KM } from '@/core/OrbitalElements.js';
import { SGP4_GPU_FLOATS_PER_SLOT } from './sgp4NearEarth.js';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../../public');
const dateMs = Date.UTC(2024, 11, 22, 12, 0, 0);

const sample = TLELoader.parse(
  await readFile(join(publicDir, 'tle/starlink_sample.txt'), 'utf8'),
).slice(0, 4);

function withLine2(tle: TLEData, name: string, from: number, field: string): TLEData {
  const line2 = tle.line2.slice(0, from) + field + tle.line2.slice(from + field.length);
  return { ...tle, name, line2 };
}

/** Eccentricity 0.9999999 (Vallado error 4). */
const BAD_ECC = withLine2(sample[1], 'BAD-ECC', 26, '9999999');
/** 40 rev/day: the whole orbit is inside the Earth (error 6). */
const SUNK = withLine2(sample[1], 'SUNK', 52, '40.00000000');
/**
 * e = 0.2 at perigee at epoch: sgp4init's t = 0 call errors (6), but half an
 * orbit later the same record propagates fine. Both backends must still keep it
 * rejected.
 */
const SUNK_AT_EPOCH = withLine2(
  withLine2(withLine2(sample[1], 'SUNK-AT-EPOCH', 26, '2000000'), 'SUNK-AT-EPOCH', 43, '  0.0000'),
  'SUNK-AT-EPOCH',
  52,
  '12.80000000',
);
const [GPS] = TLELoader.parse(`GPS-DEEP
1 90004U 24001D   24356.00000000 -.00000020  00000-0  00000+0 0  9990
2 90004  55.0000  60.0000 0050000  30.0000 330.0000  2.00560000 10000
`);

// Rejects in the middle, both parities, and a deep-space record after them so
// the SDP4 handoff's catalog indices are covered too.
const tles = [sample[0], BAD_ECC, sample[2], SUNK, GPS, SUNK_AT_EPOCH, sample[3]];
const REJECTED = new Map([
  [1, 4],
  [3, 6],
  [5, 6],
]);
const ACCEPTED = tles.map((_, i) => i).filter((i) => !REJECTED.has(i));
/** Includes half an orbit past epoch, where SUNK_AT_EPOCH would propagate. */
const EPOCHS = [dateMs, dateMs + 3_375_000, dateMs + 6 * 3600_000];

async function loadEngine(): Promise<Sgp4WasmEngine> {
  const engine = await Sgp4WasmEngine.tryLoad({
    moduleUrl: pathToFileURL(join(publicDir, 'sgp4.js')).href,
    wasmBinary: new Uint8Array(await readFile(join(publicDir, 'sgp4.wasm'))),
    locateFile: (path) => pathToFileURL(join(publicDir, path)).href,
  });
  if (!engine) throw new Error('public/sgp4.wasm failed to load');
  return engine;
}

/** satellite.js only: initWasm() is never called. */
function jsPropagator(): TlePropagator {
  const js = new TlePropagator();
  js.load(tles);
  return js;
}

/** Distance in km between two states (position only), scaled floor for float32. */
function expectNear(got: ArrayLike<number>, want: ArrayLike<number>, what: string): void {
  const d = Math.hypot(got[0] - want[0], got[1] - want[1], got[2] - want[2]);
  expect(d, what).toBeLessThan(Math.max(1e-3, Math.hypot(want[0], want[1], want[2]) * 1e-7));
}

/** Packed `count × 8` extended elements against the satellite.js twin. */
function expectSameElements(got: Float32Array, want: Float32Array, what: string): void {
  expect(got.length, what).toBe(want.length);
  for (let i = 0; i < want.length / 8; i++) {
    const g = got.subarray(i * 8, i * 8 + 8);
    const w = want.subarray(i * 8, i * 8 + 8);
    if (w[7] < 0) {
      expect(Array.from(g), `${what} slot ${i}`).toEqual(Array.from(w));
      continue;
    }
    expect(g[7], `${what} flag ${i}`).toBe(1);
    // a (km), inclination and node separate any two records in the fixture.
    expect(Math.abs(g[0] - w[0]), `${what} a ${i}`).toBeLessThan(0.05);
    expect(Math.abs(g[2] - w[2]), `${what} inc ${i}`).toBeLessThan(1e-5);
    expect(Math.abs(g[3] - w[3]), `${what} raan ${i}`).toBeLessThan(1e-5);
  }
}

describe('rejected TLEs keep their catalog slot (main-thread engine)', () => {
  let engine: Sgp4WasmEngine;
  const js = jsPropagator();

  beforeAll(async () => {
    engine = await loadEngine();
    engine.loadCatalog(tles);
  });

  it('counts every input record and reports each reject', () => {
    expect(engine.loadCatalog(tles)).toBe(tles.length);
    expect(engine.loadedCount).toBe(tles.length);
    expect(engine.rejected).toBe(REJECTED.size);
    expect(js.rejectedCount()).toBe(REJECTED.size);
    for (let i = 0; i < tles.length; i++) {
      const error = REJECTED.get(i) ?? null;
      expect(engine.catalogError(i), `wasm ${i}`).toBe(error);
      expect(js.catalogError(i), `js ${i}`).toBe(error);
      if (error !== null) {
        expect(engine.catalogMethod(i)).toBe('');
        expect(engine.catalogEpochJd(i)).toBe(0);
        expect(js.catalogEpochJd(i)).toBe(0);
        expect(js.propagationClass(i)).toBe('j2');
      }
    }
  });

  it('state batches and single positions agree with satellite.js at every offset', () => {
    for (const t of EPOCHS) {
      for (let start = 0; start < tles.length; start++) {
        const { eci, errors } = engine.propagateBatchEx(t, start, tles.length);
        expect(errors.length).toBe(tles.length - start);
        for (let k = 0; k < errors.length; k++) {
          const i = start + k;
          const ref = js.propagatePositionEci(i, t);
          const state = eci.subarray(k * 6, k * 6 + 6);
          expect(errors[k], `error ${i}`).toBe(REJECTED.get(i) ?? 0);
          if (REJECTED.has(i)) {
            expect(ref, `js ${i}`).toBeNull();
            expect(Array.from(state)).toEqual([0, 0, 0, 0, 0, 0]);
          } else {
            expectNear(state, ref!, `slot ${i}`);
          }
        }
      }
    }
  });

  it('Keplerian batch matches the satellite.js packing', async () => {
    const want = (await js.applyPackedBatch(dateMs, 0, tles.length)).extended;
    expectSameElements(engine.propagateBatchKeplerian(dateMs, 0, tles.length), want, 'wasm');
  });

  it('epoch sweeps emit zeros for rejects without shifting later slots', () => {
    const out = engine.propagateEpochs(EPOCHS, 0, tles.length);
    expect(out.length).toBe(tles.length * EPOCHS.length * 6);
    tles.forEach((_, i) => {
      EPOCHS.forEach((t, e) => {
        const state = out.subarray((i * EPOCHS.length + e) * 6, (i * EPOCHS.length + e + 1) * 6);
        if (REJECTED.has(i)) expect(Array.from(state)).toEqual([0, 0, 0, 0, 0, 0]);
        else expectNear(state, js.propagatePositionEci(i, t)!, `sat ${i} epoch ${e}`);
      });
    });
  });

  it('GPU pack zeroes rejects and leaves neighbours in place', async () => {
    const got = new Float32Array(tles.length * SGP4_GPU_FLOATS_PER_SLOT);
    const nearEarth = ACCEPTED.filter((i) => tles[i] !== GPS);
    expect(engine.packGpuElements(dateMs, 0, tles.length, got)).toBe(nearEarth.length);

    const alone = await loadEngine();
    for (let i = 0; i < tles.length; i++) {
      const want = new Float32Array(SGP4_GPU_FLOATS_PER_SLOT);
      if (nearEarth.includes(i)) {
        alone.loadCatalog([tles[i]]);
        alone.packGpuElements(dateMs, 0, 1, want);
      }
      const slot = got.subarray(i * SGP4_GPU_FLOATS_PER_SLOT, (i + 1) * SGP4_GPU_FLOATS_PER_SLOT);
      expect(Array.from(slot), `slot ${i}`).toEqual(Array.from(want));
    }
  });

  it('hands deep space to sdp4.wasm at the same index', async () => {
    const kernel = await loadEngine();
    kernel.loadCatalog(tles);
    const sdp4 = await Sdp4WasmEngine.tryLoad({
      moduleUrl: pathToFileURL(join(publicDir, 'sdp4.js')).href,
      wasmBinary: new Uint8Array(await readFile(join(publicDir, 'sdp4.wasm'))),
      locateFile: (path) => pathToFileURL(join(publicDir, path)).href,
    });
    expect(sdp4).not.toBeNull();
    vi.spyOn(Sdp4WasmEngine, 'tryLoad').mockResolvedValueOnce(sdp4);
    expect(await kernel.attachDeepSpaceKernel()).toBe(true);
    expect(kernel.deepSpaceCount).toBe(1);

    const scalar = engine.propagateBatchEx(dateMs, 0, tles.length);
    const merged = kernel.propagateBatchEx(dateMs, 0, tles.length);
    expect(Array.from(merged.eci)).toEqual(Array.from(scalar.eci));
    expect(Array.from(merged.errors)).toEqual(Array.from(scalar.errors));
  });
});

describe('rejected TLEs keep their catalog slot (SGP4 worker)', () => {
  let propagator: TlePropagator;

  beforeAll(async () => {
    // Stand-in for the Worker global: run the real sgp4.worker.ts in-process.
    const scope: {
      onmessage?: (event: { data: unknown }) => void;
      postMessage: (data: unknown) => void;
    } = { postMessage: () => {} };
    vi.stubGlobal('self', scope);
    await import('./sgp4.worker.js');
    vi.stubGlobal(
      'Worker',
      class {
        onmessage: ((event: { data: unknown }) => void) | null = null;
        onerror: unknown = null;
        constructor() {
          scope.postMessage = (data) => this.onmessage?.({ data });
        }
        postMessage(data: unknown): void {
          scope.onmessage!({ data });
        }
        terminate(): void {}
      },
    );

    propagator = new TlePropagator();
    propagator.load(tles);
    expect(await propagator.initWasm()).toBe(true);
    expect(propagator.usesSgp4Worker()).toBe(true);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('packs every slot as satellite.js does', async () => {
    const want = (await jsPropagator().applyPackedBatch(dateMs, 0, tles.length)).extended;
    const got = await propagator.applyPackedBatch(dateMs, 0, tles.length);
    expect(got.count).toBe(tles.length);
    expectSameElements(got.extended, want, 'worker');
  });
});

describe('rejected slots fall back to shell elements', () => {
  /** Shell elements for every slot, then re-anchor the TLE slots. */
  async function reanchor(
    propagator: TlePropagator,
    run: 'rebuild' | 'tick' | 'async',
  ): Promise<OrbitalDataStore> {
    const store = new OrbitalDataStore(16);
    store.orbital.generate(1);
    store.orbital.loadFromTLE(tles);
    const sgp4 = new Sgp4ReanchorService(store);
    sgp4.propagator = propagator;
    sgp4.tleRealCount = tles.length;
    sgp4.simEpochMs = dateMs;
    sgp4.realismEnabled = true;
    if (run === 'rebuild') sgp4.rebuild(0);
    else if (run === 'tick') sgp4.tick(1000);
    else await sgp4.runChunkAsync(sgp4.planChunk(1000)!);
    return store;
  }

  function expectFallback(store: OrbitalDataStore): void {
    const ext = store.extendedElementData;
    const orb = store.orbitalElementData;
    tles.forEach((_, i) => {
      const [a, , inc, raan, , m0, , flag] = ext.subarray(i * 8, i * 8 + 8);
      const error = REJECTED.get(i);
      if (error === undefined) {
        expect(flag, `slot ${i}`).toBe(1);
        return;
      }
      expect(flag, `slot ${i}`).toBe(-error);
      expect(a).toBeCloseTo(SHELL_RADII_KM[(orb[i * 4 + 3] >> 8) & 0xff], 3);
      expect([raan, inc, m0]).toEqual([orb[i * 4], orb[i * 4 + 1], orb[i * 4 + 2]]);
    });
  }

  it.each(['rebuild', 'tick', 'async'] as const)('satellite.js backend, %s', async (run) => {
    expectFallback(await reanchor(jsPropagator(), run));
  });

  it.each(['rebuild', 'tick', 'async'] as const)('WASM backend, %s', async (run) => {
    const propagator = jsPropagator();
    expect(await propagator.initWasm()).toBe(true);
    expectFallback(await reanchor(propagator, run));
  });
});
