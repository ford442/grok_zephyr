/**
 * Two-satellite `f64x2` lanes shared by the near-earth SGP4 kernel
 * (`near_earth_kernel.hpp`, in `sgp4.wasm`) and the deep-space SDP4 kernel
 * (`deep_space_kernel.hpp`, in `sdp4.wasm`).
 *
 * The bit-exactness rule is the same for both: `f64x2` add/sub/mul/div/sqrt are
 * IEEE-exact per lane, and every transcendental (`sin`, `cos`, `atan2`, `pow`,
 * `fmod`) is extracted and called scalar through libm, because WASM SIMD has
 * no vector transcendentals and a polynomial approximation would not
 * reproduce Vallado. Operation order follows `vallado/sgp4unit.cpp`
 * expression for expression, so each lane equals scalar `sgp4()` bit for bit.
 *
 * This header has no dependency on Vallado's sources, so the SDP4 module links
 * none of them: gravity constants arrive in the record handoff instead of from
 * `getgravconst()`.
 */
#pragma once

#include <cmath>
#include <cstddef>

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

namespace sgp4wasm {

/** Vallado's `pi` macro, spelled as a constant so it cannot collide with it. */
constexpr double kValladoPi = 3.14159265358979323846;
constexpr double kValladoTwoPi = 2.0 * kValladoPi;

/** Two f64 lanes: one `v128_t` under `-msimd128`, a plain pair otherwise. */
struct V2 {
#ifdef __wasm_simd128__
  v128_t v;
  static inline V2 make(double a, double b) { return V2{wasm_f64x2_make(a, b)}; }
  static inline V2 splat(double a) { return V2{wasm_f64x2_splat(a)}; }
  inline double lane0() const { return wasm_f64x2_extract_lane(v, 0); }
  inline double lane1() const { return wasm_f64x2_extract_lane(v, 1); }
#else
  double a, b;
  static inline V2 make(double x, double y) { return V2{x, y}; }
  static inline V2 splat(double x) { return V2{x, x}; }
  inline double lane0() const { return a; }
  inline double lane1() const { return b; }
#endif
};

#ifdef __wasm_simd128__
inline V2 operator+(V2 x, V2 y) { return V2{wasm_f64x2_add(x.v, y.v)}; }
inline V2 operator-(V2 x, V2 y) { return V2{wasm_f64x2_sub(x.v, y.v)}; }
inline V2 operator*(V2 x, V2 y) { return V2{wasm_f64x2_mul(x.v, y.v)}; }
inline V2 operator/(V2 x, V2 y) { return V2{wasm_f64x2_div(x.v, y.v)}; }
inline V2 operator-(V2 x) { return V2{wasm_f64x2_neg(x.v)}; }
inline V2 vsqrt(V2 x) { return V2{wasm_f64x2_sqrt(x.v)}; }
/** Lane-wise `cond ? x : y`, `cond` built from lane booleans. */
inline V2 vselect(bool c0, bool c1, V2 x, V2 y) {
  const v128_t mask = wasm_i64x2_make(c0 ? -1 : 0, c1 ? -1 : 0);
  return V2{wasm_v128_bitselect(x.v, y.v, mask)};
}
/** Load lanes from two (generally non-adjacent) SoA slots. */
inline V2 vload2(const double* p, size_t a, size_t b) { return V2::make(p[a], p[b]); }
#else
inline V2 operator+(V2 x, V2 y) { return V2{x.a + y.a, x.b + y.b}; }
inline V2 operator-(V2 x, V2 y) { return V2{x.a - y.a, x.b - y.b}; }
inline V2 operator*(V2 x, V2 y) { return V2{x.a * y.a, x.b * y.b}; }
inline V2 operator/(V2 x, V2 y) { return V2{x.a / y.a, x.b / y.b}; }
inline V2 operator-(V2 x) { return V2{-x.a, -x.b}; }
inline V2 vsqrt(V2 x) { return V2{std::sqrt(x.a), std::sqrt(x.b)}; }
inline V2 vselect(bool c0, bool c1, V2 x, V2 y) {
  return V2{c0 ? x.a : y.a, c1 ? x.b : y.b};
}
inline V2 vload2(const double* p, size_t a, size_t b) { return V2::make(p[a], p[b]); }
#endif

// Scalar libm per lane: WASM SIMD has no vector transcendentals, and going
// through libm keeps each lane bit-identical to Vallado's scalar result.
inline V2 vsin(V2 x) { return V2::make(std::sin(x.lane0()), std::sin(x.lane1())); }
inline V2 vcos(V2 x) { return V2::make(std::cos(x.lane0()), std::cos(x.lane1())); }
/**
 * Same-angle sin+cos in one reduction per lane. musl's `sincos` shares `sin`
 * and `cos`'s argument reduction and polynomials, so each lane is still bit
 * identical to Vallado's separate calls (the WASM oracle tests pin this).
 */
inline void vsincos(V2 x, V2& sn, V2& cs) {
  double s0, c0, s1, c1;
  sincos(x.lane0(), &s0, &c0);
  sincos(x.lane1(), &s1, &c1);
  sn = V2::make(s0, s1);
  cs = V2::make(c0, c1);
}
inline V2 vatan2(V2 y, V2 x) {
  return V2::make(std::atan2(y.lane0(), x.lane0()), std::atan2(y.lane1(), x.lane1()));
}
inline V2 vpow(V2 x, double e) {
  return V2::make(std::pow(x.lane0(), e), std::pow(x.lane1(), e));
}
inline V2 vfmod(V2 x, double m) {
  return V2::make(std::fmod(x.lane0(), m), std::fmod(x.lane1(), m));
}

/** `getgravconst` results, hoisted out of the per-satellite loop. */
struct GravCache {
  double xke, j2, j3oj2, radiusearthkm, vkmpersec, x2o3, twopi;
};

/** Build the cache from raw `getgravconst` outputs, deriving what `sgp4()` derives. */
inline GravCache gravCacheFrom(double radiusearthkm, double xke, double j2, double j3oj2) {
  GravCache gc;
  gc.xke = xke;
  gc.j2 = j2;
  gc.j3oj2 = j3oj2;
  gc.radiusearthkm = radiusearthkm;
  gc.vkmpersec = radiusearthkm * xke / 60.0;
  gc.x2o3 = 2.0 / 3.0;
  gc.twopi = kValladoTwoPi;
  return gc;
}

/** Two lanes of TEME state (km, km/s) plus Vallado error codes (0 = ok). */
struct StatePairOut {
  double rx[2], ry[2], rz[2], vx[2], vy[2], vz[2];
  int err[2];
};

/**
 * Everything `sgp4()` has in hand when it reaches "long period periodics".
 * Near-earth passes the secular values and its SoA coefficients; deep space
 * passes the lunar-solar-perturbed values and the coefficients `sgp4()`
 * recomputes from `xincp` on every call.
 */
struct TailIn {
  V2 am, nm, ep, xincp, argpp, nodep, mp, sinip, cosip;
  V2 aycof, xlcof, con41, x1mth2, x7thm1;
};

/** Per-lane outcome of the tail: Vallado's pl < 0 test and the decay radius. */
struct TailStatus {
  bool bad_pl[2];
  double mrt[2];
};

/**
 * Long-period periodics, Kepler's equation, short-period periodics and the
 * TEME state: the part of `sgp4()` both branches share. Writes `out` state
 * lanes (not `out.err`, which each kernel resolves in Vallado's order).
 */
inline TailStatus sgp4TailPair(const TailIn& in, const GravCache& gc, StatePairOut& out) {
  const V2 one = V2::splat(1.0);
  const V2 xke = V2::splat(gc.xke);
  const V2 am = in.am;
  const V2 ep = in.ep;
  const V2 nodep = in.nodep;

  /* -------------------- long period periodics ------------------ */
  V2 sinargpp, cosargpp;
  vsincos(in.argpp, sinargpp, cosargpp);
  const V2 axnl = ep * cosargpp;
  V2 temp = one / (am * (one - ep * ep));
  const V2 aynl = ep * sinargpp + temp * in.aycof;
  const V2 xl = in.mp + in.argpp + nodep + temp * in.xlcof * axnl;

  /* --------------------- solve kepler's equation --------------- */
  const V2 u = vfmod(xl - nodep, gc.twopi);
  V2 eo1 = u;
  V2 sineo1 = V2::splat(0.0);
  V2 coseo1 = V2::splat(0.0);
  bool live0 = true;
  bool live1 = true;
  for (int ktr = 1; ktr <= 10 && (live0 || live1); ktr++) {
    // Frozen lanes keep the sin/cos of the iteration that converged them —
    // where Vallado's scalar while-loop leaves sineo1/coseo1 — and are not
    // recomputed, so the pair costs the same transcendentals as two scalar
    // runs rather than 2 x max(iterations).
    double s0 = sineo1.lane0();
    double c0 = coseo1.lane0();
    double s1 = sineo1.lane1();
    double c1 = coseo1.lane1();
    if (live0) {
      sincos(eo1.lane0(), &s0, &c0);
    }
    if (live1) {
      sincos(eo1.lane1(), &s1, &c1);
    }
    // A frozen lane carries its previous sin/cos forward, so these are already
    // the values Vallado's loop would have left behind; no select needed.
    const V2 sn = V2::make(s0, s1);
    const V2 cs = V2::make(c0, c1);
    V2 tem5 = one - cs * axnl - sn * aynl;
    tem5 = (u - aynl * cs + axnl * sn - eo1) / tem5;
    // sgp4fix for kepler iteration: limit the correction
    const double d0 = tem5.lane0();
    const double d1 = tem5.lane1();
    tem5 = V2::make(
        std::fabs(d0) >= 0.95 ? (d0 > 0.0 ? 0.95 : -0.95) : d0,
        std::fabs(d1) >= 0.95 ? (d1 > 0.0 ? 0.95 : -0.95) : d1);
    sineo1 = sn;
    coseo1 = cs;
    eo1 = vselect(live0, live1, eo1 + tem5, eo1);
    live0 = live0 && std::fabs(tem5.lane0()) >= 1.0e-12;
    live1 = live1 && std::fabs(tem5.lane1()) >= 1.0e-12;
  }

  /* ------------- short period preliminary quantities ----------- */
  const V2 ecose = axnl * coseo1 + aynl * sineo1;
  const V2 esine = axnl * sineo1 - aynl * coseo1;
  const V2 el2 = axnl * axnl + aynl * aynl;
  const V2 pl = am * (one - el2);
  TailStatus status;
  status.bad_pl[0] = pl.lane0() < 0.0;
  status.bad_pl[1] = pl.lane1() < 0.0;

  const V2 rl = am * (one - ecose);
  const V2 rdotl = vsqrt(am) * esine / rl;
  const V2 rvdotl = vsqrt(pl) / rl;
  const V2 betal = vsqrt(one - el2);
  temp = esine / (one + betal);
  const V2 arl = am / rl;
  const V2 sinu = arl * (sineo1 - aynl - axnl * temp);
  const V2 cosu = arl * (coseo1 - axnl + aynl * temp);
  V2 su = vatan2(sinu, cosu);
  const V2 sin2u = (cosu + cosu) * sinu;
  const V2 cos2u = one - V2::splat(2.0) * sinu * sinu;
  temp = one / pl;
  const V2 temp1 = V2::splat(0.5 * gc.j2) * temp;
  const V2 temp2 = temp1 * temp;

  /* -------------- update for short period periodics ------------ */
  const V2 cosip = in.cosip;
  const V2 x1mth2 = in.x1mth2;
  const V2 con41 = in.con41;
  const V2 mrt = rl * (one - V2::splat(1.5) * temp2 * betal * con41) +
                 V2::splat(0.5) * temp1 * x1mth2 * cos2u;
  su = su - V2::splat(0.25) * temp2 * in.x7thm1 * sin2u;
  const V2 xnode = nodep + V2::splat(1.5) * temp2 * cosip * sin2u;
  const V2 xinc = in.xincp + V2::splat(1.5) * temp2 * cosip * in.sinip * cos2u;
  const V2 mvt = rdotl - in.nm * temp1 * x1mth2 * sin2u / xke;
  const V2 rvdot = rvdotl + in.nm * temp1 * (x1mth2 * cos2u + V2::splat(1.5) * con41) / xke;

  /* --------------------- orientation vectors ------------------- */
  V2 sinsu, cossu, snod, cnod, sini, cosi;
  vsincos(su, sinsu, cossu);
  vsincos(xnode, snod, cnod);
  vsincos(xinc, sini, cosi);
  const V2 xmx = -snod * cosi;
  const V2 xmy = cnod * cosi;
  const V2 ux = xmx * sinsu + cnod * cossu;
  const V2 uy = xmy * sinsu + snod * cossu;
  const V2 uz = sini * sinsu;
  const V2 vx = xmx * cossu - cnod * sinsu;
  const V2 vy = xmy * cossu - snod * sinsu;
  const V2 vz = sini * cossu;

  /* --------- position and velocity (in km and km/sec) ---------- */
  const V2 re = V2::splat(gc.radiusearthkm);
  const V2 vk = V2::splat(gc.vkmpersec);
  const V2 rx = mrt * ux * re;
  const V2 ry = mrt * uy * re;
  const V2 rz = mrt * uz * re;
  const V2 vxo = (mvt * ux + rvdot * vx) * vk;
  const V2 vyo = (mvt * uy + rvdot * vy) * vk;
  const V2 vzo = (mvt * uz + rvdot * vz) * vk;

  out.rx[0] = rx.lane0();
  out.rx[1] = rx.lane1();
  out.ry[0] = ry.lane0();
  out.ry[1] = ry.lane1();
  out.rz[0] = rz.lane0();
  out.rz[1] = rz.lane1();
  out.vx[0] = vxo.lane0();
  out.vx[1] = vxo.lane1();
  out.vy[0] = vyo.lane0();
  out.vy[1] = vyo.lane1();
  out.vz[0] = vzo.lane0();
  out.vz[1] = vzo.lane1();
  status.mrt[0] = mrt.lane0();
  status.mrt[1] = mrt.lane1();
  return status;
}

}  // namespace sgp4wasm
