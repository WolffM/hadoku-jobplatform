import { defineConfig } from 'vite';

// Declarations come from `tsc -p tsconfig.build.json`, which runs after this build.
export default defineConfig({
	build: {
		lib: {
			entry: 'src/index.ts',
			formats: ['es'],
			fileName: () => 'index.js',
		},
		rollupOptions: {
			// Externalize peer dependencies (host worker provides them)
			external: ['hono', 'hono/cors', '@hono/zod-openapi', '@wolffm/worker-utils'],
		},
		target: 'es2022',
		minify: false, // Keep readable for debugging
	},
});
