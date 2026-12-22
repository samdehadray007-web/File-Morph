import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const vendorDir = path.join(rootDir, 'www', 'vendor');

const copies = [
  ['node_modules/pdfjs-dist/build/pdf.min.mjs', 'pdf.min.js'],
  ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'pdf.worker.min.js'],
  ['node_modules/jspdf/dist/jspdf.umd.min.js', 'jspdf.umd.min.js'],
  ['node_modules/jszip/dist/jszip.min.js', 'jszip.min.js'],
  ['node_modules/pdf-lib/dist/pdf-lib.min.js', 'pdf-lib.min.js']
];

fs.mkdirSync(vendorDir, { recursive: true });

for (const [srcRel, destName] of copies) {
  const srcPath = path.join(rootDir, srcRel);
  const destPath = path.join(vendorDir, destName);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing vendor source file: ${srcPath}. Run "npm install" first.`);
  }
  fs.copyFileSync(srcPath, destPath);
  const stats = fs.statSync(destPath);
  console.log(`Copied ${destName} (${(stats.size / 1024).toFixed(1)} KB)`);
}

console.log('Vendor assets ready in www/vendor/');
