import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const libDir = join(root, 'lib');

rmSync(libDir, { recursive: true, force: true });
mkdirSync(libDir, { recursive: true });

// 1. Emit TypeScript declarations into lib/types/
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
});

// 2. Build Host ESM bundle -> lib/index.js
await esbuild.build({
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: join(libDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  external: [
    '@deepseek-ai/*',
    'node:*',
    'undici',
    'socks',
    'eventsource-parser',
    'eventsource-parser/*',
  ],
  logLevel: 'info',
});

// 3. Build Client module bundle -> lib/client.js wrapped for DSH __ModuleLoader__
const clientOut = join(libDir, 'client.js');
await esbuild.build({
  entryPoints: [join(root, 'src', 'client', 'index.tsx')],
  outfile: clientOut,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/*',
  ],
  logLevel: 'info',
});

const rawClient = readFileSync(clientOut, 'utf8');
const sourceMapMatch = rawClient.match(/\n\/\/# sourceMappingURL=.*$/);
const sourceMapTrailer = sourceMapMatch ? sourceMapMatch[0] : '';
const clientBody = sourceMapMatch ? rawClient.slice(0, sourceMapMatch.index) : rawClient;

const wrappedClient =
  `;(function(mod){var loader=window.__ModuleLoader__;var wrap=loader&&loader[Symbol.for("@dsh-plugin/dsh-loader:load-wrap")];return (mod.id==="dsh-vertex"&&loader.load===wrap?.ours&&typeof wrap.original==="function"?wrap.original:loader.load).call(loader,mod)})({\n` +
  `  id: "dsh-vertex",\n` +
  `  factory: (require) => {\n` +
  `    var module = { exports: {} };\n` +
  `    var exports = module.exports;\n` +
  `    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });\n` +
  `${clientBody}\n` +
  `    return module.exports;\n` +
  `  }\n` +
  `});` +
  sourceMapTrailer +
  '\n';

writeFileSync(clientOut, wrappedClient, 'utf8');
console.log('[build] built lib/index.js, lib/client.js, and lib/types/');
