/**
 * Wrapper around the deep-space SDP4 module (public/sdp4.wasm).
 *
 * The module parses nothing: `Sgp4WasmEngine` loads it only when its catalog
 * has at least one Vallado `method == 'd'` record, hands it the records
 * `sgp4_pack_deep_space` packed, and from then on scatters its results into
 * the catalog-module batches. Indices here are dense deep-space indices
 * (catalog order), not catalog indices.
 *
 * Every output layout matches the catalog module's: state is float32 with
 * zeros on error, the Keplerian flag is −error, epochs are sat-major.
 */

import { loadEmscriptenModule, type EmscriptenLoadOptions } from './emscriptenModule.js';

export interface Sdp4WasmModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _sdp4_load(data: number, doubles: number): number;
  _sdp4_count(): number;
  _sdp4_catalog_index(index: number): number;
  _sdp4_clear(): void;
  _sdp4_propagate_batch_ex(
    unixMs: number,
    out: number,
    errors: number,
    startIndex: number,
    count: number,
  ): number;
  _sdp4_propagate_batch_keplerian(
    unixMs: number,
    out: number,
    startIndex: number,
    count: number,
  ): number;
  _sdp4_propagate_epochs(
    unixMsPtr: number,
    epochCount: number,
    out: number,
    startIndex: number,
    satCount: number,
  ): number;
  HEAPF32: Float32Array;
  HEAPF64: Float64Array;
  HEAP32: Int32Array;
}

export type Sdp4WasmLoadOptions = EmscriptenLoadOptions;

export class Sdp4WasmEngine {
  private records = 0;

  private constructor(private readonly mod: Sdp4WasmModule) {}

  /** Load public/sdp4.{js,wasm}; null (with a warning) when it cannot load. */
  static async tryLoad(options: Sdp4WasmLoadOptions = {}): Promise<Sdp4WasmEngine | null> {
    try {
      return new Sdp4WasmEngine(await loadEmscriptenModule<Sdp4WasmModule>('sdp4', options));
    } catch (error) {
      console.warn(
        '[Sdp4WasmEngine] sdp4.wasm load failed; deep space stays on scalar Vallado:',
        error,
      );
      return null;
    }
  }

  get count(): number {
    return this.records;
  }

  /**
   * Load the handoff from `sgp4_pack_deep_space`. Returns the record count, or
   * a negative code with nothing loaded (bad header, or a record the kernel
   * does not implement — the caller then keeps scalar Vallado in charge).
   */
  load(handoff: Float64Array): number {
    const ptr = this.mod._malloc(handoff.byteLength);
    try {
      this.mod.HEAPF64.set(handoff, ptr >> 3);
      const n = this.mod._sdp4_load(ptr, handoff.length);
      this.records = Math.max(0, n);
      return n;
    } finally {
      this.mod._free(ptr);
    }
  }

  /** Catalog index (in the catalog module) of deep-space record `index`, or -1. */
  catalogIndex(index: number): number {
    return this.mod._sdp4_catalog_index(index);
  }

  clear(): void {
    this.mod._sdp4_clear();
    this.records = 0;
  }

  /** count × 6 floats (TEME km, km/s) plus Vallado error codes, for deep records [start, start + count). */
  propagateBatchEx(
    unixMs: number,
    start: number,
    count: number,
  ): { eci: Float32Array; errors: Int32Array } {
    const limit = Math.min(count, Math.max(0, this.records - start));
    if (limit <= 0) return { eci: new Float32Array(0), errors: new Int32Array(0) };
    const ptr = this.mod._malloc(limit * 6 * 4);
    const errPtr = this.mod._malloc(limit * 4);
    try {
      const written = Math.max(
        0,
        this.mod._sdp4_propagate_batch_ex(unixMs, ptr, errPtr, start, limit),
      );
      return {
        eci: this.mod.HEAPF32.slice(ptr >> 2, (ptr >> 2) + written * 6),
        errors: this.mod.HEAP32.slice(errPtr >> 2, (errPtr >> 2) + written),
      };
    } finally {
      this.mod._free(ptr);
      this.mod._free(errPtr);
    }
  }

  /** count × 8 packed extended elements (a, e, inc, Ω, ω, M0, n, flag). */
  propagateBatchKeplerian(unixMs: number, start: number, count: number): Float32Array {
    const limit = Math.min(count, Math.max(0, this.records - start));
    if (limit <= 0) return new Float32Array(0);
    const ptr = this.mod._malloc(limit * 8 * 4);
    try {
      const written = Math.max(
        0,
        this.mod._sdp4_propagate_batch_keplerian(unixMs, ptr, start, limit),
      );
      return this.mod.HEAPF32.slice(ptr >> 2, (ptr >> 2) + written * 8);
    } finally {
      this.mod._free(ptr);
    }
  }

  /** Sat-major epochs × deep records [start, start + count): `out[((sat * E) + e) * 6 + k]`. */
  propagateEpochs(unixMs: ArrayLike<number>, start: number, count: number): Float32Array {
    const epochCount = unixMs.length;
    const limit = Math.min(count, Math.max(0, this.records - start));
    if (limit <= 0 || epochCount === 0) return new Float32Array(0);
    const timesPtr = this.mod._malloc(epochCount * 8);
    const outPtr = this.mod._malloc(limit * epochCount * 6 * 4);
    try {
      const times = this.mod.HEAPF64.subarray(timesPtr >> 3, (timesPtr >> 3) + epochCount);
      for (let i = 0; i < epochCount; i++) times[i] = unixMs[i];
      const written = Math.max(
        0,
        this.mod._sdp4_propagate_epochs(timesPtr, epochCount, outPtr, start, limit),
      );
      return this.mod.HEAPF32.slice(outPtr >> 2, (outPtr >> 2) + written * 6);
    } finally {
      this.mod._free(timesPtr);
      this.mod._free(outPtr);
    }
  }
}
