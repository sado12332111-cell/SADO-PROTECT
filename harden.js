const fs = require('fs');
const path = require('path');

const srcPath = path.join(__dirname, 'index.src.js');
const outPath = path.join(__dirname, 'index.js');

if (!fs.existsSync(srcPath)) {
  console.error('index.src.js not found. Put your real, readable source there (not index.js).');
  process.exit(1);
}

let JavaScriptObfuscator;
try {
  JavaScriptObfuscator = require('javascript-obfuscator');
} catch (e) {
  console.error('javascript-obfuscator missing from node_modules — check it is in package.json dependencies.');
  process.exit(1);
}

const sourceCode = fs.readFileSync(srcPath, 'utf8');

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

fs.writeFileSync(outPath, result.getObfuscatedCode());
console.log('built index.js from index.src.js (' + fs.statSync(outPath).size + ' bytes)');
