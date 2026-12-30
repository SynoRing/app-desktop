/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import workspace from '../../package.json' with { type: 'json' };

// The built app runs only its own files. The dev server is left alone: it needs inline scripts and a socket.
const POLICY = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'";
const contentPolicy: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<meta charset', `<meta http-equiv="Content-Security-Policy" content="${POLICY}" />\n    <meta charset`),
};

// Relative asset paths, so the same build loads from a web server and from the desktop shell's files.
export default defineConfig(({ mode }) => {
  // The version shown in the settings: the release workflow passes the tag as APP_VERSION, otherwise the
  // workspace's own.
  const version = (loadEnv(mode, '.', 'APP_').APP_VERSION || workspace.version).replace(/^v/, '');
  return {
    base: './',
    define: { __APP_VERSION__: JSON.stringify(version) },
    plugins: [react(), contentPolicy],
    server: { port: 5173, strictPort: true },
    // The tests read the Chinese text, whatever language the machine that runs them is set to.
    test: { setupFiles: ['test/setup.ts'] },
  };
});
