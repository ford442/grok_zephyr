/**
 * Catalog side of the deep-space handoff (layout: deep_space_record.hpp):
 * Vallado `elsetrec` -> float64 record. Lives in the catalog module
 * (`sgp4_wasm.cpp`) and in the native oracle harness, never in sdp4.wasm,
 * which only needs the layout.
 */
#pragma once

#include "../vallado/sgp4unit.h"
#include "deep_space_record.hpp"

namespace sgp4wasm {

/** Header: magic, layout, record size, count, then sgp4init's gravity constants. */
inline void packDeepHeader(gravconsttype whichconst, int count, double* out) {
  double tumin, mu, radiusearthkm, xke, j2, j3, j4, j3oj2;
  getgravconst(whichconst, tumin, mu, radiusearthkm, xke, j2, j3, j4, j3oj2);
  out[0] = kDeepMagic;
  out[1] = kDeepLayoutVersion;
  out[2] = static_cast<double>(kDeepRecordDoubles);
  out[3] = static_cast<double>(count);
  out[4] = radiusearthkm;
  out[5] = xke;
  out[6] = j2;
  out[7] = j3oj2;
}

/** One `method == 'd'` elsetrec, after sgp4init, as kDeepRecordDoubles doubles. */
inline void packDeepRecord(const elsetrec& s, int catalog_index, double* rec) {
  rec[kDeepLeadCatalogIndex] = static_cast<double>(catalog_index);
  rec[kDeepLeadIrez] = static_cast<double>(s.irez);
  rec[kDeepLeadIsimp] = static_cast<double>(s.isimp);
  rec[kDeepLeadOpsmode] = static_cast<double>(static_cast<unsigned char>(s.operationmode));
#define SGP4WASM_PACK_FIELD(name) rec[kDeepLeadCount + dc::name] = s.name;
  SGP4WASM_DEEP_FIELDS(SGP4WASM_PACK_FIELD)
#undef SGP4WASM_PACK_FIELD
}

}  // namespace sgp4wasm
