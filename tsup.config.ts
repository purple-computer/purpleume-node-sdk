import { defineConfig } from 'tsup';

// JavaScript only. Declarations are emitted by `tsc` in scripts/build.mjs:
// tsup's --dts needs the TypeScript compiler API, which TypeScript 7 no
// longer ships.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  target: 'node18',
  platform: 'node',
  // Node 18 understands `node:` specifiers; keep them as written.
  removeNodeProtocol: false,
  splitting: false,
  treeshake: true,
  clean: true,
  dts: false,
  minify: false,
});
