/**
 * Vallado's `method == 'd'` (SDP4) branch of `sgp4()` over a SoA, two records
 * per pass on WASM SIMD `f64x2` lanes. This is what `sdp4.wasm` runs; the
 * catalog module (`sgp4.wasm`) keeps scalar Vallado `sgp4()` on `elsetrec` as
 * the fallback and the bit-exact oracle.
 *
 * Scope: secular gravity + drag with `isimp == 1` (sgp4init forces it for every
 * deep-space record), `dspace()` lunar-solar secular rates and the 12 h / 24 h
 * resonance integrator, `dpper()` lunar-solar periodics with both Lyddane
 * branches, then the long-period / Kepler / short-period tail shared with the
 * near-earth kernel (`sgp4_lanes.hpp`).
 *
 * `vallado/sgp4unit.cpp` is untouched; this is a transcription with Vallado's
 * operation order preserved expression for expression, so each lane equals
 * scalar `sgp4()` bit for bit:
 *  - the straight-line algebra runs on `f64x2` (IEEE-exact per lane);
 *  - every transcendental is scalar libm per lane, same-angle sin+cos pairs
 *    through `sincos` (shared reduction, identical to the separate calls);
 *  - the data-dependent parts — the resonance integrator, whose step count
 *    depends on each record's cached `atime`, and the Lyddane branch, taken
 *    per lane on the perturbed inclination — run as scalar code per lane.
 *
 * Differences from `sgp4()` that cannot change a bit: `getgravconst()` is
 * hoisted to once per batch, and values Vallado computes but the deep-space
 * path never reads (`sinim`/`cosim` before `dpper`, `emsq`, `theta` for
 * non-resonant records) are not computed. When `dpper` leaves the inclination
 * non-negative, `sin`/`cos(xincp)` are `dpper`'s own `sin`/`cos(inclp)` of the
 * same double, so they are reused instead of recomputed.
 *
 * Like `elsetrec`, the SoA carries the resonance integrator state (`atime`,
 * `xli`, `xni`) and updates it in place. The integrator only ever advances in
 * whole 720-minute steps from epoch and restarts when time runs backwards, so
 * the state at a given `atime` is the same however it was reached, and the
 * result for a given `tsince` does not depend on call history.
 */
#pragma once

#include <cmath>
#include <cstddef>
#include <vector>

#include "deep_space_record.hpp"
#include "sgp4_lanes.hpp"

namespace sgp4wasm {

/**
 * Deep-space records, column-major: field `c` of record `i` is
 * `cols[c * n + i]`, so a field is one contiguous run (what `vload2` and the
 * tsince pass read) and loading a handoff is a transpose. The integrator state
 * columns (`dc::atime`, `dc::xli`, `dc::xni`) are written by propagation.
 */
struct DeepSpaceSoa {
  size_t n = 0;
  std::vector<int> catalog_index;
  std::vector<int> irez;
  std::vector<char> opsmode;
  std::vector<double> cols;

  size_t size() const { return n; }
  double* col(int c) { return cols.data() + static_cast<size_t>(c) * n; }
  const double* col(int c) const { return cols.data() + static_cast<size_t>(c) * n; }
  double& at(int c, size_t i) { return cols[static_cast<size_t>(c) * n + i]; }

  void clear() {
    n = 0;
    catalog_index.clear();
    irez.clear();
    opsmode.clear();
    cols.clear();
  }

  void resize(size_t count) {
    n = count;
    catalog_index.resize(count);
    irez.resize(count);
    opsmode.resize(count);
    cols.resize(count * static_cast<size_t>(dc::kCount));
  }

  /**
   * Copy one handoff record into slot `i`. Returns false when the record is
   * outside what this kernel implements (anything but `isimp == 1`, or an
   * unknown resonance class), so the loader can refuse the whole catalog and
   * leave the scalar Vallado path in charge.
   */
  bool loadRecord(size_t i, const double* rec) {
    const double isimp = rec[kDeepLeadIsimp];
    const double rz = rec[kDeepLeadIrez];
    if (isimp != 1.0 || !(rz == 0.0 || rz == 1.0 || rz == 2.0)) {
      return false;
    }
    catalog_index[i] = static_cast<int>(rec[kDeepLeadCatalogIndex]);
    irez[i] = static_cast<int>(rz);
    opsmode[i] = static_cast<char>(static_cast<int>(rec[kDeepLeadOpsmode]));
    for (int c = 0; c < dc::kCount; c++) {
      at(c, i) = rec[kDeepLeadCount + c];
    }
    return true;
  }
};

/**
 * dspace()'s resonance block (`irez != 0`) for one record, scalar. Reads and
 * advances the record's integrator state like `satrec.atime/xli/xni`, and
 * overwrites `mm` / `nm` exactly where dspace() does. `nodem` / `argpm` are the
 * values after dspace()'s secular lunar-solar update.
 */
inline void dspaceResonance(
    DeepSpaceSoa& s,
    size_t i,
    double t,
    double nodem,
    double argpm,
    double& mm,
    double& nm) {
  const int irez = s.irez[i];
  if (irez == 0) {
    return;
  }

  const double fasx2 = 0.13130908;
  const double fasx4 = 2.8843198;
  const double fasx6 = 0.37448087;
  const double g22 = 5.7686396;
  const double g32 = 0.95240898;
  const double g44 = 1.8014998;
  const double g52 = 1.0508330;
  const double g54 = 4.4108898;
  const double rptim = 4.37526908801129966e-3;  // 7.29211514668855e-5 rad/sec
  const double stepp = 720.0;
  const double stepn = -720.0;
  const double step2 = 259200.0;

  const double no = s.at(dc::no, i);
  const double theta = std::fmod(s.at(dc::gsto, i) + t * rptim, kValladoTwoPi);

  double atime = s.at(dc::atime, i);
  double xli = s.at(dc::xli, i);
  double xni = s.at(dc::xni, i);
  // sgp4fix streamline check: restart from epoch unless t continues the cache.
  if ((atime == 0.0) || (t * atime <= 0.0) || (std::fabs(t) < std::fabs(atime))) {
    atime = 0.0;
    xni = no;
    xli = s.at(dc::xlamo, i);
  }
  const double delt = t > 0.0 ? stepp : stepn;

  double xndt = 0.0;
  double xldot = 0.0;
  double xnddt = 0.0;
  double ft = 0.0;
  for (;;) {
    /* ------------------- dot terms calculated ------------- */
    if (irez != 2) {
      /* ----------- near - synchronous resonance terms ------- */
      const double del1 = s.at(dc::del1, i);
      const double del2 = s.at(dc::del2, i);
      const double del3 = s.at(dc::del3, i);
      double s1, c1, s2, c2, s3, c3;
      sincos(xli - fasx2, &s1, &c1);
      sincos(2.0 * (xli - fasx4), &s2, &c2);
      sincos(3.0 * (xli - fasx6), &s3, &c3);
      xndt = del1 * s1 + del2 * s2 + del3 * s3;
      xldot = xni + s.at(dc::xfact, i);
      xnddt = del1 * c1 + 2.0 * del2 * c2 + 3.0 * del3 * c3;
      xnddt = xnddt * xldot;
    } else {
      /* --------- near - half-day resonance terms -------- */
      const double xomi = s.at(dc::argpo, i) + s.at(dc::argpdot, i) * atime;
      const double x2omi = xomi + xomi;
      const double x2li = xli + xli;
      double sn1, cs1, sn2, cs2, sn3, cs3, sn4, cs4, sn5, cs5;
      double sn6, cs6, sn7, cs7, sn8, cs8, sn9, cs9, sn10, cs10;
      sincos(x2omi + xli - g22, &sn1, &cs1);
      sincos(xli - g22, &sn2, &cs2);
      sincos(xomi + xli - g32, &sn3, &cs3);
      sincos(-xomi + xli - g32, &sn4, &cs4);
      sincos(x2omi + x2li - g44, &sn5, &cs5);
      sincos(x2li - g44, &sn6, &cs6);
      sincos(xomi + xli - g52, &sn7, &cs7);
      sincos(-xomi + xli - g52, &sn8, &cs8);
      sincos(xomi + x2li - g54, &sn9, &cs9);
      sincos(-xomi + x2li - g54, &sn10, &cs10);
      const double d2201 = s.at(dc::d2201, i);
      const double d2211 = s.at(dc::d2211, i);
      const double d3210 = s.at(dc::d3210, i);
      const double d3222 = s.at(dc::d3222, i);
      const double d4410 = s.at(dc::d4410, i);
      const double d4422 = s.at(dc::d4422, i);
      const double d5220 = s.at(dc::d5220, i);
      const double d5232 = s.at(dc::d5232, i);
      const double d5421 = s.at(dc::d5421, i);
      const double d5433 = s.at(dc::d5433, i);
      xndt = d2201 * sn1 + d2211 * sn2 + d3210 * sn3 + d3222 * sn4 + d4410 * sn5 +
             d4422 * sn6 + d5220 * sn7 + d5232 * sn8 + d5421 * sn9 + d5433 * sn10;
      xldot = xni + s.at(dc::xfact, i);
      // Vallado's cosine sum is ordered differently from the sine sum (the
      // 2x-argument terms are grouped under one factor of 2); kept as is.
      xnddt = d2201 * cs1 + d2211 * cs2 + d3210 * cs3 + d3222 * cs4 + d5220 * cs7 +
              d5232 * cs8 +
              2.0 * (d4410 * cs5 + d4422 * cs6 + d5421 * cs9 + d5433 * cs10);
      xnddt = xnddt * xldot;
    }

    /* ----------------------- integrator ------------------- */
    if (std::fabs(t - atime) >= stepp) {
      xli = xli + xldot * delt + xndt * step2;
      xni = xni + xndt * delt + xnddt * step2;
      atime = atime + delt;
    } else {
      ft = t - atime;
      break;
    }
  }

  s.at(dc::atime, i) = atime;
  s.at(dc::xli, i) = xli;
  s.at(dc::xni, i) = xni;

  nm = xni + xndt * ft + xnddt * ft * ft * 0.5;
  const double xl = xli + xldot * ft + xndt * ft * ft * 0.5;
  double dndt;
  if (irez != 1) {
    mm = xl - 2.0 * nodem + 2.0 * theta;
    dndt = nm - no;
  } else {
    mm = xl - nodem - argpm + theta;
    dndt = nm - no;
  }
  nm = no + dndt;
}

/**
 * dpper()'s Lyddane branch (`inclp < 0.2`) for one lane, scalar: the node is
 * rebuilt from its direction cosines with atan2 and the argument of perigee
 * from the mean longitude.
 */
inline void dpperLyddane(
    char opsmode,
    double sinip,
    double cosip,
    double pinc,
    double pl,
    double pgh,
    double ph,
    double& nodep,
    double& argpp,
    double& mp) {
  const double twopi = kValladoTwoPi;
  double sinop, cosop;
  sincos(nodep, &sinop, &cosop);
  double alfdp = sinip * sinop;
  double betdp = sinip * cosop;
  const double dalf = ph * cosop + pinc * cosip * sinop;
  const double dbet = -ph * sinop + pinc * cosip * cosop;
  alfdp = alfdp + dalf;
  betdp = betdp + dbet;
  nodep = std::fmod(nodep, twopi);
  //  sgp4fix for afspc written intrinsic functions
  if ((nodep < 0.0) && (opsmode == 'a')) {
    nodep = nodep + twopi;
  }
  double xls = mp + argpp + cosip * nodep;
  const double dls = pl + pgh - pinc * nodep * sinip;
  xls = xls + dls;
  const double xnoh = nodep;
  nodep = std::atan2(alfdp, betdp);
  //  sgp4fix for afspc written intrinsic functions
  if ((nodep < 0.0) && (opsmode == 'a')) {
    nodep = nodep + twopi;
  }
  if (std::fabs(xnoh - nodep) > kValladoPi) {
    if (nodep < xnoh) {
      nodep = nodep + twopi;
    } else {
      nodep = nodep - twopi;
    }
  }
  mp = mp + pl;
  argpp = xls - mp - cosip * nodep;
}

/**
 * Propagate deep-space SoA records `a` and `b` to `ta` / `tb` minutes past
 * their own epochs. `a == b` is allowed (odd tail, or two epochs of one
 * record): the lanes then share integrator state, which is safe because the
 * result is independent of call history.
 *
 * Both lanes run to completion. Vallado's early `return false` becomes an
 * error code resolved per lane at the end, in his order: mean motion (2),
 * eccentricity (1), perturbed eccentricity (3), semi-latus rectum (4),
 * decay (6). An errored lane's state is garbage, which the caller drops.
 */
inline void sdp4Pair(
    DeepSpaceSoa& s,
    size_t a,
    size_t b,
    double ta,
    double tb,
    const GravCache& gc,
    StatePairOut& out) {
  const V2 one = V2::splat(1.0);
  const V2 t = V2::make(ta, tb);

  /* ------- update for secular gravity and atmospheric drag ----- */
  // isimp == 1 for every deep-space record, so this is the whole update.
  const V2 xmdf = vload2(s.col(dc::mo), a, b) + vload2(s.col(dc::mdot), a, b) * t;
  const V2 argpdf = vload2(s.col(dc::argpo), a, b) + vload2(s.col(dc::argpdot), a, b) * t;
  const V2 nodedf = vload2(s.col(dc::nodeo), a, b) + vload2(s.col(dc::nodedot), a, b) * t;
  V2 argpm = argpdf;
  V2 mm = xmdf;
  const V2 t2 = t * t;
  V2 nodem = nodedf + vload2(s.col(dc::nodecf), a, b) * t2;
  const V2 tempa = one - vload2(s.col(dc::cc1), a, b) * t;
  const V2 tempe = vload2(s.col(dc::bstar), a, b) * vload2(s.col(dc::cc4), a, b) * t;
  const V2 templ = vload2(s.col(dc::t2cof), a, b) * t2;

  const V2 no = vload2(s.col(dc::no), a, b);
  V2 em = vload2(s.col(dc::ecco), a, b);
  V2 inclm = vload2(s.col(dc::inclo), a, b);

  /* ------------------------- dspace ---------------------------- */
  // tc == t. Secular lunar-solar rates on both lanes, then the resonance
  // integrator per lane (its step count is data dependent).
  em = em + vload2(s.col(dc::dedt), a, b) * t;
  inclm = inclm + vload2(s.col(dc::didt), a, b) * t;
  argpm = argpm + vload2(s.col(dc::domdt), a, b) * t;
  nodem = nodem + vload2(s.col(dc::dnodt), a, b) * t;
  mm = mm + vload2(s.col(dc::dmdt), a, b) * t;

  double nm0 = no.lane0();
  double nm1 = no.lane1();
  double mm0 = mm.lane0();
  double mm1 = mm.lane1();
  dspaceResonance(s, a, ta, nodem.lane0(), argpm.lane0(), mm0, nm0);
  dspaceResonance(s, b, tb, nodem.lane1(), argpm.lane1(), mm1, nm1);
  V2 nm = V2::make(nm0, nm1);
  mm = V2::make(mm0, mm1);

  const bool bad_nm0 = nm0 <= 0.0;
  const bool bad_nm1 = nm1 <= 0.0;

  const V2 xke = V2::splat(gc.xke);
  const V2 am = vpow(xke / nm, gc.x2o3) * tempa * tempa;
  nm = xke / vpow(am, 1.5);
  em = em - tempe;

  const bool bad_e0 = em.lane0() >= 1.0 || em.lane0() < -0.001;
  const bool bad_e1 = em.lane1() >= 1.0 || em.lane1() < -0.001;
  // sgp4fix fix tolerance to avoid a divide by zero
  em = vselect(em.lane0() < 1.0e-6, em.lane1() < 1.0e-6, V2::splat(1.0e-6), em);

  mm = mm + no * templ;
  V2 xlm = mm + argpm + nodem;
  nodem = vfmod(nodem, gc.twopi);
  argpm = vfmod(argpm, gc.twopi);
  xlm = vfmod(xlm, gc.twopi);
  mm = vfmod(xlm - argpm - nodem, gc.twopi);

  /* -------------------- add lunar-solar periodics -------------- */
  // dpper(..., init = 'n', ...): ep/inclp/nodep/argpp/mp start at the means.
  V2 ep = em;
  V2 xincp = inclm;
  V2 argpp = argpm;
  V2 nodep = nodem;
  V2 mp = mm;
  {
    const double zns = 1.19459e-5;
    const double zes = 0.01675;
    const double znl = 1.5835218e-4;
    const double zel = 0.05490;

    /* --------------- calculate time varying periodics ----------- */
    V2 zm = vload2(s.col(dc::zmos), a, b) + V2::splat(zns) * t;
    V2 zf = zm + V2::splat(2.0 * zes) * vsin(zm);
    V2 sinzf, coszf;
    vsincos(zf, sinzf, coszf);
    V2 f2 = V2::splat(0.5) * sinzf * sinzf - V2::splat(0.25);
    V2 f3 = V2::splat(-0.5) * sinzf * coszf;
    const V2 ses = vload2(s.col(dc::se2), a, b) * f2 + vload2(s.col(dc::se3), a, b) * f3;
    const V2 sis = vload2(s.col(dc::si2), a, b) * f2 + vload2(s.col(dc::si3), a, b) * f3;
    const V2 sls = vload2(s.col(dc::sl2), a, b) * f2 + vload2(s.col(dc::sl3), a, b) * f3 +
                   vload2(s.col(dc::sl4), a, b) * sinzf;
    const V2 sghs = vload2(s.col(dc::sgh2), a, b) * f2 + vload2(s.col(dc::sgh3), a, b) * f3 +
                    vload2(s.col(dc::sgh4), a, b) * sinzf;
    const V2 shs = vload2(s.col(dc::sh2), a, b) * f2 + vload2(s.col(dc::sh3), a, b) * f3;
    zm = vload2(s.col(dc::zmol), a, b) + V2::splat(znl) * t;
    zf = zm + V2::splat(2.0 * zel) * vsin(zm);
    vsincos(zf, sinzf, coszf);
    f2 = V2::splat(0.5) * sinzf * sinzf - V2::splat(0.25);
    f3 = V2::splat(-0.5) * sinzf * coszf;
    const V2 sel = vload2(s.col(dc::ee2), a, b) * f2 + vload2(s.col(dc::e3), a, b) * f3;
    const V2 sil = vload2(s.col(dc::xi2), a, b) * f2 + vload2(s.col(dc::xi3), a, b) * f3;
    const V2 sll = vload2(s.col(dc::xl2), a, b) * f2 + vload2(s.col(dc::xl3), a, b) * f3 +
                   vload2(s.col(dc::xl4), a, b) * sinzf;
    const V2 sghl = vload2(s.col(dc::xgh2), a, b) * f2 + vload2(s.col(dc::xgh3), a, b) * f3 +
                    vload2(s.col(dc::xgh4), a, b) * sinzf;
    const V2 shll = vload2(s.col(dc::xh2), a, b) * f2 + vload2(s.col(dc::xh3), a, b) * f3;
    V2 pe = ses + sel;
    V2 pinc = sis + sil;
    V2 pl = sls + sll;
    V2 pgh = sghs + sghl;
    V2 ph = shs + shll;

    pe = pe - vload2(s.col(dc::peo), a, b);
    pinc = pinc - vload2(s.col(dc::pinco), a, b);
    pl = pl - vload2(s.col(dc::plo), a, b);
    pgh = pgh - vload2(s.col(dc::pgho), a, b);
    ph = ph - vload2(s.col(dc::pho), a, b);
    xincp = xincp + pinc;
    ep = ep + pe;
    V2 sinip, cosip;
    vsincos(xincp, sinip, cosip);

    /* ----------------- apply periodics directly ------------ */
    // gsfc choice: perturbed inclination against the 0.2 rad limit. A NaN
    // inclination fails `>=` and takes the Lyddane branch, as in Vallado.
    const bool direct0 = xincp.lane0() >= 0.2;
    const bool direct1 = xincp.lane1() >= 0.2;
    const V2 phd = ph / sinip;
    const V2 pghd = pgh - cosip * phd;
    V2 argpp_d = argpp + pghd;
    V2 nodep_d = nodep + phd;
    const V2 mp_d = mp + pl;
    if (direct0 && direct1) {
      argpp = argpp_d;
      nodep = nodep_d;
      mp = mp_d;
    } else {
      double nodep_l[2] = {nodep.lane0(), nodep.lane1()};
      double argpp_l[2] = {argpp.lane0(), argpp.lane1()};
      double mp_l[2] = {mp.lane0(), mp.lane1()};
      const bool direct[2] = {direct0, direct1};
      const size_t idx[2] = {a, b};
      const double sinip_l[2] = {sinip.lane0(), sinip.lane1()};
      const double cosip_l[2] = {cosip.lane0(), cosip.lane1()};
      const double pinc_l[2] = {pinc.lane0(), pinc.lane1()};
      const double pl_l[2] = {pl.lane0(), pl.lane1()};
      const double pgh_l[2] = {pgh.lane0(), pgh.lane1()};
      const double ph_l[2] = {ph.lane0(), ph.lane1()};
      const double argpp_dl[2] = {argpp_d.lane0(), argpp_d.lane1()};
      const double nodep_dl[2] = {nodep_d.lane0(), nodep_d.lane1()};
      const double mp_dl[2] = {mp_d.lane0(), mp_d.lane1()};
      for (int k = 0; k < 2; k++) {
        if (direct[k]) {
          argpp_l[k] = argpp_dl[k];
          nodep_l[k] = nodep_dl[k];
          mp_l[k] = mp_dl[k];
        } else {
          dpperLyddane(
              s.opsmode[idx[k]],
              sinip_l[k],
              cosip_l[k],
              pinc_l[k],
              pl_l[k],
              pgh_l[k],
              ph_l[k],
              nodep_l[k],
              argpp_l[k],
              mp_l[k]);
        }
      }
      nodep = V2::make(nodep_l[0], nodep_l[1]);
      argpp = V2::make(argpp_l[0], argpp_l[1]);
      mp = V2::make(mp_l[0], mp_l[1]);
    }

    // sgp4(): a negative perturbed inclination is flipped through the pole.
    const bool neg0 = xincp.lane0() < 0.0;
    const bool neg1 = xincp.lane1() < 0.0;
    if (neg0 || neg1) {
      const V2 pi2 = V2::splat(kValladoPi);
      nodep = vselect(neg0, neg1, nodep + pi2, nodep);
      argpp = vselect(neg0, neg1, argpp - pi2, argpp);
      xincp = vselect(neg0, neg1, -xincp, xincp);
      // sin/cos of the flipped inclination are new arguments: recompute.
      const double i0 = xincp.lane0();
      const double i1 = xincp.lane1();
      double s0 = sinip.lane0();
      double c0 = cosip.lane0();
      double s1 = sinip.lane1();
      double c1 = cosip.lane1();
      if (neg0) {
        sincos(i0, &s0, &c0);
      }
      if (neg1) {
        sincos(i1, &s1, &c1);
      }
      sinip = V2::make(s0, s1);
      cosip = V2::make(c0, c1);
    }
    // Otherwise sgp4()'s `sinip = sin(xincp)` is dpper's sin(inclp) of the
    // same double, already in hand.

    const bool bad_ep0 = ep.lane0() < 0.0 || ep.lane0() > 1.0;
    const bool bad_ep1 = ep.lane1() < 0.0 || ep.lane1() > 1.0;

    /* -------------------- long period periodics ------------------ */
    TailIn in;
    in.am = am;
    in.nm = nm;
    in.ep = ep;
    in.xincp = xincp;
    in.argpp = argpp;
    in.nodep = nodep;
    in.mp = mp;
    in.sinip = sinip;
    in.cosip = cosip;
    in.aycof = V2::splat(-0.5 * gc.j3oj2) * sinip;
    // sgp4fix for divide by zero for xincp = 180 deg
    const V2 cp1 = cosip + one;
    const V2 xlcof_den = vselect(
        std::fabs(cp1.lane0()) > 1.5e-12,
        std::fabs(cp1.lane1()) > 1.5e-12,
        one + cosip,
        V2::splat(1.5e-12));
    in.xlcof = V2::splat(-0.25 * gc.j3oj2) * sinip * (V2::splat(3.0) + V2::splat(5.0) * cosip) /
               xlcof_den;
    /* -------------- update for short period periodics ------------ */
    const V2 cosisq = cosip * cosip;
    in.con41 = V2::splat(3.0) * cosisq - one;
    in.x1mth2 = one - cosisq;
    in.x7thm1 = V2::splat(7.0) * cosisq - one;
    const TailStatus st = sgp4TailPair(in, gc, out);

    out.err[0] = bad_nm0 ? 2
                 : bad_e0 ? 1
                 : bad_ep0 ? 3
                 : st.bad_pl[0] ? 4
                 : st.mrt[0] < 1.0 ? 6
                 : 0;
    out.err[1] = bad_nm1 ? 2
                 : bad_e1 ? 1
                 : bad_ep1 ? 3
                 : st.bad_pl[1] ? 4
                 : st.mrt[1] < 1.0 ? 6
                 : 0;
  }
}

}  // namespace sgp4wasm
