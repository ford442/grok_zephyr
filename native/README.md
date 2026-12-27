# Native SGP4 (Vallado) → WebAssembly

Batch SGP4/SDP4 propagation using David Vallado's reference C++ implementation, compiled with Emscripten for use in the browser. One script builds two modules:

| Module             | Contents                                                                                                                         |    Cap | Loaded                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- | -----: | ----------------------------------------------------------- |
| `public/sgp4.wasm` | Catalog authority: `twoline2rv` / `sgp4init`, the near-earth SIMD kernel, scalar Vallado SDP4 (fallback), GPU packing, TEME→GCRF | 80 KiB | always                                                      |
| `public/sdp4.wasm` | Deep-space SoA kernel only (no parser, no Vallado source linked)                                                                 | 40 KiB | only for a catalog with at least one `method == 'd'` record |

## Emscripten pin

CI and local release builds use the `em++` version in [`native/emsdk-version`](emsdk-version) (currently **6.0.6**). `build-wasm.yml` installs from that file and `native/build.sh` checks `em++ --version` against it: a release build with any other version stops, because it would emit different bytes than CI (debug and oracle builds only warn). To upgrade, change the file and commit the rebuilt artifacts. Install:

```bash
./emsdk install 6.0.6
./emsdk activate 6.0.6
source ./emsdk_env.sh
```

## Build

```bash
npm run build:wasm          # release (default) → public/sgp4.{js,wasm} + public/sdp4.{js,wasm}
npm run build:wasm:debug    # -O0 -g ASSERTIONS=1 → native/out/debug/
bash native/build.sh oracle # f64 bit-exact harness for both kernels → native/out/oracle/, then runs it (needs node)
```

`npm run build:wasm` stays the single release compile: it emits both modules, with the same flags, and checks each against its own cap. Release flags (see `native/build.sh`; the two modules differ only in their export lists):

```
em++ -std=c++17 -O3 -flto -msimd128 -fno-exceptions -fno-rtti -DNDEBUG
  -s WASM=1 -s MODULARIZE=1 -s EXPORT_ES6=1
  -s ENVIRONMENT=web,worker -s STRICT=1
  -s INCOMING_MODULE_JS_API=['wasmBinary','locateFile','instantiateWasm']
  -s MALLOC=emmalloc
  -s FILESYSTEM=0 -s ASSERTIONS=0
  -s STACK_SIZE=64kb -s ALLOW_MEMORY_GROWTH=1
  -s INITIAL_MEMORY=16MiB -s MAXIMUM_MEMORY=128MiB
  --closure 1
```

If the `--closure 1` link fails, the build fails. `WASM_NO_CLOSURE=1 npm run build:wasm` skips Closure on purpose; its JS glue differs, so do not commit it.

`native/wasm/**` compiles with `-Wall -Wextra -Werror`. Vallado's headers come in through `-isystem` and its `.cpp` files get no warning flags, so each source is compiled to its own object (`native/out/obj/`) before linking.

`vallado/sgp4unit.cpp` is not rewritten (AFSPC reference). The wrapper is C++17. After `twoline2rv`, the fields `sgp4()` reads are **copied** into aligned SoA (`native/wasm/near_earth_soa.hpp`) plus epoch JD and the epoch mean elements; `elsetrec` is not mutated in-place for packing.

### Single catalog authority

`twoline2rv` here is the app's **only** TLE parser. `sgp4_pack_gpu_elements` packs the physics mode-3 GPU records from the same catalog, so `TlePropagator` never needs a `satellite.js` satrec on the success path — it keeps only the two lines and parses lazily if (and only if) neither WASM nor the Worker comes up. `satellite.js` stays a load-failure fallback and the accuracy oracle in tests.

### Near-earth SIMD kernel

Records with `method == 'n'` propagate through `native/wasm/near_earth_kernel.hpp`, a deep-space-free transcription of Vallado's near-earth branch over the SoA, two satellites at a time on `f64x2` lanes. `method == 'd'` (SDP4) goes to the deep-space module below once it is loaded; until then, or if it fails to load, it calls scalar Vallado `sgp4()` on `elsetrec` here, which also remains the oracle. The `f64x2` helpers and the shared tail of both kernels (long-period periodics, Kepler solve, short-period, orientation, state) live in `native/wasm/sgp4_lanes.hpp`.

The transcription keeps Vallado's operation order lane-for-lane, so **each lane reproduces scalar `sgp4()` bit for bit**: `f64x2` add/mul/div/sqrt are IEEE-exact per lane, and `sin`/`cos`/`atan2`/`pow`/`fmod` are extracted and called scalar (WASM SIMD has no vector transcendentals). Same-angle `sin`+`cos` pairs go through musl `sincos`, which shares the reduction and polynomials and so is exact against the separate calls. Verified over 30 000 (satellite, epoch) samples spanning 24 h against the previous WASM build: **zero** bit differences in position, velocity, and error code.

Two structural costs had to be paid back before the lanes were worth anything: a paired Kepler iteration must not recompute a converged lane's `sin`/`cos` (otherwise the pair costs `2 x max(iterations)` transcendentals instead of `iter1 + iter2`), and `getgravconst()` is hoisted out of the per-satellite loop rather than re-run per call as Vallado does.

WASM SIMD (`-msimd128`, `native/wasm/simd_pack.hpp`) is also used for batch `tsince`, r/v AoS interleave, TEME→GCRF 3×3 on 4-wide lanes, and Keplerian `hypot3` pairs (`f64x2`). `atan2` / `acos` stay scalar. There is no splat stub.

### Deep-space module (`public/sdp4.wasm`)

SDP4 does not fit under the near-earth module's 80 KiB cap, so it is a second Emscripten output with its own cap (**40 KiB**, `SDP4_WASM_MAX_BYTES` in `native/build.sh`). `vallado/sgp4unit.cpp` is untouched; the new code is under `native/wasm/`:

- `deep_space_kernel.hpp` — SoA transcription of Vallado's `method == 'd'` branch (secular, `dspace` resonance integrator, `dpper` lunar-solar periodics incl. the Lyddane branch, the `xincp < 0` flip, error exits 2/1/3/4/6 in Vallado's order), two satellites at a time on `f64x2`, then the same tail as the near-earth kernel. Operation order is Vallado's lane for lane; `sin`/`cos`/`atan2`/`pow`/`fmod` stay scalar libm per lane (WASM has no vector transcendentals). The resonance integrator (`atime`/`xli`/`xni`) is per satellite and written back exactly as Vallado writes `elsetrec`, so results do not depend on call order or batch alignment.
- `deep_space_record.hpp` / `deep_space_pack.hpp` — the float64 handoff record (an X-macro field list shared by both modules). The catalog module still parses every TLE and runs `sgp4init`; `sgp4_pack_deep_space` copies the initialised deep-space state of each `'d'` record out, and `sdp4_load` takes it in. The two modules have separate memories, so TypeScript copies one `Float64Array` between heaps — once per catalog.
- `sdp4_wasm.cpp` — the exports below.

TypeScript only dispatches. `Sgp4WasmEngine.attachDeepSpaceKernel()` fetches `sdp4.wasm` only when `sgp4_catalog_method` reports at least one `'d'` record (an all-Starlink catalog never downloads it), hands the records over, and switches the catalog module to _deferred_ deep space (`sgp4_set_deep_space_deferred`): those slots come back as error 99 and the wrapper fills them from the SDP4 module. A failed load changes nothing — scalar Vallado keeps them (or `satellite.js`, if `sgp4.wasm` itself failed). The SGP4 worker attaches its own copy, so deep-space re-anchor stays off the main thread. GPU physics mode 3 still gets a zeroed record for these slots and coasts them on J2/Kepler; there is no WGSL SDP4.

**Tolerance: bit-exact**, as for the near-earth kernel. `bash native/build.sh oracle` builds `native/test/kernel_oracle.cpp` natively for wasm32 + SIMD and compares, in float64, every output bit and error code of both kernels with scalar `sgp4()` on a fresh `elsetrec` copy: ~3,000 synthetic deep-space records (mean motion 0.95–6.3 rev/day across all three resonance classes, e up to 0.9999999, i 0–179.95°, signed drag) at 2 million shuffled epochs from −2 d to +5 d, plus a near-earth sweep and mixed-lane pairs. `src/physics/Sdp4WasmEngine.test.ts` then pins the shipped artifacts: the attached engine matches the never-attached one bit for bit (float32 state, error codes, GPU extended elements, pass-prediction epochs, every slice alignment) over 3 days, and `sgp4CatalogAuthority.test.ts` keeps the `satellite.js` 24 h deep-space check on the SDP4 module.

### Build outputs, caps, editor database

Debug flags: `-O0 -g`, `ASSERTIONS=1`, `SAFE_HEAP=1` → `native/out/debug/` only (does not overwrite `public/`).

Every run of `native/build.sh` (even without Emscripten installed) writes `native/compile_commands.json` (gitignored — absolute paths). Its entries name `clang++ --target=wasm32-unknown-unknown -std=c++17 -fno-exceptions -fno-rtti -msimd128` plus the build's `-I` flags and `-DSGP4_ENABLE_TEME_GCRF=1`, for both module TUs (`wasm/sgp4_wasm.cpp`, `wasm/sdp4_wasm.cpp`), the Vallado sources and the oracle harness. `em++` is still the only thing that emits wasm. The repo-root `.clangd` points clangd at that database; the one include it cannot carry is the emsdk sysroot (for `wasm_simd128.h` and the standard headers on a bare wasm32 target) — uncomment its `Add:` line with your emsdk path. Use a clangd at least as new as emsdk's LLVM (24 for emsdk 6.0.6). There is still no CMake.

Build fails if `public/sgp4.wasm` exceeds **80 KiB** or `public/sdp4.wasm` exceeds **40 KiB**.

### Release size (emsdk 6.x)

| Artifact           | Prior LTO-only | SoA + SIMD pack | Near-earth kernel + GPU packing |            Deep-space split (current) |
| ------------------ | -------------: | --------------: | ------------------------------: | ------------------------------------: |
| `public/sgp4.wasm` |       63,374 B |        65,427 B |                        72,548 B | **74,659 B** (72.9 KiB, cap 81,920 B) |
| `public/sgp4.js`   |       12,471 B |         4,464 B |                         4,531 B |           **4,636 B** (`--closure 1`) |
| `public/sdp4.wasm` |              — |               — |                               — | **34,189 B** (33.4 KiB, cap 40,960 B) |
| `public/sdp4.js`   |              — |               — |                               — |           **2,825 B** (`--closure 1`) |

The near-earth kernel plus `sgp4_pack_gpu_elements` / `sgp4_catalog_method` cost **7,121 B**. The deep-space handoff (`sgp4_pack_deep_space`, `sgp4_set_deep_space_deferred`) adds **1,827 B** to `sgp4.wasm`. Keeping rejected records in place adds 284 B more, leaving 7,261 B under its 80 KiB cap — which does not move. The SDP4 kernel itself only costs bytes for catalogs that contain deep space.

### Speed

Batch prop of 6,000 synthetic TLEs, node 22 / V8, best of 5 x 40 reps, versus the previous scalar-Vallado build:

| Catalog        | Previous |   Near-earth kernel | Same kernel, scalar lanes |
| -------------- | -------: | ------------------: | ------------------------: |
| All near-earth |  3.83 ms | **3.18 ms** (1.20x) |                   3.34 ms |
| 12% deep space |  3.94 ms | **3.92 ms** (1.01x) |                   3.94 ms |

The honest reading: near-earth SGP4 is transcendental-bound (~15 libm calls per satellite), so 2-wide `f64` lanes cannot do much — about two thirds of the 1.20x is the SoA / `sincos` / hoisted-constants rewrite and roughly 5 points of it is SIMD. Deep-space records got nothing from that kernel, because they still took the scalar SDP4 path, which is why a mixed catalog barely moved.

The deep-space split, measured the same way (6,000 synthetic TLEs, node 22 / V8, best of 3 × 5 × 40 reps, on a different machine from the table above, so compare within the row): _previous_ is the near-earth-kernel build with scalar SDP4, _new_ is `sgp4.wasm` + attached `sdp4.wasm` including the TypeScript merge. Outputs are bit-identical in every case.

| Catalog                               | Call                                    | Previous |     New | Ratio (3 runs) |
| ------------------------------------- | --------------------------------------- | -------: | ------: | -------------: |
| All near-earth (sdp4.wasm not loaded) | `propagate_batch_ex`                    |  2.04 ms | 2.02 ms |           1.0x |
| 12% deep space (639 of 6,000)         | `propagate_batch_ex`                    |  2.04 ms | 1.94 ms |     1.05–1.07x |
| 12% deep space                        | `propagate_batch_keplerian` (re-anchor) |  2.88 ms | 2.82 ms |     1.01–1.03x |
| All deep space                        | `propagate_batch_ex`                    |  3.26 ms | 2.69 ms | **1.19–1.21x** |
| All deep space                        | `propagate_batch_keplerian`             |  4.13 ms | 3.62 ms |     1.11–1.19x |

SDP4 is transcendental-bound too (`dpper` and the resonance integrator add ~10–20 libm calls per satellite), so the lanes buy about what they bought near-earth: ~1.2x on deep-space records, which a 12% mix dilutes to around the run-to-run noise (±3%). The point of the split is less the speed than the shape: SDP4 accuracy lives in C++ beside Vallado, pinned bit for bit, in a module only deep-space catalogs pay for.

The dashboard WASM-vs-JS benchmark target (≥5x vs `satellite.js`) is unchanged. Re-anchor of 512 sats stays **off the main thread** when the SGP4 worker is active: worker calls `sgp4_propagate_batch_keplerian`, main thread copies `HEAPF32` / `queue.writeBuffer` only.

## API (C)

| Symbol                                                       | Description                                                                                                                                                                                                                                        |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sgp4_load_catalog(data, byte_length)`                       | Load packed TLE records (260 bytes each). One catalog entry per record, so indices match the input; returns that count. See **Rejected records**.                                                                                                  |
| `sgp4_propagate_batch(unix_ms, out, start_index, count)`     | Write `count × 6` floats (pos+vel km, km/s TEME). Errors still zero the state.                                                                                                                                                                     |
| `sgp4_propagate_batch_ex(..., int* errors, ...)`             | Same plus Vallado `satrec.error` per sat (0 = ok, 6 = decayed)                                                                                                                                                                                     |
| `sgp4_propagate_batch_keplerian(unix_ms, out, start, count)` | Packed GPU extended elements `count × 8`: `a,e,inc,Ω,ω,M0,n,flag`                                                                                                                                                                                  |
| `sgp4_pack_gpu_elements(base_unix_ms, out, start, count)`    | Physics mode-3 GPU records `count × 12` (see `src/physics/sgp4NearEarth.ts`); deep-space and errored slots are zeroed. Returns usable near-earth slots.                                                                                            |
| `sgp4_propagate_epochs(unix_ms[], n, out, start, sat_count)` | Many epochs × a small sat slice (sat-major, then epoch, then 6 floats)                                                                                                                                                                             |
| `sgp4_teme_to_gcrf(in, out, unix_ms, count)`                 | Opt-in low-order IAU-76 TEME→GCRF (default render frame stays TEME)                                                                                                                                                                                |
| `sgp4_catalog_epoch_jd(index)`                               | TLE epoch Julian date                                                                                                                                                                                                                              |
| `sgp4_catalog_method(index)`                                 | Vallado branch: `'n'` near-earth SGP4 (gets a GPU slot), `'d'` SDP4 (CPU only), `0` out of range                                                                                                                                                   |
| `sgp4_catalog_count()`                                       | Catalog size: every input record, rejected ones included                                                                                                                                                                                           |
| `sgp4_catalog_rejected_count()`                              | Records Vallado rejected on the last load                                                                                                                                                                                                          |
| `sgp4_catalog_error(index)`                                  | Vallado error that rejected the record, 0 if accepted                                                                                                                                                                                              |
| `sgp4_clear_catalog()`                                       | Free catalog                                                                                                                                                                                                                                       |
| `sgp4_pack_deep_space(out, capacity_doubles)`                | Deep-space handoff for `sdp4_load`: an 8-double header (magic, layout version, record size, count, WGS-72 constants) and one record per `'d'` satellite in catalog order. `out = 0` returns the doubles needed; −1 if `capacity_doubles` is short. |
| `sgp4_set_deep_space_deferred(on)`                           | While on, `'d'` slots are not propagated here: state zero, error **99**, for the caller to fill from `sdp4.wasm`. Returns 1 only if switched on and the catalog has a `'d'` record. Cleared by every catalog load/clear.                           |

`public/sdp4.wasm` (`Sdp4WasmEngine`; batch indices are positions in its own record list, whose catalog indices `sdp4_catalog_index` returns):

| Symbol                                                        | Description                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sdp4_load(data, doubles)`                                    | Take a `sgp4_pack_deep_space` handoff. Returns the record count, −1 bad arguments, −2 header/layout mismatch, −3 a record this kernel does not run. Loads all or nothing. |
| `sdp4_propagate_batch_ex(unix_ms, out, errors, start, count)` | `count × 6` floats (TEME km, km/s) + Vallado error codes, same conventions as the catalog module                                                                          |
| `sdp4_propagate_batch_keplerian(unix_ms, out, start, count)`  | Packed GPU extended elements `count × 8`, `flag = −error`                                                                                                                 |
| `sdp4_propagate_epochs(unix_ms[], n, out, start, count)`      | Many epochs × a record slice (layout as `sgp4_propagate_epochs`)                                                                                                          |
| `sdp4_catalog_index(i)`, `sdp4_count()`, `sdp4_clear()`       | Record → catalog index, loaded count, free                                                                                                                                |

### Rejected records

A TLE that `twoline2rv` / `sgp4init` rejects keeps its catalog index (`method = 0` plus the Vallado error), because TypeScript keys GPU slots, names, NORAD ids, group colours and growth dates on TLE position. It is never propagated: state, Keplerian and epoch outputs are zero (batch calls also report `errors[i]` or `flag = −error`), and its GPU mode-3 slot is zeroed. `satellite.js` fallback treats a record the same way when `twoline2satrec` leaves an error, even if a later epoch would propagate.

Each WASM module instance has its own `g_catalog`. Concurrent catalogs use **separate Worker instances**, not a second C catalog handle.

JS wraps this in `Sgp4WasmEngine` / `Sgp4Worker`. Failed props and rejected records are flagged in extended-element `flag = −error`; `Sgp4ReanchorService` writes the shell elements into those slots and keeps the flag (the inspector shows the error, and the satellite is drawn on its shell orbit).

Deep-space (`'d'`) records never reach the GPU SGP4 kernel — their slot is zeroed and the shader coasts on the Keplerian anchor, which the CPU re-anchor refreshes from SDP4 (`sdp4.wasm`, or scalar Vallado in `sgp4.wasm` if it did not load). The HUD and inspector say which of **GPU SGP4 (LEO)**, **CPU SDP4 (deep space)** and **J2 fallback** a satellite is on; none of it is operational SSA (see `docs/FRAMES.md`).

Prebuilt artifacts are committed; CI rebuilds on `native/**` changes.

## License

Vallado SGP4 sources are distributed under the [AFSPC Open Source Agreement](https://celestrak.com/software/vallado-sw.php). See `LICENSE-AFSPC.txt`.
