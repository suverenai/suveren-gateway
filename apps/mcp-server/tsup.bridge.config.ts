import { defineConfig } from 'tsup';

// The Claude Desktop go-between (bin/stdio-bridge.ts) runs on Claude Desktop's
// own Node.js, outside the gateway's node_modules: bundle everything into one
// file so the extension needs nothing else.
export default defineConfig({
  entry: { 'stdio-bridge': 'bin/stdio-bridge.ts' },
  format: ['esm'],
  outDir: 'dist/claude-desktop',
  outExtension: () => ({ js: '.mjs' }),
  platform: 'node',
  target: 'node18',
  noExternal: [/.*/],
  splitting: false,
  clean: true,
});
