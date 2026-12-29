import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// The built app runs only its own files. The dev server is left alone: it needs inline scripts and a socket.
const POLICY = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'";
const contentPolicy: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<meta charset', `<meta http-equiv="Content-Security-Policy" content="${POLICY}" />\n    <meta charset`),
};

// Relative asset paths, so the same build loads from a web server and from the desktop shell's files.
export default defineConfig({
  base: './',
  plugins: [react(), contentPolicy],
  server: { port: 5173, strictPort: true },
});
