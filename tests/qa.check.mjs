// Static QA gate: syntax, import resolution, no remote URLs, service worker precache list.
// Run with: node tests/qa.check.mjs

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, dirname } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const problems = [];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'qa-shots') continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const allFiles = walk(ROOT);
const jsFiles = allFiles.filter((path) => path.endsWith('.js') && !path.startsWith(join(ROOT, 'tests', 'qa-shots')));
const mjsFiles = allFiles.filter((path) => path.endsWith('.mjs'));

// 1. Syntax: node --check only validates ESM when the extension says so.
const tmp = mkdtempSync(join(tmpdir(), 'pt-check-'));
let syntaxCount = 0;
for (const file of [...jsFiles, ...mjsFiles]) {
  const target = join(tmp, `check-${syntaxCount += 1}.mjs`);
  copyFileSync(file, target);
  try {
    execFileSync(process.execPath, ['--check', target], { stdio: 'pipe' });
  } catch (error) {
    const message = String(error.stderr || error.message).split('\n').slice(0, 4).join(' ');
    problems.push(`SYNTAX ${relative(ROOT, file)}: ${message}`);
  }
}
rmSync(tmp, { recursive: true, force: true });

// 2. Relative imports must resolve to a real file.
for (const file of [...jsFiles, ...mjsFiles]) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)) {
    const target = resolve(dirname(file), match[1]);
    if (!existsSync(target)) problems.push(`IMPORT ${relative(ROOT, file)} -> ${match[1]}`);
  }
}

// 3. No remote URLs at runtime except the configured API base, the placeholder host used
//    as example text on the link screen, and wa.me (the WhatsApp button the user presses;
//    nothing is fetched).
const allowedRemote = new Set(['js/config/backend.js']);
const allowedPlaceholders = new Set(['nomo.example.workers.dev', 'wa.me']);
for (const file of jsFiles.concat(allFiles.filter((path) => path.endsWith('.html')))) {
  const rel = relative(ROOT, file);
  if (allowedRemote.has(rel)) continue;
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/https?:\/\/[^\s'"`)>]+/g)) {
    const url = match[0];
    if (url.startsWith('http://www.w3.org/')) continue; // SVG namespaces are not requests
    // OOXML part namespaces inside a generated .xlsx are identifiers, never requests
    if (/^http:\/\/(schemas\.openxmlformats\.org|schemas\.microsoft\.com|purl\.org)\//.test(url)) continue;
    const host = url.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
    if (allowedPlaceholders.has(host)) continue; // example text, never requested
    problems.push(`REMOTE ${rel}: ${url}`);
  }
}

// 4. Every precached file must exist.
const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const shell = [...sw.matchAll(/'\.\/([^']*)'/g)].map((match) => match[1]).filter((value) => value !== '');
for (const entry of shell) {
  if (!existsSync(join(ROOT, entry))) problems.push(`PRECACHE missing file: ${entry}`);
}
for (const file of jsFiles) {
  const rel = relative(ROOT, file).split('\\').join('/');
  if (!rel.startsWith('js/')) continue; // sw.js itself is never precached
  if (!shell.includes(rel)) problems.push(`PRECACHE not listed: ${rel}`);
}

// 5. Manifest icons must exist.
// `node --check` parses a file as CommonJS and can miss an ESM syntax error, which is how
// a stray paren in reports.js once passed every check and broke the app in the browser.
// SourceTextModule parses each file as the browser will, without resolving its imports.
const vm = await import('node:vm');
if (typeof vm.SourceTextModule === 'function') {
  for (const file of jsFiles) {
    try {
      new vm.SourceTextModule(readFileSync(file, 'utf8'), { identifier: file });
    } catch (error) {
      problems.push(`SYNTAX ${relative(ROOT, file)}: ${error.message}`);
    }
  }
} else {
  // no --experimental-vm-modules: ask a child process that has it
  const probe = `const fs=require('fs'),vm=require('vm'),path=require('path');
function walk(d){return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);}
for(const f of walk(${JSON.stringify(join(ROOT, 'js'))}).filter(f=>f.endsWith('.js'))){
  try{ new vm.SourceTextModule(fs.readFileSync(f,'utf8'),{identifier:f}); }catch(e){ console.log('SYNTAX '+path.relative(${JSON.stringify(ROOT)},f)+': '+e.message); }
}`;
  try {
    const out = execFileSync(process.execPath, ['--experimental-vm-modules', '-e', probe], { encoding: 'utf8', stdio: 'pipe' });
    for (const line of out.split('\n')) if (line.startsWith('SYNTAX ')) problems.push(line.trim());
  } catch (error) {
    const out = String(error.stdout || '');
    for (const line of out.split('\n')) if (line.startsWith('SYNTAX ')) problems.push(line.trim());
  }
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.webmanifest'), 'utf8'));
for (const icon of manifest.icons) {
  const path = icon.src.replace(/^\.\//, '');
  if (!existsSync(join(ROOT, path))) problems.push(`MANIFEST missing icon: ${path}`);
}

// 6. The release number shown to the user must agree everywhere it is recorded:
// js/config/version.js (displayed), package.json, and the Worker's /health.
const appVersion = (readFileSync(join(ROOT, 'js/config/version.js'), 'utf8').match(/APP_VERSION = '([^']+)'/) || [])[1];
const pkgVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const workerVersion = (readFileSync(join(ROOT, 'backend/worker.js'), 'utf8').match(/WORKER_VERSION = '([^']+)'/) || [])[1];
if (!appVersion || appVersion !== pkgVersion || appVersion !== workerVersion) {
  problems.push(`VERSION mismatch: app=${appVersion} package=${pkgVersion} worker=${workerVersion}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`OK: ${jsFiles.length} js files, ${mjsFiles.length} test files, ${shell.length} precached entries, no remote URLs.`);
