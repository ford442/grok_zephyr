/**
 * Bit-exact oracle for the SoA kernels against scalar Vallado sgp4().
 *
 *   native/build.sh oracle      (em++ for node, then runs it)
 *
 * Built by em++ with the release ISA (-O3 -msimd128), so `sin`/`cos`/`pow`/...
 * are the same musl libm the shipped modules link. Links Vallado's sources
 * next to both kernels and compares float64 state bit for bit, plus error
 * codes, over a sweep of synthetic TLEs:
 *
 *  - deep space (`method == 'd'`): sdp4Pair (sdp4.wasm's kernel) on records
 *    handed over through packDeepRecord/loadRecord exactly as TypeScript
 *    does, propagated in a shuffled time order with persistent integrator
 *    state, against sgp4() on a *fresh* post-init elsetrec for every sample.
 *    That pins the kernel and the claim that the resonance cache makes the
 *    answer independent of call history. Lanes are paired across different
 *    records and different times so mixed branches meet in one pass.
 *  - near earth (`method == 'n'`): sgp4NearEarthPair (sgp4.wasm's kernel)
 *    against sgp4(), guarding the tail it now shares with the SDP4 kernel.
 *
 * Exits non-zero on any difference.
 */

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

#include "../vallado/sgp4io.h"
#include "../vallado/sgp4unit.h"
#include "deep_space_kernel.hpp"
#include "deep_space_pack.hpp"
#include "near_earth_kernel.hpp"
#include "near_earth_soa.hpp"

namespace {

using sgp4wasm::StatePairOut;

constexpr gravconsttype kGrav = wgs72;

struct Tle {
  char l1[130];
  char l2[130];
};

/** Deterministic angle in [0, 360) from an integer seed. */
double hashDeg(unsigned seed) {
  seed ^= seed >> 16;
  seed *= 0x7feb352dU;
  seed ^= seed >> 15;
  seed *= 0x846ca68bU;
  seed ^= seed >> 16;
  return static_cast<double>(seed % 3600000U) / 10000.0;
}

/** Columns 54-61 of line 1: " 11371-3" means 0.11371e-3. */
void formatBstar(double b, char out[9]) {
  if (b == 0.0) {
    std::snprintf(out, 9, " 00000-0");
    return;
  }
  const double mag = std::fabs(b);
  int e = static_cast<int>(std::floor(std::log10(mag))) + 1;
  long mant = std::lround(mag / std::pow(10.0, e) * 1.0e5);
  if (mant >= 100000) {
    mant /= 10;
    e += 1;
  }
  std::snprintf(out, 9, "%c%05ld%c%d", b < 0.0 ? '-' : ' ', mant, e < 0 ? '-' : '+', e < 0 ? -e : e);
}

Tle makeTle(int satnum, double epochday, double bstar, double incl, double raan, double ecc,
            double argp, double ma, double n) {
  Tle t{};
  char bs[9];
  formatBstar(bstar, bs);
  std::snprintf(t.l1, sizeof(t.l1), "1 %05dU 24001A   24%012.8f  .00000000  00000-0 %s 0  9990",
                satnum, epochday, bs);
  const long e7 = std::lround(ecc * 1.0e7);
  std::snprintf(t.l2, sizeof(t.l2), "2 %05d %8.4f %8.4f %07ld %8.4f %8.4f %11.8f10000", satnum, incl,
                raan, e7 > 9999999 ? 9999999L : e7, argp, ma, n);
  return t;
}

bool parse(const Tle& tle, elsetrec& rec) {
  char l1[130];
  char l2[130];
  std::memcpy(l1, tle.l1, sizeof(l1));
  std::memcpy(l2, tle.l2, sizeof(l2));
  double startmfe = 0.0, stopmfe = 0.0, deltamin = 0.0;
  rec = elsetrec{};
  twoline2rv(l1, l2, 'c', 'e', 'i', kGrav, startmfe, stopmfe, deltamin, rec);
  return rec.error == 0;
}

/** Scalar reference: Vallado sgp4() on a copy of the post-init record. */
int scalar(const elsetrec& init, double t, double r[3], double v[3]) {
  elsetrec rec = init;
  r[0] = r[1] = r[2] = v[0] = v[1] = v[2] = 0.0;
  if (!sgp4(kGrav, rec, t, r, v)) {
    return rec.error != 0 ? rec.error : -1;
  }
  return 0;
}

bool sameBits(double a, double b) {
  std::uint64_t x, y;
  std::memcpy(&x, &a, 8);
  std::memcpy(&y, &b, 8);
  return x == y;
}

struct Tally {
  long samples = 0;
  long mismatches = 0;
  long errors[8] = {0, 0, 0, 0, 0, 0, 0, 0};

  void check(const char* what, int index, double t, int ref_err, const double r[3],
             const double v[3], const StatePairOut& o, int lane) {
    samples++;
    errors[ref_err >= 0 && ref_err < 8 ? ref_err : 7]++;
    bool same = ref_err == o.err[lane];
    if (same && ref_err == 0) {
      same = sameBits(r[0], o.rx[lane]) && sameBits(r[1], o.ry[lane]) &&
             sameBits(r[2], o.rz[lane]) && sameBits(v[0], o.vx[lane]) &&
             sameBits(v[1], o.vy[lane]) && sameBits(v[2], o.vz[lane]);
    }
    if (!same) {
      if (mismatches < 12) {
        std::printf("  MISMATCH %s #%d t=%.3f: err %d vs %d, r %.17g/%.17g\n", what, index, t,
                    ref_err, o.err[lane], r[0], o.rx[lane]);
      }
      mismatches++;
    }
  }

  void print(const char* what) const {
    std::printf("%s: %ld samples, %ld mismatches; Vallado error codes:", what, samples, mismatches);
    for (int k = 0; k < 8; k++) {
      if (errors[k] > 0) {
        std::printf(" [%d]=%ld", k, errors[k]);
      }
    }
    std::printf("\n");
  }
};

int runDeepSpace() {
  // Records spanning every deep-space branch: non-resonant (GPS, GTO, MEO),
  // 24 h resonance irez 1 (GEO, Tundra), 12 h resonance irez 2 (Molniya),
  // inclinations on both sides of dpper's 0.2 rad Lyddane switch, exactly
  // equatorial (perturbed inclination goes negative and is flipped), and
  // near-retrograde.
  const double ns[] = {0.95, 1.0027, 1.05, 1.5, 2.0056, 2.0061, 2.2, 3.5, 6.3};
  const double es[] = {0.0, 0.0002, 0.05, 0.3, 0.55, 0.72, 0.9, 0.985, 0.9995, 0.99999, 0.9999999};
  const double is[] = {0.0, 0.03, 5.0, 11.4, 12.0, 55.0, 63.4, 98.0, 150.0, 179.95};
  const double bs[] = {0.0, 1.0e-4, -2.0e-2, 2.0e-2};

  std::vector<elsetrec> recs;
  int satnum = 10000;
  unsigned seed = 1;
  for (const double n : ns) {
    for (const double e : es) {
      for (const double i : is) {
        for (const double b : bs) {
          const Tle tle = makeTle(satnum++, 356.25 + 0.01 * (seed % 50), b, i, hashDeg(seed),
                                  e, hashDeg(seed + 7), hashDeg(seed + 13), n);
          seed += 17;
          elsetrec rec;
          if (parse(tle, rec) && rec.method == 'd') {
            recs.push_back(rec);
          }
        }
      }
    }
  }
  int irez_count[3] = {0, 0, 0};
  for (const elsetrec& r : recs) {
    irez_count[r.irez]++;
  }
  std::printf("deep-space records: %zu (irez 0/1/2: %d/%d/%d)\n", recs.size(), irez_count[0],
              irez_count[1], irez_count[2]);

  // Handoff exactly as TypeScript does it: pack, then load into the SoA.
  const int count = static_cast<int>(recs.size());
  std::vector<double> handoff(sgp4wasm::kDeepHeaderDoubles +
                              static_cast<size_t>(count) * sgp4wasm::kDeepRecordDoubles);
  sgp4wasm::packDeepHeader(kGrav, count, handoff.data());
  for (int k = 0; k < count; k++) {
    sgp4wasm::packDeepRecord(recs[static_cast<size_t>(k)], k,
                             handoff.data() + sgp4wasm::kDeepHeaderDoubles +
                                 static_cast<size_t>(k) * sgp4wasm::kDeepRecordDoubles);
  }
  sgp4wasm::DeepSpaceSoa soa;
  soa.resize(static_cast<size_t>(count));
  for (int k = 0; k < count; k++) {
    if (!soa.loadRecord(static_cast<size_t>(k),
                        handoff.data() + sgp4wasm::kDeepHeaderDoubles +
                            static_cast<size_t>(k) * sgp4wasm::kDeepRecordDoubles)) {
      std::printf("  loadRecord refused record %d\n", k);
      return 1;
    }
  }
  const double* h = handoff.data();
  const sgp4wasm::GravCache gc = sgp4wasm::gravCacheFrom(h[4], h[5], h[6], h[7]);

  // -2 d .. +5 d in a shuffled order: forward runs reuse the integrator
  // cache, backward jumps and sign changes restart it.
  std::vector<double> times;
  for (int k = -96; k <= 240; k++) {
    times.push_back(k * 30.0 + 0.37 * (k % 7));
  }
  for (size_t k = times.size() - 1; k > 0; k--) {
    const size_t j = static_cast<size_t>(hashDeg(static_cast<unsigned>(k) * 31U) * 1000.0) % (k + 1);
    const double tmp = times[k];
    times[k] = times[j];
    times[j] = tmp;
  }
  times.push_back(0.0);

  Tally tally;
  const size_t nt = times.size();
  for (size_t ti = 0; ti < nt; ti++) {
    for (int k = 0; k < count; k++) {
      // Pair record k with record k+1 at a different time (or itself).
      const int k2 = (k + 1 < count && (ti + static_cast<size_t>(k)) % 3 != 0) ? k + 1 : k;
      const double ta = times[ti];
      const double tb = times[(ti + 1 + static_cast<size_t>(k) % 5) % nt];
      StatePairOut o;
      sgp4wasm::sdp4Pair(soa, static_cast<size_t>(k), static_cast<size_t>(k2), ta, tb, gc, o);
      double r[3], v[3];
      int err = scalar(recs[static_cast<size_t>(k)], ta, r, v);
      tally.check("sdp4 lane0", k, ta, err, r, v, o, 0);
      err = scalar(recs[static_cast<size_t>(k2)], tb, r, v);
      tally.check("sdp4 lane1", k2, tb, err, r, v, o, 1);
    }
  }
  tally.print("deep space (sdp4Pair vs sgp4)");
  return tally.mismatches == 0 ? 0 : 1;
}

int runNearEarth() {
  const double ns[] = {6.5, 8.0, 11.0, 12.8, 14.0, 15.06, 15.5, 16.2};
  const double es[] = {0.0, 0.0001, 0.01, 0.1, 0.3};
  const double is[] = {0.0, 28.5, 51.6, 53.0, 97.6, 140.0};
  const double bs[] = {0.0, 1.0e-4, 5.0e-4};

  std::vector<elsetrec> recs;
  int satnum = 50000;
  unsigned seed = 3;
  for (const double n : ns) {
    for (const double e : es) {
      for (const double i : is) {
        for (const double b : bs) {
          const Tle tle = makeTle(satnum++, 356.5, b, i, hashDeg(seed), e, hashDeg(seed + 5),
                                  hashDeg(seed + 11), n);
          seed += 13;
          elsetrec rec;
          if (parse(tle, rec) && rec.method == 'n') {
            recs.push_back(rec);
          }
        }
      }
    }
  }
  std::printf("near-earth records: %zu\n", recs.size());

  sgp4wasm::NearEarthSoa soa;
  soa.resize(recs.size());
  for (size_t k = 0; k < recs.size(); k++) {
    soa.copyFrom(k, recs[k]);
  }
  const sgp4wasm::GravCache gc = sgp4wasm::makeGravCache(kGrav);

  Tally tally;
  const int count = static_cast<int>(recs.size());
  for (int step = -48; step <= 144; step++) {
    const double ta = step * 30.0 + 0.13;
    const double tb = ta + 7.5;
    for (int k = 0; k < count; k++) {
      const int k2 = k + 1 < count ? k + 1 : k;
      StatePairOut o;
      sgp4wasm::sgp4NearEarthPair(soa, static_cast<size_t>(k), static_cast<size_t>(k2), ta, tb, gc, o);
      double r[3], v[3];
      int err = scalar(recs[static_cast<size_t>(k)], ta, r, v);
      tally.check("near lane0", k, ta, err, r, v, o, 0);
      err = scalar(recs[static_cast<size_t>(k2)], tb, r, v);
      tally.check("near lane1", k2, tb, err, r, v, o, 1);
    }
  }
  tally.print("near earth (sgp4NearEarthPair vs sgp4)");
  return tally.mismatches == 0 ? 0 : 1;
}

}  // namespace

int main() {
  const int deep = runDeepSpace();
  const int near = runNearEarth();
  if (deep != 0 || near != 0) {
    std::printf("FAIL: kernels differ from scalar Vallado\n");
    return 1;
  }
  std::printf("OK: both kernels are bit-identical to scalar Vallado sgp4()\n");
  return 0;
}
