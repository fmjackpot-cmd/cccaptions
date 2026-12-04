import {readFile} from "node:fs/promises";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";
import {parseMaterialBook} from "./web/question-parser.mjs";

// Keep PDF.js diagnostics off stdout so the indexer receives only JSON.
console.log = (...parts) => console.error(...parts);
const task = getDocument({
  data: new Uint8Array(await readFile(process.argv[2])),
  cMapUrl: "./node_modules/pdfjs-dist/cmaps/", cMapPacked: true,
  standardFontDataUrl: "./node_modules/pdfjs-dist/standard_fonts/",
  useSystemFonts: true, isEvalSupported: false, verbosity: 0,
});
try {
  process.stdout.write(JSON.stringify(await parseMaterialBook(await task.promise)));
} finally {
  await task.destroy();
}
