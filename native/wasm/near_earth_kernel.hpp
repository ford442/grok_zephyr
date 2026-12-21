/**
 * Deep-space-free `sgp4()` equivalent over `NearEarthSoa`, two satellites per
 * pass on WASM SIMD `f64x2` lanes.
 *
 * Scope: Vallado's `method == 'n'` branch only — secular gravity + drag
 * (including the non-simple d2–d4 / t3–t5 terms), J3 long-period and J2
 * short-period periodics. Records with `method == 'd'` are not handled here:
 * `deep_space_kernel.hpp` (public/sdp4.wasm) runs them once TypeScript has
 * attached that module, and `sgp4_wasm.cpp` routes them to scalar Vallado
 * `sgp4()` until then. Scalar `sgp4()` stays the accuracy oracle for both
 * kernels (native/test/kernel_oracle.cpp). The shared tail — long-period
 * periodics through the state vector — is `sgp4TailPair` in sgp4_lanes.hpp.
 *
 * `vallado/sgp4unit.cpp` is untouched. This is a transcription of its
 * near-earth path with the operation order preserved lane-for-lane, so a lane
 * reproduces scalar `sgp4()` bit for bit: `f64x2` add/mul/div/sqrt are
 * IEEE-exact per lane, and `sin`/`cos`/`atan2`/`pow`/`fmod` are extracted and
 * called scalar (WASM SIMD has no vector transcendentals). The win is the
 * halved loop trip count over the pure algebra, one `getgravconst()` per batch
 * instead of per satellite, and touching ~30 SoA doubles per satellite instead
 * of striding a ~1 KB `elsetrec`.
 */
#pragma once

#include <cmath>
#include <cstddef>

#include "near_earth_soa.hpp"
#include "sgp4_lanes.hpp"

namespace sgp4wasm {

/** Floats per physics mode-3 GPU slot (`SGP4_GPU_FLOATS_PER_SLOT` in TypeScript). */
constexpr int kGpuSlotFloats = 12;

/** Wrap an angle to [0, 2pi) for the float32 GPU slot. */
inline double wrapTwoPi(double x) {
  const double twopi = 2.0 * pi;
  const double r = std::fmod(x, twopi);
  return r < 0.0 ? r + twopi : r;
}

/** `getgravconst` once per batch (the SDP4 module gets these in its handoff). */
inline GravCache makeGravCache(gravconsttype whichconst) {
  double tumin, mu, radiusearthkm, xke, j2, j3, j4, j3oj2;
  getgravconst(whichconst, tumin, mu, radiusearthkm, xke, j2, j3, j4, j3oj2);
  return gravCacheFrom(radiusearthkm, xke, j2, j3oj2);
}

/** Kept for the call sites in sgp4_wasm.cpp; both kernels write this struct. */
using NearEarthPairOut = StatePairOut;

/**
 * Propagate near-earth SoA records `a` and `b` to `ta` / `tb` minutes past
 * their own epochs. Pass `a == b` for an odd tail; lane 1 is then redundant.
 *
 * Both lanes run to completion — Vallado's early `return false` becomes an
 * error code resolved per lane at the end, in his order (2, 1, 4, 6). A lane
 * that errors has already produced NaN/garbage state, which the caller drops.
 */
inline void sgp4NearEarthPair(
    const NearEarthSoa& s,
    size_t a,
    size_t b,
    double ta,
    double tb,
    const GravCache& gc,
    NearEarthPairOut& out) {
  const V2 one = V2::splat(1.0);
  const V2 t = V2::make(ta, tb);

  /* ------- update for secular gravity and atmospheric drag ----- */
  const V2 xmdf = vload2(s.mo.data(), a, b) + vload2(s.mdot.data(), a, b) * t;
  const V2 argpdf = vload2(s.argpo.data(), a, b) + vload2(s.argpdot.data(), a, b) * t;
  const V2 nodedf = vload2(s.nodeo.data(), a, b) + vload2(s.nodedot.data(), a, b) * t;
  const V2 t2 = t * t;
  const V2 nodem = nodedf + vload2(s.nodecf.data(), a, b) * t2;
  const V2 bstar = vload2(s.bstar.data(), a, b);
  V2 argpm = argpdf;
  V2 mm = xmdf;
  V2 tempa = one - vload2(s.cc1.data(), a, b) * t;
  V2 tempe = bstar * vload2(s.cc4.data(), a, b) * t;
  V2 templ = vload2(s.t2cof.data(), a, b) * t2;

  const bool ns0 = s.isimp[a] != 1;
  const bool ns1 = s.isimp[b] != 1;
  if (ns0 || ns1) {
    const V2 delomg = vload2(s.omgcof.data(), a, b) * t;
    const V2 delm =
        vload2(s.xmcof.data(), a, b) *
        (vpow(one + vload2(s.eta.data(), a, b) * vcos(xmdf), 3.0) - vload2(s.delmo.data(), a, b));
    const V2 temp = delomg + delm;
    const V2 mm_ns = xmdf + temp;
    const V2 t3 = t2 * t;
    const V2 t4 = t3 * t;
    mm = vselect(ns0, ns1, mm_ns, mm);
    argpm = vselect(ns0, ns1, argpdf - temp, argpm);
    tempa = vselect(
        ns0,
        ns1,
        tempa - vload2(s.d2.data(), a, b) * t2 - vload2(s.d3.data(), a, b) * t3 -
            vload2(s.d4.data(), a, b) * t4,
        tempa);
    tempe = vselect(
        ns0,
        ns1,
        tempe + bstar * vload2(s.cc5.data(), a, b) * (vsin(mm_ns) - vload2(s.sinmao.data(), a, b)),
        tempe);
    templ = vselect(
        ns0,
        ns1,
        templ + vload2(s.t3cof.data(), a, b) * t3 +
            t4 * (vload2(s.t4cof.data(), a, b) + t * vload2(s.t5cof.data(), a, b)),
        templ);
  }

  // Near-earth: no dspace(), so nm stays satrec.no (> 0 after sgp4init).
  const V2 no = vload2(s.no.data(), a, b);
  const V2 inclm = vload2(s.inclo.data(), a, b);
  const V2 xke = V2::splat(gc.xke);
  const V2 am = vpow(xke / no, gc.x2o3) * tempa * tempa;
  const V2 nm = xke / vpow(am, 1.5);
  V2 em = vload2(s.ecco.data(), a, b) - tempe;

  const bool bad_e0 = em.lane0() >= 1.0 || em.lane0() < -0.001;
  const bool bad_e1 = em.lane1() >= 1.0 || em.lane1() < -0.001;
  // sgp4fix fix tolerance to avoid a divide by zero
  em = vselect(em.lane0() < 1.0e-6, em.lane1() < 1.0e-6, V2::splat(1.0e-6), em);

  mm = mm + no * templ;
  const V2 xlm = vfmod(mm + argpm + nodem, gc.twopi);
  const V2 nodep = vfmod(nodem, gc.twopi);
  const V2 argpp = vfmod(argpm, gc.twopi);
  const V2 mp = vfmod(xlm - argpp - nodep, gc.twopi);

  V2 sinip, cosip;
  vsincos(inclm, sinip, cosip);

  // No dpper(): ep/xincp/argpp/nodep/mp are the secular values unchanged, and
  // the J3/J2 coefficients are the ones sgp4init stored.
  TailIn in;
  in.am = am;
  in.nm = nm;
  in.ep = em;
  in.xincp = inclm;
  in.argpp = argpp;
  in.nodep = nodep;
  in.mp = mp;
  in.sinip = sinip;
  in.cosip = cosip;
  in.aycof = vload2(s.aycof.data(), a, b);
  in.xlcof = vload2(s.xlcof.data(), a, b);
  in.con41 = vload2(s.con41.data(), a, b);
  in.x1mth2 = vload2(s.x1mth2.data(), a, b);
  in.x7thm1 = vload2(s.x7thm1.data(), a, b);
  const TailStatus st = sgp4TailPair(in, gc, out);

  // Vallado's error order: eccentricity (1), semi-latus rectum (4), decay (6).
  out.err[0] = bad_e0 ? 1 : (st.bad_pl[0] ? 4 : (st.mrt[0] < 1.0 ? 6 : 0));
  out.err[1] = bad_e1 ? 1 : (st.bad_pl[1] ? 4 : (st.mrt[1] < 1.0 ? 6 : 0));
}

}  // namespace sgp4wasm
