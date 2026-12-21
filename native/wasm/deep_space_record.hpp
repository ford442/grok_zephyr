/**
 * Handoff format for deep-space (`method == 'd'`) records, from the catalog
 * module (`sgp4.wasm`, which owns `twoline2rv` / `sgp4init`) to the SDP4 module
 * (`sdp4.wasm`, which owns the SoA kernel). The two are separate Emscripten
 * instances with separate memories, so the records cross as plain float64
 * arrays that TypeScript copies from one heap to the other.
 *
 * Both translation units include this header, and the field list is one
 * X-macro, so the packer (`elsetrec` -> doubles) and the loader (doubles ->
 * SoA) cannot disagree on layout. Integers and chars (catalog index, irez,
 * isimp, opsmode) travel as exact small doubles.
 *
 * Layout: kDeepHeaderDoubles of header, then count x kDeepRecordDoubles.
 *   header[0] kDeepMagic          header[4] radiusearthkm
 *   header[1] kDeepLayoutVersion  header[5] xke
 *   header[2] kDeepRecordDoubles  header[6] j2
 *   header[3] record count        header[7] j3oj2
 *
 * Gravity constants travel in the header so the SDP4 module never links
 * Vallado's sources (getgravconst would pull in stdio) and still uses exactly
 * the values sgp4init ran with.
 */
#pragma once

namespace sgp4wasm {

// Every elsetrec double the deep-space branch of sgp4() reads, in elsetrec
// order: the secular/drag terms (isimp == 1, so no d2-d4 / t3-t5), dspace()'s
// resonance coefficients, dspace()'s integrator state, and dpper()'s
// lunar-solar coefficients. aycof / xlcof / con41 / x1mth2 / x7thm1 are absent
// on purpose: sgp4() recomputes them from the perturbed inclination on every
// deep-space call.
#define SGP4WASM_DEEP_FIELDS(X) \
  X(jdsatepoch)                 \
  X(no)                         \
  X(ecco)                       \
  X(inclo)                      \
  X(nodeo)                      \
  X(argpo)                      \
  X(mo)                         \
  X(bstar)                      \
  X(mdot)                       \
  X(argpdot)                    \
  X(nodedot)                    \
  X(nodecf)                     \
  X(cc1)                        \
  X(cc4)                        \
  X(t2cof)                      \
  X(d2201)                      \
  X(d2211)                      \
  X(d3210)                      \
  X(d3222)                      \
  X(d4410)                      \
  X(d4422)                      \
  X(d5220)                      \
  X(d5232)                      \
  X(d5421)                      \
  X(d5433)                      \
  X(dedt)                       \
  X(del1)                       \
  X(del2)                       \
  X(del3)                       \
  X(didt)                       \
  X(dmdt)                       \
  X(dnodt)                      \
  X(domdt)                      \
  X(gsto)                       \
  X(xfact)                      \
  X(xlamo)                      \
  X(atime)                      \
  X(xli)                        \
  X(xni)                        \
  X(e3)                         \
  X(ee2)                        \
  X(peo)                        \
  X(pgho)                       \
  X(pho)                        \
  X(pinco)                      \
  X(plo)                        \
  X(se2)                        \
  X(se3)                        \
  X(sgh2)                       \
  X(sgh3)                       \
  X(sgh4)                       \
  X(sh2)                        \
  X(sh3)                        \
  X(si2)                        \
  X(si3)                        \
  X(sl2)                        \
  X(sl3)                        \
  X(sl4)                        \
  X(xgh2)                       \
  X(xgh3)                       \
  X(xgh4)                       \
  X(xh2)                        \
  X(xh3)                        \
  X(xi2)                        \
  X(xi3)                        \
  X(xl2)                        \
  X(xl3)                        \
  X(xl4)                        \
  X(zmol)                       \
  X(zmos)

/** Leading non-double fields of each record, before the X-macro doubles. */
enum DeepLead : int {
  kDeepLeadCatalogIndex = 0,
  kDeepLeadIrez = 1,
  kDeepLeadIsimp = 2,
  kDeepLeadOpsmode = 3,
  kDeepLeadCount = 4,
};

/**
 * Column of each X-macro field: its offset after the lead fields in a record,
 * and its column in the SDP4 module's column-major SoA (`dc::mo`, ...).
 */
namespace dc {
enum : int {
#define SGP4WASM_DEEP_COLUMN(name) name,
  SGP4WASM_DEEP_FIELDS(SGP4WASM_DEEP_COLUMN)
#undef SGP4WASM_DEEP_COLUMN
  kCount
};
}  // namespace dc

constexpr int kDeepFieldDoubles = dc::kCount;
constexpr int kDeepRecordDoubles = kDeepLeadCount + kDeepFieldDoubles;
constexpr int kDeepHeaderDoubles = 8;
/** 'SDP4' as a big-endian u32, stored as an exact double. */
constexpr double kDeepMagic = 1396985908.0;
constexpr double kDeepLayoutVersion = 1.0;

}  // namespace sgp4wasm
