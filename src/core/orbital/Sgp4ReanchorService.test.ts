import { describe, expect, it } from 'vitest';
import type { KeplerianState } from '@/physics/index.js';
import { SGP4_GPU_REBASE_SIM_SEC, packSgp4GpuSlot } from '@/physics/sgp4NearEarth.js';
import { OrbitalDataStore } from './OrbitalDataStore.js';
import {
  REANCHOR_CHUNK_SIZE,
  REANCHOR_INTERVAL_SIM_SEC,
  Sgp4ReanchorService,
  type KeplerianBatchPropagator,
} from './Sgp4ReanchorService.js';

function fakeState(): KeplerianState {
  return { a: 7000, e: 0.001, inc: 0.9, raan: 0.2, argp: 0.1, M0: 0.3, n: 0.001 };
}

function fakePropagator(calls: number[]): KeplerianBatchPropagator {
  return {
    load: (tles) => tles.length,
    initWasm: () => Promise.resolve(),
    applyKeplerianBatch(_dateMs, start, count, write) {
      calls.push(count);
      for (let i = 0; i < count; i++) {
        write(start + i, fakeState());
      }
    },
  };
}

describe('Sgp4ReanchorService', () => {
  it('chunks re-anchor and waits for the interval after a full pass', () => {
    const store = new OrbitalDataStore(2048);
    store.orbital.generate(1);
    const sgp4 = new Sgp4ReanchorService(store);
    const calls: number[] = [];
    sgp4.propagator = fakePropagator(calls);
    sgp4.tleRealCount = 1200;
    sgp4.realismEnabled = true;
    sgp4.reanchorCursor = 1200;
    sgp4.lastReanchorCycleSimTime = 0;

    expect(sgp4.tick(10)).toBeNull();
    expect(calls).toEqual([]);

    const first = sgp4.tick(REANCHOR_INTERVAL_SIM_SEC);
    expect(first).toEqual({ start: 0, end: REANCHOR_CHUNK_SIZE });
    expect(sgp4.reanchorCursor).toBe(REANCHOR_CHUNK_SIZE);

    const second = sgp4.tick(REANCHOR_INTERVAL_SIM_SEC);
    expect(second).toEqual({ start: REANCHOR_CHUNK_SIZE, end: REANCHOR_CHUNK_SIZE * 2 });

    const third = sgp4.tick(REANCHOR_INTERVAL_SIM_SEC);
    expect(third).toEqual({ start: REANCHOR_CHUNK_SIZE * 2, end: 1200 });
    expect(sgp4.reanchorCursor).toBe(1200);

    expect(sgp4.tick(REANCHOR_INTERVAL_SIM_SEC + 1)).toBeNull();
    const wrap = sgp4.tick(REANCHOR_INTERVAL_SIM_SEC * 2);
    expect(wrap).toEqual({ start: 0, end: REANCHOR_CHUNK_SIZE });
  });

  it('force wraps the cursor to the catalog end', () => {
    const store = new OrbitalDataStore(256);
    store.orbital.generate(1);
    const sgp4 = new Sgp4ReanchorService(store);
    sgp4.propagator = fakePropagator([]);
    sgp4.tleRealCount = 100;
    sgp4.realismEnabled = true;
    sgp4.reanchorCursor = 10;
    expect(sgp4.force(50)).toBe(true);
    expect(sgp4.reanchorCursor).toBe(100);
    expect(sgp4.lastReanchorCycleSimTime).toBe(50);
  });

  it('tick is a no-op without realism or catalog', () => {
    const store = new OrbitalDataStore(64);
    const sgp4 = new Sgp4ReanchorService(store);
    expect(sgp4.tick(1000)).toBeNull();
    sgp4.realismEnabled = true;
    expect(sgp4.tick(1000)).toBeNull();
  });

  it('packs GPU SGP4 records once and re-bases only past the drift window', () => {
    const store = new OrbitalDataStore(64);
    const sgp4 = new Sgp4ReanchorService(store);
    const el = {
      no: 0.0654,
      ecco: 0.001,
      inclo: 0.93,
      nodeo: 1,
      argpo: 2,
      mo: 3,
      bstar: 1e-4,
      epochJd: 2460666.5,
    };
    // Slot 1 is deep space: the packer zeros it and leaves it out of the count.
    sgp4.propagator = {
      ...fakePropagator([]),
      packGpuSgp4Slots: (dest, destSlotBase, baseUnixMs, start, count) => {
        let valid = 0;
        for (let i = 0; i < count; i++) {
          const slot = start + i;
          packSgp4GpuSlot(dest, destSlotBase + i, slot === 1 ? null : el, baseUnixMs);
          if (slot !== 1) valid++;
        }
        return valid;
      },
    };
    sgp4.tleRealCount = 3;

    expect(sgp4.tickGpuSgp4(0)).toBe(true);
    expect(sgp4.gpuSgp4Data[1]).toBe(3);
    expect(sgp4.gpuSgp4Slots).toBe(2);
    expect(sgp4.tickGpuSgp4(SGP4_GPU_REBASE_SIM_SEC - 1)).toBe(false);
    expect(sgp4.tickGpuSgp4(SGP4_GPU_REBASE_SIM_SEC + 1)).toBe(true);
    expect(sgp4.gpuSgp4Data[0]).toBe(SGP4_GPU_REBASE_SIM_SEC + 1);
    sgp4.simEpochMs += 1000;
    expect(sgp4.tickGpuSgp4(SGP4_GPU_REBASE_SIM_SEC + 1)).toBe(true);
  });
});
