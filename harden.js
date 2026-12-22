// Run ONCE on your own machine or Render's shell (needs internet to npm install):
//   npm install javascript-obfuscator --no-save
//   node harden.js
//
// What it does:
//   1. Backs up the current index.js to index.src.js (your readable source, keep it private).
//   2. Obfuscates index.js and overwrites index.js in place.
// After this, your folder only needs index.js to run ("node index.js" / "npm start" unchanged).
// Keep index.src.js somewhere safe (git, local) — you'll edit THAT file next time,
// then run this script again to regenerate the hardened index.js.

const fs = require('fs');
const path = require('path');

const target = path.join(__dirname, 'index.js');
const backup = path.join(__dirname, 'index.src.js');

if (!fs.existsSync(target)) {
  console.error('index.js not found next to harden.js');
  process.exit(1);
}

let JavaScriptObfuscator;
try {
  JavaScriptObfuscator = require('javascript-obfuscator');
} catch (e) {
  console.error('javascript-obfuscator not installed. Run: npm install javascript-obfuscator --no-save');
  process.exit(1);
}

const sourceCode = fs.readFileSync(target, 'utf8');

// Guard: don't re-obfuscate an already-obfuscated file by accident.
if (sourceCode.includes('_0x') && sourceCode.length > 50000 && !fs.existsSync(backup)) {
  console.error('index.js looks already obfuscated and no index.src.js backup exists. Aborting to avoid double-obfuscating garbage. Restore your real source first.');
  process.exit(1);
}

fs.writeFileSync(backup, sourceCode);

const result = JavaScriptObfuscator.obfuscate(sourceCode, {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.35,
  debugProtection: true,
  debugProtectionInterval: 2000,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  selfDefending: true,
  stringArray: true,
  stringArrayEncoding: ['rc4'],
  stringArrayThreshold: 1,
  splitStrings: true,
  splitStringsChunkLength: 6,
  transformObjectKeys: true,
  numbersToExpressions: true,
  simplify: true,
  target: 'node'
});

fs.writeFileSync(target, result.getObfuscatedCode());
console.log('done: index.js hardened in place (' + fs.statSync(target).size + ' bytes). source backed up to index.src.js');
