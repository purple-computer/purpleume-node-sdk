// Build @purpleume/server: JavaScript with tsup, declarations with tsc.
//
// tsup's --dts needs the TypeScript compiler API, which TypeScript 7 no
// longer ships, so declarations come from `tsc --emitDeclarationOnly`. tsc
// emits one .d.ts per source file; each is published twice, as .d.ts for
// `import` and as .d.cts (with its relative specifiers pointed at .cjs) for
// `require`, so both module systems resolve types without a declaration bundler.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
// The CLIs are run with this Node directly: no shell, so no quoting pitfalls on Windows.
const cli = { tsup: 'node_modules/tsup/dist/cli-default.js', tsc: 'node_modules/typescript/bin/tsc' };
const run = (name, args) => execFileSync(process.execPath, [join(root, cli[name]), ...args], { cwd: root, stdio: 'inherit' });

// A stale dist must never pass for a fresh one.
rmSync(dist, { recursive: true, force: true });

run('tsup', []);
run('tsc', ['-p', 'tsconfig.build.json']);

const types = join(dist, '.types');
const declarations = readdirSync(types).filter((f) => f.endsWith('.d.ts'));
if (!declarations.includes('index.d.ts')) throw new Error('tsc did not emit dist/.types/index.d.ts');
for (const file of declarations) {
  const text = readFileSync(join(types, file), 'utf8');
  const relative = /(from\s+|import\(\s*)(['"])(\.\.?\/[^'"]+)\.js\2/g;
  const leftover = text.replace(relative, '').match(/['"]\.\.?\/[^'"]*['"]/);
  if (leftover) throw new Error(`${file}: relative specifier ${leftover[0]} has no .js extension`);
  copyFileSync(join(types, file), join(dist, file));
  writeFileSync(join(dist, file.replace(/\.d\.ts$/, '.d.cts')), text.replace(relative, '$1$2$3.cjs$2'));
}
rmSync(types, { recursive: true, force: true });

// The declarations and the JavaScript are produced separately, so check that
// they agree: both builds export the same names, and every one of them is
// named in the declarations.
const esm = await import(pathToFileURL(join(dist, 'index.js')).href);
const cjs = createRequire(import.meta.url)(join(dist, 'index.cjs'));
const names = (mod) => Object.keys(mod).filter((k) => k !== 'default' && k !== 'module.exports' && k !== '__esModule').sort();
if (JSON.stringify(names(esm)) !== JSON.stringify(names(cjs))) {
  throw new Error(`ESM exports ${JSON.stringify(names(esm))} but CJS exports ${JSON.stringify(names(cjs))}`);
}
const declared = declarations.map((f) => readFileSync(join(dist, f), 'utf8')).join('\n');
for (const name of names(esm)) {
  if (!new RegExp(`\\b${name}\\b`).test(declared)) throw new Error(`runtime export ${name} is missing from the declarations`);
}

// No runtime dependency may have slipped into the bundles.
for (const file of ['index.js', 'index.cjs']) {
  const text = readFileSync(join(dist, file), 'utf8');
  const specifiers = /^import\s[^'"]*?from\s*['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)/gm;
  for (const m of text.matchAll(specifiers)) {
    const spec = m[1] ?? m[2];
    if (!isBuiltin(spec)) throw new Error(`${file} imports ${spec}; only Node built-ins are allowed`);
  }
}

// Both builds must sign the first canonical vector byte for byte.
const vectors = JSON.parse(readFileSync(join(root, 'test', 'testdata', 'token_vectors.json'), 'utf8')).vectors;
for (const [label, mod] of [['ESM', esm], ['CJS', cjs]]) {
  if (mod.signClaims(vectors[0].secret, vectors[0].claims) !== vectors[0].token) throw new Error(`${label} build does not reproduce the token vector`);
}

// Type resolution as a consumer sees it: `import` and `require` under
// Node's own module resolution, through the package's "exports".
run('tsc', ['-p', 'scripts/consumer/tsconfig.json']);

const size = (file) => {
  const buf = readFileSync(join(dist, file));
  return `${String(buf.length).padStart(6)} B, ${String(gzipSync(buf).length).padStart(5)} B gzip`;
};
console.log('\nbuilt:');
for (const f of readdirSync(dist).sort()) console.log(`  ${f.padEnd(18)} ${String(statSync(join(dist, f)).size).padStart(6)} B`);
console.log(`ESM bundle (index.js):  ${size('index.js')}`);
console.log(`CJS bundle (index.cjs): ${size('index.cjs')}`);
if (!existsSync(join(dist, 'index.d.cts'))) throw new Error('dist/index.d.cts is missing');
