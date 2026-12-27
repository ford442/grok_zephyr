#!/usr/bin/env bash
# Build the Vallado SGP4 WASM modules (catalog propagators only — no GPU/DOM).
#   native/build.sh          # release → public/sgp4.{js,wasm} + public/sdp4.{js,wasm}
#   native/build.sh release
#   native/build.sh debug    # assertions + DWARF → native/out/debug/ (does not touch public/)
#   native/build.sh oracle   # f64 bit-exact kernel-vs-Vallado harness → native/out/oracle/, then runs it
#
# Two modules, one script, one set of compile and link flags:
#   sgp4  — the catalog authority: twoline2rv/sgp4init, the near-earth SIMD
#           kernel, scalar Vallado SDP4 as the fallback, GPU packing, TEME→GCRF.
#   sdp4  — the deep-space SoA kernel only. Parses nothing; TypeScript feeds it
#           the records sgp4_pack_deep_space writes, and fetches it only for a
#           catalog with at least one method == 'd' record.
# Each has its own byte cap; SDP4 lives in its own file precisely so that the
# near-earth cap (80 KiB) does not have to move.
#
# The em++ version is pinned in native/emsdk-version (CI installs from the same
# file). A release build with any other version is refused: it emits different
# bytes, which CI's "committed copy" diff rejects.
#
#   WASM_NO_CLOSURE=1 native/build.sh   # skip --closure 1 (different JS glue;
#                                       # not for committing)
#
# native/wasm/** compiles with -Wall -Wextra -Werror; vallado/ is left as is.
#
# Every run also writes native/compile_commands.json for clangd (see .clangd).
# em++ stays the only command that emits wasm; the database names clang++ so an
# editor can parse both translation units without Emscripten's driver. There is
# no CMake.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NATIVE="$ROOT/native"
PROFILE="${1:-release}"
SGP4_WASM_MAX_BYTES="${SGP4_WASM_MAX_BYTES:-${WASM_MAX_BYTES:-81920}}"
SDP4_WASM_MAX_BYTES="${SDP4_WASM_MAX_BYTES:-40960}"

SGP4_EXPORTS='["_sgp4_load_catalog","_sgp4_propagate_batch","_sgp4_propagate_batch_ex","_sgp4_propagate_batch_keplerian","_sgp4_pack_gpu_elements","_sgp4_propagate_epochs","_sgp4_teme_to_gcrf","_sgp4_catalog_epoch_jd","_sgp4_catalog_method","_sgp4_catalog_error","_sgp4_catalog_count","_sgp4_catalog_rejected_count","_sgp4_clear_catalog","_sgp4_pack_deep_space","_sgp4_set_deep_space_deferred","_malloc","_free"]'
SGP4_RUNTIME='["ccall","cwrap","HEAPF32","HEAPF64","HEAPU8","HEAP32"]'
SGP4_SOURCES=(
  "$NATIVE/vallado/sgp4unit.cpp"
  "$NATIVE/vallado/sgp4io.cpp"
  "$NATIVE/vallado/sgp4ext.cpp"
  "$NATIVE/wasm/sgp4_wasm.cpp"
)

SDP4_EXPORTS='["_sdp4_load","_sdp4_count","_sdp4_catalog_index","_sdp4_clear","_sdp4_propagate_batch_ex","_sdp4_propagate_batch_keplerian","_sdp4_propagate_epochs","_malloc","_free"]'
SDP4_RUNTIME='["HEAPF32","HEAPF64","HEAP32"]'
SDP4_SOURCES=(
  "$NATIVE/wasm/sdp4_wasm.cpp"
)

# Flags that decide how a translation unit parses. Release adds -msimd128 (the
# debug profile stays on the scalar lane fallback); compile_commands.json
# carries the release set behind clang++ and a wasm target.
COMPILE_FLAGS=(
  -std=c++17
  -fno-exceptions
  -fno-rtti
  -I "$NATIVE/wasm"
  -DSGP4_ENABLE_TEME_GCRF=1
)
# Our wrapper code only. Vallado's headers reach these TUs through -isystem, so
# their warnings stay quiet; the Vallado .cpp files get no warning flags at all.
WARN_FLAGS=(-Wall -Wextra -Werror)

# set_tu_flags <source>: fill TU with the flags that source parses under.
set_tu_flags() {
  case "$1" in
    "$NATIVE"/wasm/*) TU=("${COMPILE_FLAGS[@]}" -isystem "$NATIVE/vallado" "${WARN_FLAGS[@]}") ;;
    *) TU=("${COMPILE_FLAGS[@]}" -I "$NATIVE/vallado") ;;
  esac
}

# Link options shared by both modules (only sources and exports differ).
LINK_COMMON=(
  -s WASM=1
  -s MODULARIZE=1
  -s EXPORT_ES6=1
  -s ENVIRONMENT=web,worker
  -s FILESYSTEM=0
  -s STRICT=1
  -s INCOMING_MODULE_JS_API=['wasmBinary','locateFile','instantiateWasm']
  -s MALLOC=emmalloc
  -s STACK_SIZE=65536
  -s ALLOW_MEMORY_GROWTH=1
  -s MAXIMUM_MEMORY=134217728
)

# clangd compilation database: clang++ against wasm32, both wrapper TUs, the
# Vallado sources and the oracle harness; no Emscripten driver, no CMake.
# Absolute paths, so it is gitignored and regenerated on every run (even
# without em++ installed). The emsdk sysroot is per machine: see /.clangd.
write_compile_commands() {
  local out="$NATIVE/compile_commands.json"
  local first=1
  local src
  {
    echo "["
    for src in "${SGP4_SOURCES[@]}" "${SDP4_SOURCES[@]}" "$NATIVE/test/kernel_oracle.cpp"; do
      [[ $first -eq 1 ]] || echo ","
      first=0
      printf '  {\n    "directory": "%s",\n    "file": "%s",\n    "arguments": [' "$NATIVE" "$src"
      printf '"clang++", "--target=wasm32-unknown-unknown", "-msimd128"'
      set_tu_flags "$src"
      for flag in "${TU[@]}"; do printf ', "%s"' "$flag"; done
      printf ', "-c", "%s"]\n  }' "$src"
    done
    echo ""
    echo "]"
  } > "$out"
  echo "Wrote $out"
}

write_compile_commands

if ! command -v em++ >/dev/null 2>&1; then
  echo "error: em++ not found. Install Emscripten (emsdk) and run: source emsdk_env.sh" >&2
  exit 1
fi

EMSDK_PIN="$(tr -d '[:space:]' < "$NATIVE/emsdk-version")"
EMXX_BANNER="$(em++ --version | head -n1)"
EMXX_VERSION="$(grep -oE '[0-9]+\.[0-9]+\.[0-9]+' <<< "$EMXX_BANNER" | head -n1 || true)"
echo "em++ $EMXX_BANNER"
if [[ "$EMXX_VERSION" != "$EMSDK_PIN" ]]; then
  msg="em++ ${EMXX_VERSION:-unknown} does not match native/emsdk-version ($EMSDK_PIN)"
  if [[ "$PROFILE" == "release" ]]; then
    echo "error: $msg. Run: emsdk install $EMSDK_PIN && emsdk activate $EMSDK_PIN" >&2
    exit 1
  fi
  echo "warning: $msg ($PROFILE output is not committed, continuing)" >&2
fi

# build_module <name> <out_dir> <exports> <runtime> <closure:0|1> <extra flags...> -- <sources...>
# Compiles one object per source (warning flags differ between wasm/ and
# vallado/), then links.
build_module() {
  local name="$1" out_dir="$2" exports="$3" runtime="$4" closure="$5"
  shift 5
  local extra=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    extra+=("$1")
    shift
  done
  shift
  local obj_dir="$NATIVE/out/obj/$PROFILE/$name"
  mkdir -p "$out_dir" "$obj_dir"

  # INITIAL_MEMORY, ASSERTIONS etc. are link-only: keep them off the compile.
  local cflags=() i
  for ((i = 0; i < ${#extra[@]}; i++)); do
    if [[ "${extra[i]}" == "-s" ]]; then
      i=$((i + 1))
    else
      cflags+=("${extra[i]}")
    fi
  done

  local objects=() src obj
  for src in "$@"; do
    obj="$obj_dir/$(basename "${src%.cpp}").o"
    set_tu_flags "$src"
    em++ -c "${cflags[@]}" "${TU[@]}" -s STRICT=1 "$src" -o "$obj"
    objects+=("$obj")
  done

  local link=(
    "${extra[@]}"
    -fno-exceptions
    -fno-rtti
    "${objects[@]}"
    "${LINK_COMMON[@]}"
    -s EXPORTED_FUNCTIONS="$exports"
    -s EXPORTED_RUNTIME_METHODS="$runtime"
  )
  if [[ "$closure" -eq 1 ]]; then
    if [[ "${WASM_NO_CLOSURE:-0}" == "1" ]]; then
      echo "warning: WASM_NO_CLOSURE=1, linking $name without Closure (do not commit this)" >&2
    else
      if ! em++ "${link[@]}" --closure 1 -o "$out_dir/$name.js"; then
        echo "error: --closure 1 link failed for $name. Set WASM_NO_CLOSURE=1 to build without it." >&2
        exit 1
      fi
      return 0
    fi
  fi
  em++ "${link[@]}" -o "$out_dir/$name.js"
}

# check_size <wasm> <cap bytes>
check_size() {
  local wasm="$1" cap="$2"
  local bytes
  bytes="$(wc -c < "$wasm" | tr -d ' ')"
  if [[ "$bytes" -gt "$cap" ]]; then
    echo "error: $wasm is ${bytes} bytes (limit ${cap}). Trim exports or flags." >&2
    exit 1
  fi
}

if [[ "$PROFILE" == "debug" ]]; then
  OUT_DIR="$NATIVE/out/debug"
  DEBUG_EXTRA=(-O0 -g -s INITIAL_MEMORY=33554432 -s ASSERTIONS=1 -s SAFE_HEAP=1)
  build_module sgp4 "$OUT_DIR" "$SGP4_EXPORTS" "$SGP4_RUNTIME" 0 "${DEBUG_EXTRA[@]}" -- "${SGP4_SOURCES[@]}"
  build_module sdp4 "$OUT_DIR" "$SDP4_EXPORTS" "$SDP4_RUNTIME" 0 "${DEBUG_EXTRA[@]}" -- "${SDP4_SOURCES[@]}"
  echo "Built debug $OUT_DIR/{sgp4,sdp4}.{js,wasm} (public/ unchanged)"
  wc -c "$OUT_DIR/sgp4.wasm" "$OUT_DIR/sgp4.js" "$OUT_DIR/sdp4.wasm" "$OUT_DIR/sdp4.js"
  exit 0
fi

if [[ "$PROFILE" == "oracle" ]]; then
  # Same compiler, ISA and libm (musl) as the release modules, so a bit-exact
  # pass here is a bit-exact pass for public/{sgp4,sdp4}.wasm.
  OUT_DIR="$NATIVE/out/oracle"
  mkdir -p "$OUT_DIR"
  em++ -O3 -msimd128 -DNDEBUG \
    "${COMPILE_FLAGS[@]}" \
    -I "$NATIVE/vallado" \
    "$NATIVE/vallado/sgp4unit.cpp" "$NATIVE/vallado/sgp4io.cpp" "$NATIVE/vallado/sgp4ext.cpp" \
    "$NATIVE/test/kernel_oracle.cpp" \
    -s ENVIRONMENT=node -s EXIT_RUNTIME=1 -s ALLOW_MEMORY_GROWTH=1 \
    -o "$OUT_DIR/kernel_oracle.mjs"
  # EXPORT_ES6 modularizes the output: main() runs when the factory is called,
  # and EXIT_RUNTIME turns its return value into the process exit code.
  ORACLE_URL="file://$OUT_DIR/kernel_oracle.mjs" node --input-type=module \
    -e 'const m = await import(process.env.ORACLE_URL); await m.default();'
  exit $?
fi

if [[ "$PROFILE" != "release" ]]; then
  echo "usage: $0 [release|debug|oracle]" >&2
  exit 1
fi

OUT="$ROOT/public"

# Release: LTO + WASM SIMD ISA, no assertions, small arena, shrink JS glue.
RELEASE_EXTRA=(
  -O3
  -flto
  -msimd128
  -DNDEBUG
  -s INITIAL_MEMORY=16777216
  -s ASSERTIONS=0
)

build_module sgp4 "$OUT" "$SGP4_EXPORTS" "$SGP4_RUNTIME" 1 "${RELEASE_EXTRA[@]}" -- "${SGP4_SOURCES[@]}"
build_module sdp4 "$OUT" "$SDP4_EXPORTS" "$SDP4_RUNTIME" 1 "${RELEASE_EXTRA[@]}" -- "${SDP4_SOURCES[@]}"

echo "Built release $OUT/sgp4.{js,wasm} and $OUT/sdp4.{js,wasm}"
wc -c "$OUT/sgp4.wasm" "$OUT/sgp4.js" "$OUT/sdp4.wasm" "$OUT/sdp4.js"

check_size "$OUT/sgp4.wasm" "$SGP4_WASM_MAX_BYTES"
check_size "$OUT/sdp4.wasm" "$SDP4_WASM_MAX_BYTES"
