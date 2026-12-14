import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'path';
import { readFileSync } from 'node:fs';
import { resolveMainnetRpcUrl, resolveTestnetRpcUrl } from './src/networks/rpcConfig';

// The wallet's release version is the extension manifest version (package.json stays 0.1.0 and is not the release number).
const walletVersion = (JSON.parse(readFileSync(resolve(__dirname, 'extension/manifest.base.json'), 'utf8')) as { version?: string }).version ?? '';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const rawTestnet = env.VITE_BOING_TESTNET_RPC?.trim() ?? '';
  const testnetRpcExplicit = rawTestnet.length > 0;
  const testnetRpc = resolveTestnetRpcUrl(rawTestnet || undefined);
  const mainnetRpc = resolveMainnetRpcUrl(env.VITE_BOING_MAINNET_RPC);

  return {
    // Website public/ files (favicons, _headers, sitemap...) don't belong in the extension.
    publicDir: false,
    build: {
      outDir: 'extension',
      emptyOutDir: false,
      lib: undefined,
      rollupOptions: {
        input: {
          popup: resolve(__dirname, 'extension/popup.ts'),
          background: resolve(__dirname, 'extension/background.ts'),
          content: resolve(__dirname, 'extension/content.ts'),
          approval: resolve(__dirname, 'extension/approval.ts'),
          scan: resolve(__dirname, 'extension/scan.ts'),
        },
        output: {
          entryFileNames: '[name].js',
          format: 'es',
          chunkFileNames: '[name]-[hash].js',
          // CSS modules pulled in by the React islands (popupIslands.ts); linked from popup.html.
          assetFileNames: (a) => ((a.names?.[0] ?? a.name ?? '').endsWith('.css') ? 'popup-islands.css' : 'assets/[name]-[hash][extname]'),
        },
      },
      sourcemap: 'hidden', // maps stay local; shipped JS carries no sourceMappingURL
      target: 'esnext',
      minify: true,
    },
    define: {
      __WALLET_VERSION__: JSON.stringify(walletVersion),
      'import.meta.env.VITE_BOING_TESTNET_RPC': JSON.stringify(testnetRpc),
      'import.meta.env.VITE_BOING_MAINNET_RPC': JSON.stringify(mainnetRpc),
      'import.meta.env.VITE_BOING_TESTNET_RPC_EXPLICIT': JSON.stringify(testnetRpcExplicit ? 'true' : 'false'),
    },
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
      },
    },
  };
});
