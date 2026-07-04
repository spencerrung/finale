# finale

**A WebAssembly fireworks show** — live at [250.alucard.dev](https://250.alucard.dev).
Built for the Fourth of July, 2026 — the 250th. 🎆

Every shell, spark, trail and reflection is simulated by Rust compiled to a single
**~15 KB (gzipped)** WebAssembly binary, running live on your CPU at 60fps.

## What's in the sky

- **Real pyrotechnic physics** — rockets rise ballistically from behind the waterline,
  leaving glittering trails, and burst just past apex into stars sampled uniformly on a
  3D sphere (that's what gives real shells their dense luminous rim), with drag,
  gravity, white-hot-to-ember color curves and per-star flicker.
- **A whole shell catalog** — peonies, tilted rings, long-drooping gold willows, palms,
  strobes, and crossettes whose stars split into four mid-flight.
- **Shaped bursts** — shells that explode into a five-pointed star, **USA**, **2026**,
  **250th**, and a waving **American flag** with per-star colors (13 stripes, blue
  canton, white stars): glyphs and point clouds are built in the browser and handed to
  the wasm sim, which flings stars at velocities that decelerate exactly into the
  pattern.
- **The lake** — the entire show reflects in rippling water via a WebGL persistence
  buffer (free luminous trails) and a composite shader that folds the sky into the
  water band, under a procedural gradient night sky with twinkling stars.

**Click the sky** to launch your own shell. Press **FINALE** for the twelve-second
grand finale — the barrage even eases off politely while the words spell themselves.

## Architecture

Same pattern as [nova](https://nova.alucard.dev): physics in Rust (`wasm/`), rendering
and orchestration in TypeScript (`src/`), zero frameworks, state crossing the JS/WASM
boundary as typed-array views over linear memory.

```sh
npm install && npm run dev     # requires rust + wasm32 target + wasm-pack + node 22
npm run build                  # production build → dist/
docker build -t finale .       # nginx container (multi-arch aware, see nova's docs)
```

MIT licensed.
