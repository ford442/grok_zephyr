/**
 * CPU-side SGP4 propagation with WASM (Vallado) primary and satellite.js fallback.
 *
 * Used to anchor osculating Keplerian elements for the GPU path and to
 * periodically re-anchor against SGP4 drift.
 *
 * WASM `twoline2rv` is the single catalog parser: `load()` only retains the two
 * lines, and a satellite.js `SatRec` is materialised lazily — per record, on
 * first use — so nothing calls `twoline2satrec` when the module initialises.
 * The fallback (no WASM and no Worker) is the only path that forces a parse.
 */

import { propagate, twoline2satrec, type SatRec } from 'satellite.js';
import type { TLEData } from '@/types/index.js';
import { eciStateToKeplerian, type KeplerianState } from './keplerianFromState.js';
import { packTleCatalog } from './packTleCatalog.js';
import { Sgp4WasmEngine, type DeepSpaceKernel } from './Sgp4WasmEngine.js';
import { Sgp4WorkerClient, type Sgp4PropagatePacked } from './Sgp4Worker.js';
import { packExtendedFromEciBatch } from './sgp4PackExtended.js';
import { writeKeplerianExtended } from './extendedElements.js';
import {
  SGP4_GPU_FLOATS_PER_SLOT,
  SGP4_GPU_HEADER_FLOATS,
  isNearEarth,
  packSgp4GpuSlot,
  sgp4MeanElementsFromSatrec,
} from './sgp4NearEarth.js';

export interface TleRecord {
  name: string;
  line1: string;
  line2: string;
  /** satellite.js record, parsed on first read (fallback / oracle paths only). */
  readonly satrec: SatRec;
  /**
   * satellite.js `sgp4init` error (0 = accepted), captured at parse time because
   * every later `propagate()` overwrites `satrec.error`. Non-zero rejects the
   * record for good, as the WASM catalog does.
   */
  readonly initError: number;
}

/**
 * How a catalog entry is actually propagated, so the HUD can say so rather
 * than implying every TLE gets GPU SGP4 (see docs/FRAMES.md).
 *  - `sgp4-gpu`  near-earth ('n'): GPU mode-3 kernel between CPU re-anchors
 *  - `sdp4-cpu`  deep space ('d'): Vallado SDP4 in WASM, GPU coasts on J2
 *  - `j2`        no usable SGP4 record: shell / Keplerian J2 only
 */
export type Sgp4PropagationClass = 'sgp4-gpu' | 'sdp4-cpu' | 'j2';

export interface Sgp4PropagationClassCounts {
  sgp4Gpu: number;
  sdp4Cpu: number;
  j2: number;
}

/** Retain the TLE lines; parse to a satellite.js satrec only if something asks. */
function makeRecord(tle: TLEData): TleRecord {
  let parsed: SatRec | null = null;
  let initError = 0;
  const parse = (): SatRec => {
    if (!parsed) {
      parsed = twoline2satrec(tle.line1, tle.line2);
      initError = parsed.error;
    }
    return parsed;
  };
  return {
    name: tle.name,
    line1: tle.line1,
    line2: tle.line2,
    get satrec(): SatRec {
      return parse();
    },
    get initError(): number {
      parse();
      return initError;
    },
  };
}

/** One satellite.js propagation: a state (km, km/s), or the error that stopped it. */
type JsState =
  | {
      error: 0;
      position: { x: number; y: number; z: number };
      velocity: { x: number; y: number; z: number };
    }
  | { error: number };

function propagateRecordJs(record: TleRecord, dateMs: number): JsState {
  if (record.initError) return { error: record.initError };
  const result = propagate(record.satrec, new Date(dateMs));
  if (
    !result.position ||
    typeof result.position === 'boolean' ||
    !result.velocity ||
    typeof result.velocity === 'boolean'
  ) {
    return { error: record.satrec.error || 1 };
  }
  return { error: 0, position: result.position, velocity: result.velocity };
}

export type Sgp4Backend = 'wasm' | 'js';
/** Re-anchor output frame. 'gcrf' needs WASM (`sgp4_teme_to_gcrf`); JS fallback stays TEME. */
export type Sgp4OutputFrame = 'teme' | 'gcrf';

export class TlePropagator {
  private records: TleRecord[] = [];
  private wasmEngine: Sgp4WasmEngine | null = null;
  private worker: Sgp4WorkerClient | null = null;
  private wasmInitPromise: Promise<boolean> | null = null;
  private wasmInitAttempted = false;
  private batchScratch: Float32Array | null = null;
  private outputFrame: Sgp4OutputFrame = 'teme';

  /** Retain TLE lines for SGP4 propagation. Parsing happens in WASM (or lazily in JS). */
  load(tles: TLEData[], maxCount = Number.POSITIVE_INFINITY): number {
    this.records = [];
    const limit = Math.min(tles.length, maxCount);
    for (let i = 0; i < limit; i++) {
      this.records.push(makeRecord(tles[i]));
    }

    if (this.wasmEngine) {
      this.wasmEngine.loadCatalog(this.records);
      // Results are bit-identical either way, so batches issued before the
      // SDP4 module is up simply run scalar Vallado meanwhile.
      void this.wasmEngine.attachDeepSpaceKernel();
    }
    if (this.worker) {
      void this.worker.load(this.records);
    }

    return this.records.length;
  }

  /**
   * Fill the physics mode-3 GPU records for catalog entries
   * [start, start + count) into `dest`, writing them at slot `destSlotBase`
   * onward. Returns the slots carrying a usable near-earth record.
   *
   * C++ packs straight out of the WASM catalog into HEAPF32; the satellite.js
   * packer below is only reached when neither WASM nor the Worker came up.
   */
  packGpuSgp4Slots(
    dest: Float32Array,
    destSlotBase: number,
    baseUnixMs: number,
    start: number,
    count: number,
  ): number {
    const limit = Math.min(count, Math.max(0, this.records.length - start));
    if (limit <= 0) return 0;

    if (this.wasmEngine?.canPackGpuElements()) {
      return this.wasmEngine.packGpuElements(
        baseUnixMs,
        start,
        limit,
        dest,
        SGP4_GPU_HEADER_FLOATS + destSlotBase * SGP4_GPU_FLOATS_PER_SLOT,
      );
    }

    let valid = 0;
    for (let i = 0; i < limit; i++) {
      const record = this.records[start + i];
      const el = record.initError ? null : sgp4MeanElementsFromSatrec(record.satrec);
      packSgp4GpuSlot(dest, destSlotBase + i, el, baseUnixMs);
      if (el) valid++;
    }
    return valid;
  }

  /** How catalog entry `index` is propagated (GPU SGP4 / CPU SDP4 / J2 only). */
  propagationClass(index: number): Sgp4PropagationClass {
    if (index < 0 || index >= this.records.length) return 'j2';
    if (this.wasmEngine) {
      const method = this.wasmEngine.catalogMethod(index);
      if (method === 'n') return 'sgp4-gpu';
      if (method === 'd') return 'sdp4-cpu';
      return 'j2';
    }
    const record = this.records[index];
    if (record.initError) return 'j2';
    const satrec = record.satrec;
    // isNearEarth is the same period < 225 min test that sets satrec.method.
    return isNearEarth(satrec.no) ? 'sgp4-gpu' : 'sdp4-cpu';
  }

  /** Catalog-wide propagation-class tally for the HUD. */
  propagationClassCounts(): Sgp4PropagationClassCounts {
    const counts: Sgp4PropagationClassCounts = { sgp4Gpu: 0, sdp4Cpu: 0, j2: 0 };
    for (let i = 0; i < this.records.length; i++) {
      const cls = this.propagationClass(i);
      if (cls === 'sgp4-gpu') counts.sgp4Gpu++;
      else if (cls === 'sdp4-cpu') counts.sdp4Cpu++;
      else counts.j2++;
    }
    return counts;
  }

  /**
   * TLEs rejected on load. With WASM up this is Vallado's own count
   * (`sgp4_catalog_rejected_count`); otherwise the satellite.js records that
   * failed to parse or to initialise, which forces a lazy parse.
   */
  rejectedCount(): number {
    if (this.wasmEngine) return this.wasmEngine.rejected;
    let errored = 0;
    for (const rec of this.records) {
      try {
        if (rec.initError) errored++;
      } catch {
        errored++;
      }
    }
    return errored;
  }

  /** Error that rejected catalog entry `index` at load, or null if accepted. */
  catalogError(index: number): number | null {
    if (index < 0 || index >= this.records.length) return null;
    if (this.wasmEngine) return this.wasmEngine.catalogError(index);
    return this.records[index].initError || null;
  }

  setOutputFrame(frame: Sgp4OutputFrame): void {
    this.outputFrame = frame;
  }

  getOutputFrame(): Sgp4OutputFrame {
    return this.outputFrame;
  }

  /** True when re-anchors rotate TEME→GCRF (WASM present and frame = 'gcrf'). */
  private rotatesToGcrf(): boolean {
    return this.outputFrame === 'gcrf' && this.wasmEngine !== null;
  }

  /** WASM TEME state → GCRF → 8-float extended elements (count × 8). */
  private packGcrfBatch(dateMs: number, startIndex: number, count: number): Float32Array {
    const engine = this.wasmEngine!;
    const { eci, errors } = engine.propagateBatchEx(dateMs, startIndex, count);
    const gcrf = engine.temeToGcrf(eci, dateMs);
    const dest = new Float32Array(errors.length * 8);
    packExtendedFromEciBatch(gcrf, errors, dest, 0);
    return dest;
  }

  get count(): number {
    return this.records.length;
  }

  getRecord(index: number): TleRecord | null {
    return this.records[index] ?? null;
  }

  getBackend(): Sgp4Backend {
    return this.wasmEngine ? 'wasm' : 'js';
  }

  isWasmActive(): boolean {
    return this.wasmEngine !== null;
  }

  /**
   * Which code propagates deep-space records on the main thread: sdp4.wasm's
   * SoA kernel, scalar Vallado inside sgp4.wasm, or none in the catalog. The
   * SGP4 worker makes the same choice for its own copy of the catalog.
   */
  deepSpaceKernel(): DeepSpaceKernel {
    return this.wasmEngine?.deepSpaceKernel ?? 'none';
  }

  /** Attempt to load the WASM module; safe to call multiple times. */
  async initWasm(): Promise<boolean> {
    if (this.wasmEngine) {
      return true;
    }
    if (this.wasmInitAttempted) {
      return this.wasmInitPromise ?? Promise.resolve(false);
    }

    this.wasmInitAttempted = true;
    this.wasmInitPromise = (async () => {
      const worker = new Sgp4WorkerClient();
      if (await worker.init()) {
        this.worker = worker;
        if (this.records.length > 0) {
          await worker.load(this.records);
        }
      }

      const engine = await Sgp4WasmEngine.tryLoad();
      if (engine) {
        this.wasmEngine = engine;
        if (this.records.length > 0) {
          engine.loadCatalog(this.records);
          // Fetches sdp4.wasm only if the catalog has a deep-space record.
          await engine.attachDeepSpaceKernel();
        }
      }

      return this.wasmEngine !== null || this.worker !== null;
    })();

    return this.wasmInitPromise;
  }

  /** SGP4 ECI position (km) at simulation wall-clock offset from Unix epoch. */
  propagatePositionEci(index: number, dateMs: number): [number, number, number] | null {
    const state = this.propagateStateEci(index, dateMs);
    if (!state) return null;
    return [state.position.x, state.position.y, state.position.z];
  }

  /** Derive osculating Keplerian elements from SGP4 at the given instant. */
  keplerianAt(index: number, dateMs: number): KeplerianState | null {
    const state = this.propagateStateEci(index, dateMs);
    if (!state) return null;
    return eciStateToKeplerian(state.position, state.velocity);
  }

  /**
   * Batch-propagate ECI state vectors for [startIndex, startIndex + count).
   * When `forceBackend` is set, bypasses the active runtime backend (benchmark only).
   */
  propagateBatchEci(
    dateMs: number,
    startIndex: number,
    count: number,
    forceBackend?: Sgp4Backend,
  ): Float32Array {
    const limit = Math.min(count, Math.max(0, this.records.length - startIndex));
    const floats = limit * 6;
    const useWasm = forceBackend ? forceBackend === 'wasm' : this.wasmEngine !== null;

    if (useWasm && this.wasmEngine) {
      return this.wasmEngine.propagateBatch(dateMs, startIndex, limit);
    }

    const out = new Float32Array(floats);
    for (let i = 0; i < limit; i++) {
      const state = this.propagateStateJs(startIndex + i, dateMs);
      const base = i * 6;
      if (state) {
        out[base + 0] = state.position.x;
        out[base + 1] = state.position.y;
        out[base + 2] = state.position.z;
        out[base + 3] = state.velocity.x;
        out[base + 4] = state.velocity.y;
        out[base + 5] = state.velocity.z;
      }
    }
    return out;
  }

  /** Write Keplerian extended elements for a catalog slice using the fastest backend. */
  applyKeplerianBatch(
    dateMs: number,
    startIndex: number,
    count: number,
    write: (index: number, state: KeplerianState) => void,
    dest?: Float32Array,
  ): void {
    if (this.wasmEngine) {
      const packed = this.rotatesToGcrf()
        ? this.packGcrfBatch(dateMs, startIndex, count)
        : this.wasmEngine.propagateBatchKeplerian(dateMs, startIndex, count);
      const nSats = packed.length / 8;
      if (dest) {
        dest.set(packed, startIndex * 8);
        return;
      }
      for (let i = 0; i < nSats; i++) {
        const base = i * 8;
        if (packed[base + 7] < 0) continue;
        write(startIndex + i, {
          a: packed[base],
          e: packed[base + 1],
          inc: packed[base + 2],
          raan: packed[base + 3],
          argp: packed[base + 4],
          M0: packed[base + 5],
          n: packed[base + 6],
        });
      }
      return;
    }

    const limit = Math.min(count, Math.max(0, this.records.length - startIndex));
    if (dest) {
      dest.set(this.packJsBatch(dateMs, startIndex, limit), startIndex * 8);
      return;
    }
    for (let i = 0; i < limit; i++) {
      const state = this.propagateStateJs(startIndex + i, dateMs);
      if (!state) {
        continue;
      }
      write(startIndex + i, eciStateToKeplerian(state.position, state.velocity));
    }
  }

  /** satellite.js twin of the WASM Keplerian batch: errored slots are zeros + flag −error. */
  private packJsBatch(dateMs: number, startIndex: number, count: number): Float32Array {
    const limit = Math.min(count, Math.max(0, this.records.length - startIndex));
    const dest = new Float32Array(limit * 8);
    for (let i = 0; i < limit; i++) {
      const state = propagateRecordJs(this.records[startIndex + i], dateMs);
      if ('position' in state) {
        writeKeplerianExtended(dest, i, eciStateToKeplerian(state.position, state.velocity));
      } else {
        dest[i * 8 + 7] = -Math.abs(state.error);
      }
    }
    return dest;
  }

  /** Off-main-thread pack when the SGP4 worker is available. */
  async applyPackedBatch(
    dateMs: number,
    startIndex: number,
    count: number,
  ): Promise<Sgp4PropagatePacked> {
    if (this.worker?.isActive() && !this.rotatesToGcrf()) {
      return this.worker.propagatePacked(dateMs, startIndex, count);
    }
    if (this.rotatesToGcrf()) {
      const dest = this.packGcrfBatch(dateMs, startIndex, count);
      return { start: startIndex, count: dest.length / 8, extended: dest };
    }
    if (this.wasmEngine) {
      const dest = this.wasmEngine.propagateBatchKeplerian(dateMs, startIndex, count);
      return { start: startIndex, count: dest.length / 8, extended: dest };
    }
    const dest = this.packJsBatch(dateMs, startIndex, count);
    return { start: startIndex, count: dest.length / 8, extended: dest };
  }

  /**
   * Many UTC samples for one catalog index (pass prediction coarse scan).
   * Returns ECI km or null per sample (null if decayed / missing).
   */
  propagatePositionsAtEpochs(
    index: number,
    utcMs: readonly number[],
  ): Array<[number, number, number] | null> {
    const out = new Array<[number, number, number] | null>(utcMs.length);
    if (this.wasmEngine && utcMs.length > 0) {
      const eci = this.wasmEngine.propagateEpochs(utcMs, index, 1);
      for (let i = 0; i < utcMs.length; i++) {
        const b = i * 6;
        if (eci.length < b + 3 || (eci[b] === 0 && eci[b + 1] === 0 && eci[b + 2] === 0)) {
          out[i] = null;
        } else {
          out[i] = [eci[b], eci[b + 1], eci[b + 2]];
        }
      }
      return out;
    }
    for (let i = 0; i < utcMs.length; i++) {
      out[i] = this.propagatePositionEci(index, utcMs[i]);
    }
    return out;
  }

  catalogEpochJd(index: number): number {
    if (this.wasmEngine) {
      return this.wasmEngine.catalogEpochJd(index);
    }
    const rec = this.records[index];
    if (!rec || rec.initError) return 0;
    return (rec.satrec as { jdsatepoch?: number }).jdsatepoch ?? 0;
  }

  usesSgp4Worker(): boolean {
    // GCRF re-anchors rotate on the main-thread WASM instance (the worker packs TEME only).
    if (this.rotatesToGcrf()) return false;
    return this.worker?.usesWorker() ?? false;
  }

  /** Expose packed catalog bytes (tests / diagnostics). */
  getPackedCatalog(): Uint8Array {
    return packTleCatalog(this.records);
  }

  private propagateStateEci(
    index: number,
    dateMs: number,
  ): {
    position: { x: number; y: number; z: number };
    velocity: { x: number; y: number; z: number };
  } | null {
    if (this.wasmEngine) {
      if (!this.batchScratch || this.batchScratch.length < 6) {
        this.batchScratch = new Float32Array(6);
      }
      const { eci: batch, errors } = this.wasmEngine.propagateBatchEx(
        dateMs,
        index,
        1,
        this.batchScratch,
      );
      if (batch.length < 6 || errors[0]) return null;
      return {
        position: { x: batch[0], y: batch[1], z: batch[2] },
        velocity: { x: batch[3], y: batch[4], z: batch[5] },
      };
    }
    return this.propagateStateJs(index, dateMs);
  }

  private propagateStateJs(
    index: number,
    dateMs: number,
  ): {
    position: { x: number; y: number; z: number };
    velocity: { x: number; y: number; z: number };
  } | null {
    const record = this.records[index];
    if (!record) return null;

    const state = propagateRecordJs(record, dateMs);
    return 'position' in state ? state : null;
  }
}
