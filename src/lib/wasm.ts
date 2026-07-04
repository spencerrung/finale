import init, * as finale from '../../wasm/pkg/finale_wasm';

export type Finale = typeof finale;

let memory: WebAssembly.Memory | null = null;

export const bootStats = {
  initMs: 0,
  bytes: 0,
};

export async function initWasm(): Promise<Finale> {
  const t0 = performance.now();
  const out = await init();
  memory = out.memory;
  bootStats.initMs = performance.now() - t0;

  const entry = performance
    .getEntriesByType('resource')
    .find((e) => e.name.includes('.wasm')) as PerformanceResourceTiming | undefined;
  bootStats.bytes = entry?.encodedBodySize || entry?.decodedBodySize || 0;

  return finale;
}

export function wasmMemory(): WebAssembly.Memory {
  if (!memory) throw new Error('wasm not initialized');
  return memory;
}
