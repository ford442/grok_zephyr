/**
 * Thin TypeScript wrapper around the Vallado SGP4 Emscripten module (public/sgp4.wasm).
 *
 * That module is the catalog authority and runs near-earth SGP4 through its
 * SIMD kernel. Deep-space (SDP4) records run there too, on scalar Vallado,
 * until `attachDeepSpaceKernel()` hands them to the separate deep-space module
 * (public/sdp4.wasm, `Sdp4WasmEngine`) — which is only ever fetched when the
 * catalog holds at least one `method == 'd'` record. Once attached, the
 * catalog module leaves those slots deferred and this wrapper scatters the
 * SDP4 module's results into them. Both paths are bit-identical to scalar
 * Vallado, so which one served a batch is invisible to callers.
 */

import { loadEmscriptenModule, type EmscriptenLoadOptions } from './emscriptenModule.js';
import { packTleCatalog, type TleLinePair } from './packTleCatalog.js';
import { Sdp4WasmEngine, type Sdp4WasmLoadOptions } from './Sdp4WasmEngine.js';
import { packExtendedFromEciBatch } from './sgp4PackExtended.js';
import { SGP4_GPU_FLOATS_PER_SLOT } from './sgp4NearEarth.js';

export interface Sgp4WasmModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _sgp4_load_catalog(data: number, byteLength: number): number;
  _sgp4_propagate_batch(unixMs: number, out: number, startIndex: number, count: number): number;
  _sgp4_propagate_batch_ex?(
    unixMs: number,
    out: number,
    errors: number,
    startIndex: number,
    count: number,
  ): number;
  _sgp4_propagate_batch_keplerian?(
    unixMs: number,
    out: number,
    startIndex: number,
    count: number,
  ): number;
  _sgp4_pack_gpu_elements?(
    baseUnixMs: number,
    out: number,
    startIndex: number,
    count: number,
  ): number;
  _sgp4_propagate_epochs?(
    unixMsPtr: number,
    epochCount: number,
    out: number,
    startIndex: number,
    satCount: number,
  ): number;
  _sgp4_teme_to_gcrf?(inPtr: number, outPtr: number, unixMs: number, count: number): number;
  _sgp4_catalog_epoch_jd?(index: number): number;
  _sgp4_catalog_method?(index: number): number;
  _sgp4_catalog_error?(index: number): number;
  _sgp4_catalog_count(): number;
  _sgp4_catalog_rejected_count?(): number;
  _sgp4_clear_catalog(): void;
  _sgp4_pack_deep_space?(out: number, capacityDoubles: number): number;
  _sgp4_set_deep_space_deferred?(on: number): number;
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  HEAPF64?: Float64Array;
  HEAP32: Int32Array;
}

export interface Sgp4BatchResult {
  eci: Float32Array;
  errors: Int32Array;
}

export type Sgp4WasmLoadOptions = EmscriptenLoadOptions;

/**
 * Error code the catalog module gives a deep-space slot it left for the SDP4
 * module (never a Vallado code, which run 1..6). Always overwritten here.
 */
export const SGP4_DEFERRED_ERROR = 99;

/** Which code propagates this catalog's deep-space records. */
export type DeepSpaceKernel = 'none' | 'vallado-scalar' | 'sdp4-wasm';

/** First index in ascending `sorted` that is ≥ `value`. */
function lowerBound(sorted: Int32Array, value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Sgp4WasmEngine {
  private catalogCount = 0;
  private rejectedCount = 0;
  /** Catalog indices of `method == 'd'` records, ascending (= SDP4 record order). */
  private deepIndices: Int32Array = new Int32Array(0);
  /** The SDP4 module while it owns this catalog's deep-space records. */
  private deep: Sdp4WasmEngine | null = null;
  /** sdp4.wasm instance, loaded at most once and reused across catalogs. */
  private sdp4Load: Promise<Sdp4WasmEngine | null> | null = null;

  private constructor(private readonly mod: Sgp4WasmModule) {}

  static async tryLoad(options: Sgp4WasmLoadOptions = {}): Promise<Sgp4WasmEngine | null> {
    try {
      return new Sgp4WasmEngine(await loadEmscriptenModule<Sgp4WasmModule>('sgp4', options));
    } catch (error) {
      console.warn('[Sgp4WasmEngine] WASM load failed, using satellite.js fallback:', error);
      return null;
    }
  }

  get loadedCount(): number {
    return this.catalogCount;
  }

  /** TLE records Vallado rejected on the last load (they keep their catalog index). */
  get rejected(): number {
    return this.rejectedCount;
  }

  /** `_malloc` that throws instead of letting a write land at address 0. */
  private alloc(bytes: number): number {
    const ptr = this.mod._malloc(bytes);
    if (!ptr) throw new Error(`[Sgp4WasmEngine] WASM out of memory (${bytes} bytes)`);
    return ptr;
  }

  /** Returns the catalog size: every input record, rejected ones included. */
  loadCatalog(tles: readonly TleLinePair[]): number {
    return this.loadPacked(packTleCatalog(tles));
  }

  loadPacked(packed: Uint8Array): number {
    // A new catalog: the C++ side resets deferral on load, so drop the SDP4
    // records too; attachDeepSpaceKernel() hands the new ones over.
    this.detachDeepSpace();
    const ptr = this.alloc(packed.byteLength);
    try {
      this.mod.HEAPU8.set(packed, ptr);
      this.catalogCount = this.mod._sgp4_load_catalog(ptr, packed.byteLength);
      this.rejectedCount = this.mod._sgp4_catalog_rejected_count?.() ?? 0;
      this.deepIndices = this.scanDeepSpace();
      return this.catalogCount;
    } finally {
      this.mod._free(ptr);
    }
  }

  /** Catalog indices `sgp4_catalog_method` reports as `'d'`. */
  private scanDeepSpace(): Int32Array {
    const found: number[] = [];
    for (let i = 0; i < this.catalogCount; i++) {
      if (this.catalogMethod(i) === 'd') found.push(i);
    }
    return Int32Array.from(found);
  }

  /** `method == 'd'` records in the loaded catalog. */
  get deepSpaceCount(): number {
    return this.deepIndices.length;
  }

  /** Whether deep space runs in sdp4.wasm, on scalar Vallado here, or not at all. */
  get deepSpaceKernel(): DeepSpaceKernel {
    if (this.deepIndices.length === 0) return 'none';
    return this.deep ? 'sdp4-wasm' : 'vallado-scalar';
  }

  /**
   * Hand this catalog's deep-space records to public/sdp4.wasm. A catalog with
   * no `method == 'd'` record returns false without touching the network. If
   * the module cannot load, or refuses the records, nothing changes: scalar
   * Vallado in this module keeps propagating them. Safe to call repeatedly
   * and concurrently; resolves true while the SDP4 module owns the records.
   */
  async attachDeepSpaceKernel(options?: Sdp4WasmLoadOptions): Promise<boolean> {
    if (this.deepIndices.length === 0) return false;
    if (this.deep) return true;
    if (!this.mod._sgp4_pack_deep_space || !this.mod._sgp4_set_deep_space_deferred) return false;

    this.sdp4Load ??= Sdp4WasmEngine.tryLoad(options);
    const sdp4 = await this.sdp4Load;
    // The catalog may have been replaced while the module loaded; whatever is
    // loaded now is what gets handed over (synchronously from here on).
    if (!sdp4) return false;
    if (this.deep) return true;
    if (this.deepIndices.length === 0) return false;

    const handoff = this.packDeepSpace();
    if (!handoff || sdp4.load(handoff) !== this.deepIndices.length) {
      sdp4.clear();
      return false;
    }
    if (this.mod._sgp4_set_deep_space_deferred(1) !== 1) {
      sdp4.clear();
      return false;
    }
    this.deep = sdp4;
    return true;
  }

  /** Back to scalar Vallado for deep space (the SDP4 module keeps no records). */
  detachDeepSpace(): void {
    if (!this.deep) return;
    this.mod._sgp4_set_deep_space_deferred?.(0);
    this.deep.clear();
    this.deep = null;
  }

  /** `sgp4_pack_deep_space` output, copied out of this module's heap. */
  private packDeepSpace(): Float64Array | null {
    const mod = this.mod;
    if (!mod._sgp4_pack_deep_space || !mod.HEAPF64) return null;
    const doubles = mod._sgp4_pack_deep_space(0, 0);
    if (doubles <= 0) return null;
    // No memory for the handoff: scalar Vallado keeps the deep-space records.
    const ptr = mod._malloc(doubles * 8);
    if (!ptr) return null;
    try {
      if (mod._sgp4_pack_deep_space(ptr, doubles) !== doubles) return null;
      return mod.HEAPF64.slice(ptr >> 3, (ptr >> 3) + doubles);
    } finally {
      mod._free(ptr);
    }
  }

  /** Deep-space records [lo, hi) whose catalog index lies in [start, start + count). */
  private deepRange(start: number, count: number): [number, number] {
    return [lowerBound(this.deepIndices, start), lowerBound(this.deepIndices, start + count)];
  }

  /**
   * Batch-propagate catalog entries [startIndex, startIndex + count).
   * Output layout: count × 6 floats (x,y,z km, vx,vy,vz km/s).
   */
  propagateBatch(
    unixMs: number,
    startIndex: number,
    count: number,
    out?: Float32Array,
  ): Float32Array {
    return this.propagateBatchEx(unixMs, startIndex, count, out).eci;
  }

  /** Same as propagateBatch plus per-satellite Vallado error codes (0 = ok). */
  propagateBatchEx(
    unixMs: number,
    startIndex: number,
    count: number,
    out?: Float32Array,
  ): Sgp4BatchResult {
    const limit = Math.min(count, Math.max(0, this.catalogCount - startIndex));
    const floats = limit * 6;
    const buffer = out && out.length >= floats ? out : new Float32Array(floats);
    const errors = new Int32Array(limit);
    if (limit === 0) {
      return { eci: buffer.subarray(0, 0), errors };
    }

    let ptr = 0;
    let errPtr = 0;
    try {
      ptr = this.alloc(floats * 4);
      if (this.mod._sgp4_propagate_batch_ex) errPtr = this.alloc(limit * 4);
      const written = this.mod._sgp4_propagate_batch_ex
        ? this.mod._sgp4_propagate_batch_ex(unixMs, ptr, errPtr, startIndex, limit)
        : this.mod._sgp4_propagate_batch(unixMs, ptr, startIndex, limit);
      const copyFloats = written > 0 ? written * 6 : floats;
      buffer.set(this.mod.HEAPF32.subarray(ptr >> 2, (ptr >> 2) + copyFloats));
      if (errPtr && written > 0) {
        errors.set(this.mod.HEAP32.subarray(errPtr >> 2, (errPtr >> 2) + written));
      }
      if (this.deep && written > 0) {
        this.mergeDeepState(unixMs, startIndex, written, buffer, errors);
      }
      return {
        eci: buffer.subarray(0, copyFloats),
        errors: errors.subarray(0, Math.max(0, written)),
      };
    } finally {
      this.mod._free(ptr);
      this.mod._free(errPtr);
    }
  }

  /** Overwrite the deferred deep-space slots of a state batch with SDP4 output. */
  private mergeDeepState(
    unixMs: number,
    startIndex: number,
    written: number,
    eci: Float32Array,
    errors: Int32Array,
  ): void {
    const [lo, hi] = this.deepRange(startIndex, written);
    if (hi <= lo || !this.deep) return;
    const deep = this.deep.propagateBatchEx(unixMs, lo, hi - lo);
    for (let k = 0; k < deep.errors.length; k++) {
      const slot = this.deepIndices[lo + k] - startIndex;
      eci.set(deep.eci.subarray(k * 6, k * 6 + 6), slot * 6);
      errors[slot] = deep.errors[k];
    }
  }

  /**
   * Packed GPU extended elements (count × 8): a,e,inc,Ω,ω,M0,n,flag.
   * C++ owns the Keplerian conversion so JS is a HEAPF32 copy.
   */
  propagateBatchKeplerian(
    unixMs: number,
    startIndex: number,
    count: number,
    out?: Float32Array,
  ): Float32Array {
    const limit = Math.min(count, Math.max(0, this.catalogCount - startIndex));
    const floats = limit * 8;
    const buffer = out && out.length >= floats ? out : new Float32Array(floats);
    if (limit === 0) return buffer.subarray(0, 0);

    if (!this.mod._sgp4_propagate_batch_keplerian) {
      const { eci, errors } = this.propagateBatchEx(unixMs, startIndex, limit);
      packExtendedFromEciBatch(eci, errors, buffer, 0);
      return buffer.subarray(0, errors.length * 8);
    }

    const ptr = this.alloc(floats * 4);
    try {
      const written = this.mod._sgp4_propagate_batch_keplerian(unixMs, ptr, startIndex, limit);
      const copyFloats = written > 0 ? written * 8 : 0;
      if (copyFloats > 0) {
        buffer.set(this.mod.HEAPF32.subarray(ptr >> 2, (ptr >> 2) + copyFloats));
      }
      if (this.deep && written > 0) {
        const [lo, hi] = this.deepRange(startIndex, written);
        if (hi > lo) {
          const kep = this.deep.propagateBatchKeplerian(unixMs, lo, hi - lo);
          for (let k = 0; k < kep.length / 8; k++) {
            buffer.set(kep.subarray(k * 8, k * 8 + 8), (this.deepIndices[lo + k] - startIndex) * 8);
          }
        }
      }
      return buffer.subarray(0, copyFloats);
    } finally {
      this.mod._free(ptr);
    }
  }

  /**
   * Many epochs × a catalog slice. Layout: sat-major, then epoch, then 6 floats.
   * `out[((sat * epochCount) + epoch) * 6 + k]`
   */
  propagateEpochs(
    unixMs: ArrayLike<number>,
    startIndex: number,
    satCount = 1,
    out?: Float32Array,
  ): Float32Array {
    const epochCount = unixMs.length;
    const limit = Math.min(satCount, Math.max(0, this.catalogCount - startIndex));
    const floats = limit * epochCount * 6;
    const buffer = out && out.length >= floats ? out : new Float32Array(Math.max(0, floats));
    if (limit === 0 || epochCount === 0) return buffer.subarray(0, 0);

    if (!this.mod._sgp4_propagate_epochs || !this.mod.HEAPF64) {
      for (let s = 0; s < limit; s++) {
        for (let e = 0; e < epochCount; e++) {
          const slice = this.propagateBatch(unixMs[e], startIndex + s, 1);
          buffer.set(slice, (s * epochCount + e) * 6);
        }
      }
      return buffer;
    }

    let timesPtr = 0;
    let outPtr = 0;
    try {
      timesPtr = this.alloc(epochCount * 8);
      outPtr = this.alloc(floats * 4);
      const times = this.mod.HEAPF64.subarray(timesPtr >> 3, (timesPtr >> 3) + epochCount);
      for (let i = 0; i < epochCount; i++) times[i] = unixMs[i];
      const written = this.mod._sgp4_propagate_epochs(
        timesPtr,
        epochCount,
        outPtr,
        startIndex,
        limit,
      );
      const copyFloats = written > 0 ? written * 6 : 0;
      if (copyFloats > 0) {
        buffer.set(this.mod.HEAPF32.subarray(outPtr >> 2, (outPtr >> 2) + copyFloats));
      }
      if (this.deep && copyFloats > 0) {
        const [lo, hi] = this.deepRange(startIndex, limit);
        if (hi > lo) {
          const block = epochCount * 6;
          const deep = this.deep.propagateEpochs(unixMs, lo, hi - lo);
          for (let k = 0; k < deep.length / block; k++) {
            buffer.set(
              deep.subarray(k * block, (k + 1) * block),
              (this.deepIndices[lo + k] - startIndex) * block,
            );
          }
        }
      }
      return buffer.subarray(0, copyFloats);
    } finally {
      this.mod._free(timesPtr);
      this.mod._free(outPtr);
    }
  }

  /**
   * Opt-in TEME→GCRF (low-order IAU-76). Default render path stays TEME-as-ECI.
   * `state` is count × 6 (r km, v km/s). Returns a new buffer unless `out` is passed.
   */
  temeToGcrf(state: Float32Array, unixMs: number, out?: Float32Array): Float32Array {
    const count = Math.floor(state.length / 6);
    const floats = count * 6;
    const buffer = out && out.length >= floats ? out : new Float32Array(floats);
    if (count === 0) return buffer;
    if (!this.mod._sgp4_teme_to_gcrf) {
      buffer.set(state.subarray(0, floats));
      return buffer;
    }
    let inPtr = 0;
    let outPtr = 0;
    try {
      inPtr = this.alloc(floats * 4);
      outPtr = this.alloc(floats * 4);
      this.mod.HEAPF32.set(state.subarray(0, floats), inPtr >> 2);
      this.mod._sgp4_teme_to_gcrf(inPtr, outPtr, unixMs, count);
      buffer.set(this.mod.HEAPF32.subarray(outPtr >> 2, (outPtr >> 2) + floats));
      return buffer;
    } finally {
      this.mod._free(inPtr);
      this.mod._free(outPtr);
    }
  }

  /**
   * Fill physics mode-3 GPU slots for [startIndex, startIndex + count) into
   * `out` at `outFloatOffset` (count x SGP4_GPU_FLOATS_PER_SLOT floats).
   * C++ owns the near-earth screen and the float64 phase advance, so the GPU
   * buffer never needs a satellite.js satrec. Returns slots with a usable
   * near-earth record; deep-space and errored slots are zeroed.
   */
  packGpuElements(
    baseUnixMs: number,
    startIndex: number,
    count: number,
    out: Float32Array,
    outFloatOffset = 0,
  ): number {
    const limit = Math.min(count, Math.max(0, this.catalogCount - startIndex));
    const floats = limit * SGP4_GPU_FLOATS_PER_SLOT;
    if (limit <= 0 || !this.mod._sgp4_pack_gpu_elements) return 0;

    const ptr = this.alloc(floats * 4);
    try {
      const valid = this.mod._sgp4_pack_gpu_elements(baseUnixMs, ptr, startIndex, limit);
      if (valid < 0) return 0;
      out.set(this.mod.HEAPF32.subarray(ptr >> 2, (ptr >> 2) + floats), outFloatOffset);
      return valid;
    } finally {
      this.mod._free(ptr);
    }
  }

  /** True when the WASM build can pack GPU slots (older artifacts cannot). */
  canPackGpuElements(): boolean {
    return this.mod._sgp4_pack_gpu_elements !== undefined;
  }

  catalogEpochJd(index: number): number {
    if (!this.mod._sgp4_catalog_epoch_jd) return 0;
    return this.mod._sgp4_catalog_epoch_jd(index);
  }

  /**
   * Vallado's propagator branch for a catalog entry: 'n' runs near-earth SGP4
   * (and gets a GPU slot), 'd' runs SDP4 on the CPU only. '' = rejected / unknown.
   */
  catalogMethod(index: number): 'n' | 'd' | '' {
    if (!this.mod._sgp4_catalog_method) return '';
    const code = this.mod._sgp4_catalog_method(index);
    return code === 110 ? 'n' : code === 100 ? 'd' : '';
  }

  /** Vallado error that rejected a catalog entry at load, or null if accepted. */
  catalogError(index: number): number | null {
    return this.mod._sgp4_catalog_error?.(index) || null;
  }

  clear(): void {
    this.detachDeepSpace();
    this.mod._sgp4_clear_catalog();
    this.catalogCount = 0;
    this.rejectedCount = 0;
    this.deepIndices = new Int32Array(0);
  }
}
