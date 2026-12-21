/**
 * Emscripten bridge for the deep-space (SDP4) module, `public/sdp4.wasm`.
 *
 * This module parses nothing. `sgp4.wasm` stays the single TLE authority
 * (`twoline2rv` + `sgp4init`); TypeScript loads this module only when that
 * catalog holds at least one `method == 'd'` record, copies the records
 * `sgp4_pack_deep_space` wrote (see deep_space_record.hpp) into this heap, and
 * calls `sdp4_load`. From then on `sgp4.wasm` defers its deep-space slots and
 * TypeScript scatters this module's results into them.
 *
 * Indices here are dense deep-space indices [0, sdp4_count()), in catalog
 * order; `sdp4_catalog_index` maps one back to the catalog. Output layouts
 * match the catalog module's exports exactly (zeros and error codes included),
 * so a merged batch is indistinguishable from scalar Vallado on `elsetrec`.
 *
 * No Vallado source is linked: gravity constants come from the record header.
 */

#include <vector>

#include "deep_space_kernel.hpp"
#include "deep_space_record.hpp"
#include "keplerian.hpp"
#include "sgp4_lanes.hpp"
#include "simd_pack.hpp"

namespace {

constexpr double kUnixEpochJd = 2440587.5;
constexpr int kStateFloats = 6;

sgp4wasm::DeepSpaceSoa g_deep;
sgp4wasm::GravCache g_gc{};

std::vector<float> g_rx, g_ry, g_rz, g_vx, g_vy, g_vz;
std::vector<int> g_err;
std::vector<double> g_tsince;

double unixMsToJd(double unix_ms) { return unix_ms / 86400000.0 + kUnixEpochJd; }

int clampBatch(int start_index, int count) {
  const int n = static_cast<int>(g_deep.size());
  if (count <= 0 || start_index < 0 || start_index >= n) {
    return 0;
  }
  const int remaining = n - start_index;
  return count < remaining ? count : remaining;
}

void ensureScratch(int count) {
  const size_t n = static_cast<size_t>(count);
  g_rx.resize(n);
  g_ry.resize(n);
  g_rz.resize(n);
  g_vx.resize(n);
  g_vy.resize(n);
  g_vz.resize(n);
  g_err.resize(n);
  g_tsince.resize(n);
}

/** Same convention as the catalog module: float state, zeros on error. */
void storeLane(int slot, const sgp4wasm::StatePairOut& o, int k) {
  const size_t i = static_cast<size_t>(slot);
  const bool ok = o.err[k] == 0;
  g_rx[i] = ok ? static_cast<float>(o.rx[k]) : 0.0f;
  g_ry[i] = ok ? static_cast<float>(o.ry[k]) : 0.0f;
  g_rz[i] = ok ? static_cast<float>(o.rz[k]) : 0.0f;
  g_vx[i] = ok ? static_cast<float>(o.vx[k]) : 0.0f;
  g_vy[i] = ok ? static_cast<float>(o.vy[k]) : 0.0f;
  g_vz[i] = ok ? static_cast<float>(o.vz[k]) : 0.0f;
  g_err[i] = o.err[k];
}

void propagateSlice(int start_index, int limit, double jd) {
  ensureScratch(limit);
  sgp4wasm::fillTsinceMinutes(jd, g_deep.col(sgp4wasm::dc::jdsatepoch) + start_index, g_tsince.data(), limit);
  int i = 0;
  for (; i + 2 <= limit; i += 2) {
    const size_t a = static_cast<size_t>(start_index + i);
    sgp4wasm::StatePairOut o;
    sgp4wasm::sdp4Pair(g_deep, a, a + 1, g_tsince[static_cast<size_t>(i)],
                       g_tsince[static_cast<size_t>(i + 1)], g_gc, o);
    storeLane(i, o, 0);
    storeLane(i + 1, o, 1);
  }
  if (i < limit) {
    const size_t a = static_cast<size_t>(start_index + i);
    const double t = g_tsince[static_cast<size_t>(i)];
    sgp4wasm::StatePairOut o;
    sgp4wasm::sdp4Pair(g_deep, a, a, t, t, g_gc, o);
    storeLane(i, o, 0);
  }
}

}  // namespace

extern "C" {

/** Deep-space records loaded. */
int sdp4_count() { return static_cast<int>(g_deep.size()); }

/** Catalog index (in the sgp4.wasm catalog) of deep-space record `index`, or -1. */
int sdp4_catalog_index(int index) {
  if (index < 0 || index >= static_cast<int>(g_deep.size())) {
    return -1;
  }
  return g_deep.catalog_index[static_cast<size_t>(index)];
}

void sdp4_clear() {
  g_deep.clear();
  g_rx.clear();
  g_ry.clear();
  g_rz.clear();
  g_vx.clear();
  g_vy.clear();
  g_vz.clear();
  g_err.clear();
  g_tsince.clear();
}

/**
 * Load the handoff written by sgp4.wasm's `sgp4_pack_deep_space`.
 * Returns the record count, or a negative code with nothing loaded:
 *   -1 bad arguments, -2 header/layout mismatch, -3 a record this kernel does
 *   not implement (the scalar Vallado path then stays in charge).
 */
int sdp4_load(const double* data, int doubles) {
  sdp4_clear();
  if (!data || doubles < sgp4wasm::kDeepHeaderDoubles) {
    return -1;
  }
  const double count_d = data[3];
  if (data[0] != sgp4wasm::kDeepMagic || data[1] != sgp4wasm::kDeepLayoutVersion ||
      data[2] != static_cast<double>(sgp4wasm::kDeepRecordDoubles) || !(count_d >= 0.0) ||
      count_d > 1.0e7) {
    return -2;
  }
  const int count = static_cast<int>(count_d);
  if (static_cast<double>(count) != count_d ||
      doubles < sgp4wasm::kDeepHeaderDoubles + count * sgp4wasm::kDeepRecordDoubles) {
    return -2;
  }

  g_gc = sgp4wasm::gravCacheFrom(data[4], data[5], data[6], data[7]);
  g_deep.resize(static_cast<size_t>(count));
  const double* rec = data + sgp4wasm::kDeepHeaderDoubles;
  for (int i = 0; i < count; i++, rec += sgp4wasm::kDeepRecordDoubles) {
    if (!g_deep.loadRecord(static_cast<size_t>(i), rec)) {
      sdp4_clear();
      return -3;
    }
  }
  return count;
}

/**
 * Propagate deep-space records [start_index, start_index + count) to unix_ms.
 * Writes count * 6 floats (TEME km, km/s; zeros on error) and, when `errors`
 * is non-null, Vallado's error code per record. Returns records written.
 */
int sdp4_propagate_batch_ex(double unix_ms, float* out, int* errors, int start_index, int count) {
  if (!out) {
    return -1;
  }
  const int limit = clampBatch(start_index, count);
  if (limit <= 0) {
    return -1;
  }
  propagateSlice(start_index, limit, unixMsToJd(unix_ms));
  sgp4wasm::packStateAos(
      g_rx.data(), g_ry.data(), g_rz.data(), g_vx.data(), g_vy.data(), g_vz.data(), out, limit);
  if (errors) {
    for (int i = 0; i < limit; i++) {
      errors[i] = g_err[static_cast<size_t>(i)];
    }
  }
  return limit;
}

/**
 * Packed GPU extended elements for deep-space records: count x 8 floats
 * a, e, inc, Ω, ω, M0, n (rad/s), flag (1 = ok, −Vallado error) — converted
 * from the float state, exactly as sgp4_propagate_batch_keplerian does.
 */
int sdp4_propagate_batch_keplerian(double unix_ms, float* out, int start_index, int count) {
  if (!out) {
    return -1;
  }
  const int limit = clampBatch(start_index, count);
  if (limit <= 0) {
    return -1;
  }
  propagateSlice(start_index, limit, unixMsToJd(unix_ms));
  for (int i = 0; i < limit; i++) {
    const size_t k = static_cast<size_t>(i);
    float* dst = out + i * sgp4wasm::kKepFloats;
    const int err = g_err[k];
    if (err != 0) {
      dst[0] = dst[1] = dst[2] = dst[3] = dst[4] = dst[5] = dst[6] = 0.0f;
      dst[7] = -static_cast<float>(err < 0 ? -err : err);
      continue;
    }
    sgp4wasm::eciStateToKeplerian(
        static_cast<double>(g_rx[k]),
        static_cast<double>(g_ry[k]),
        static_cast<double>(g_rz[k]),
        static_cast<double>(g_vx[k]),
        static_cast<double>(g_vy[k]),
        static_cast<double>(g_vz[k]),
        dst);
  }
  return limit;
}

/**
 * Many epochs x a deep-space slice, sat-major then epoch then 6 floats:
 *   out[((sat * epoch_count) + epoch) * 6 + k]
 * Two epochs of one record share a pass (lanes a == a). Returns states written.
 */
int sdp4_propagate_epochs(
    const double* unix_ms,
    int epoch_count,
    float* out,
    int start_index,
    int sat_count) {
  if (!unix_ms || !out || epoch_count <= 0) {
    return -1;
  }
  const int limit = clampBatch(start_index, sat_count);
  if (limit <= 0) {
    return -1;
  }
  int written = 0;
  for (int s = 0; s < limit; s++) {
    const size_t a = static_cast<size_t>(start_index + s);
    const double epoch = g_deep.col(sgp4wasm::dc::jdsatepoch)[a];
    for (int e = 0; e < epoch_count; e += 2) {
      const double t0 = (unixMsToJd(unix_ms[e]) - epoch) * sgp4wasm::kMinutesPerDay;
      const bool pair = e + 1 < epoch_count;
      const double t1 =
          pair ? (unixMsToJd(unix_ms[e + 1]) - epoch) * sgp4wasm::kMinutesPerDay : t0;
      sgp4wasm::StatePairOut o;
      sgp4wasm::sdp4Pair(g_deep, a, a, t0, t1, g_gc, o);
      for (int k = 0; k < (pair ? 2 : 1); k++) {
        float* dst = out + (s * epoch_count + e + k) * kStateFloats;
        const bool ok = o.err[k] == 0;
        dst[0] = ok ? static_cast<float>(o.rx[k]) : 0.0f;
        dst[1] = ok ? static_cast<float>(o.ry[k]) : 0.0f;
        dst[2] = ok ? static_cast<float>(o.rz[k]) : 0.0f;
        dst[3] = ok ? static_cast<float>(o.vx[k]) : 0.0f;
        dst[4] = ok ? static_cast<float>(o.vy[k]) : 0.0f;
        dst[5] = ok ? static_cast<float>(o.vz[k]) : 0.0f;
        written++;
      }
    }
  }
  return written;
}

}  // extern "C"
