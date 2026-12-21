/**
 * Loader shared by the two Emscripten modules in public/: `sgp4` (catalog
 * authority, near-earth kernel) and `sdp4` (deep-space kernel, fetched only
 * for catalogs that need it). Each is an ES6 factory (`<name>.js`) plus its
 * binary (`<name>.wasm`); the binary is fetched up front so one code path
 * serves the page, the SGP4 worker and Node (Vitest reads it from disk).
 */

export type EmscriptenLoadOptions = {
  moduleUrl?: string;
  wasmBinary?: Uint8Array;
  locateFile?: (path: string) => string;
};

/** Absolute URL of a file in public/, from a page, a worker or Node. */
export function publicAssetUrl(path: string): string {
  if (typeof window !== 'undefined') {
    return new URL(path, window.location.href).href;
  }
  if (typeof self !== 'undefined' && 'location' in self && self.location?.origin) {
    return new URL(`/${path}`, self.location.origin).href;
  }
  return new URL(`../../public/${path}`, import.meta.url).href;
}

async function fetchBinary(url: string): Promise<Uint8Array | undefined> {
  try {
    const response = await fetch(url);
    if (response.ok) {
      return new Uint8Array(await response.arrayBuffer());
    }
  } catch {
    const proc = globalThis as { process?: { versions?: { node?: string } } };
    if (proc.process?.versions?.node) {
      try {
        const { readFile } = await import('node:fs/promises');
        const { fileURLToPath } = await import('node:url');
        return new Uint8Array(await readFile(fileURLToPath(url)));
      } catch {
        // Browser/worker environments rely on Emscripten's own loader.
      }
    }
  }
  return undefined;
}

/**
 * Instantiate `public/<name>.js` + `public/<name>.wasm`. Throws on failure;
 * callers decide what falling back means for them.
 */
export async function loadEmscriptenModule<T>(
  name: 'sgp4' | 'sdp4',
  options: EmscriptenLoadOptions = {},
): Promise<T> {
  const moduleUrl = options.moduleUrl ?? publicAssetUrl(`${name}.js`);
  const createModule = (await import(/* @vite-ignore */ moduleUrl)) as {
    default: (opts?: Record<string, unknown>) => Promise<T>;
  };

  const wasmBinary =
    options.wasmBinary ??
    (await fetchBinary(options.locateFile?.(`${name}.wasm`) ?? publicAssetUrl(`${name}.wasm`)));

  const moduleOpts: Record<string, unknown> = {
    locateFile: options.locateFile ?? publicAssetUrl,
  };

  if (wasmBinary) {
    moduleOpts.wasmBinary = wasmBinary;
    moduleOpts.instantiateWasm = (
      imports: WebAssembly.Imports,
      receiveInstance: (instance: WebAssembly.Instance) => void,
    ) => {
      void (
        WebAssembly.instantiate(
          wasmBinary,
          imports,
        ) as unknown as Promise<WebAssembly.WebAssemblyInstantiatedSource>
      ).then((result) => {
        receiveInstance(result.instance);
      });
      return {};
    };
  }

  return createModule.default(moduleOpts);
}
