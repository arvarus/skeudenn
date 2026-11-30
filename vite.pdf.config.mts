import { defineConfig } from 'vite';

// The PDF process (src/main/pdf/pdf-process.ts): reads one PDF with `pdf-lib` for the scanned-PDF to CBZ conversion.
// Its own bundle, `pdf-process.cjs`, next to `main.cjs`. Nothing is external but Node's and Electron's built-ins: `pdf-lib`
// (pure JavaScript, with `pako`) and everything the scan imports must be bundled, since the packaged app holds only the
// build output and no `node_modules` (the decoder's `@napi-rs/canvas` and `pdfjs-dist`, which this process doesn't use,
// are not copied for it).
// https://vitejs.dev/config
export default defineConfig({});
