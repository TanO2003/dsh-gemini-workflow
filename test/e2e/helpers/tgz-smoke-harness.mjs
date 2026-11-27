// Tarball (`npm pack`) Smoke Harness:
// Packs the package into an isolated temp directory, verifies tarball file list
// (no `.formation/` or temp leaks), extracts into an isolated temp directory outside
// the repo, dynamically imports `.` and evaluates `./client` in `vm`, and cleans up in `finally`.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PKG_ROOT = path.resolve(__dirname, '..', '..', '..');

function buildToolEnv() {
  const nodeDir = path.dirname(process.execPath);
  const basePath = process.env.PATH || '';
  const pathParts = [nodeDir, '/opt/homebrew/bin', '/usr/local/bin', ...basePath.split(path.delimiter)].filter(Boolean);
  return {
    ...process.env,
    PATH: [...new Set(pathParts)].join(path.delimiter),
  };
}

async function listFilesRecursive(rootDir, baseDir = rootDir) {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    const abs = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      files.push(...(await listFilesRecursive(abs, baseDir)));
    } else {
      files.push(path.relative(baseDir, abs).replace(/\\/g, '/'));
    }
  }
  return files.sort();
}

function assertNoForbiddenArchiveLeaks(fileList) {
  for (const rel of fileList) {
    const norm = rel.replace(/\\/g, '/');
    assert.equal(
      norm === '.formation' || norm.startsWith('.formation/') || norm.includes('/.formation/'),
      false,
      `Packed archive leaked .formation artifact: ${norm}`
    );
    assert.equal(
      norm.startsWith('.git/') || norm === '.git',
      false,
      `Packed archive leaked .git directory: ${norm}`
    );
    assert.equal(
      norm.endsWith('.tmp') || norm.endsWith('.bak') || path.basename(norm) === '.DS_Store',
      false,
      `Packed archive leaked temp/OS file: ${norm}`
    );
  }
}

function evaluateClientBundleInVm(clientCode, filename = 'lib/client.js') {
  const loaded = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded.push(entry);
        },
      },
      location: { href: 'dsh-app://app/' },
    },
    document: {
      baseURI: 'dsh-app://app/',
      body: { hasAttribute: () => false },
    },
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(clientCode, { filename }).runInContext(sandbox);
  assert.equal(loaded.length, 1, 'Expected compiled client bundle to register 1 module');
  const mockReact = {
    createElement: (tag, props, ...children) => ({ tag, props: props || {}, children }),
    useRef: (v) => ({ current: v }),
    useEffect: () => {},
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  };
  const exportsObj = loaded[0].factory((dep) => {
    if (dep === 'react') return mockReact;
    throw new Error(`Unexpected client dependency: ${dep}`);
  });
  assert.equal(typeof exportsObj?.apply, 'function', 'Client bundle must export apply()');
  assert.ok(exportsObj?.name, 'Client bundle must export name');
  return { loaded, exportsObj };
}

/**
 * Packs `pkgRoot` with `npm pack --json` into an isolated temp dir, inspects & extracts
 * the `.tgz` into a separate clean temp dir, imports `.` and evaluates `./client` in `vm`,
 * runs an optional `verify` callback, and cleans up all temp dirs in `finally`.
 */
export async function runTgzSmokeTest({ pkgRoot = DEFAULT_PKG_ROOT, verify = null } = {}) {
  const env = buildToolEnv();
  const npmBin = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const packDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-pack-'));
  const extractDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-extract-'));

  try {
    const npmExec = await fs
      .access(npmBin)
      .then(() => npmBin)
      .catch(() => 'npm');

    const { stdout } = await execFileAsync(
      npmExec,
      ['pack', '--json', '--pack-destination', packDir],
      { cwd: pkgRoot, env, maxBuffer: 10 * 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout.trim());
    const packInfo = Array.isArray(parsed) ? parsed[0] : parsed;
    assert.ok(packInfo && packInfo.filename, 'npm pack --json did not return tarball metadata');

    const tgzPath = path.join(packDir, packInfo.filename);
    const packedFiles = (packInfo.files || []).map((f) => f.path).sort();
    assertNoForbiddenArchiveLeaks(packedFiles);

    await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractDir], { env });
    const extractedPkgDir = path.join(extractDir, 'package');
    const extractedFiles = await listFilesRecursive(extractedPkgDir);
    assertNoForbiddenArchiveLeaks(extractedFiles);

    // Verify essential public artifacts exist in extracted package
    const pkgJson = JSON.parse(await fs.readFile(path.join(extractedPkgDir, 'package.json'), 'utf8'));
    const mainRel = (pkgJson.exports?.['.'] || pkgJson.main || './lib/index.js').replace(/^\.\//, '');
    const clientRel = (pkgJson.exports?.['./client'] || './lib/client.js').replace(/^\.\//, '');

    await fs.access(path.join(extractedPkgDir, mainRel));
    await fs.access(path.join(extractedPkgDir, clientRel));
    await fs.access(path.join(extractedPkgDir, 'cordis.patch.yml'));

    // Dynamically import `.` (use cache-busting query in case called multiple times in one process)
    const hostUrl = `${pathToFileURL(path.join(extractedPkgDir, mainRel)).href}?smoke=${Date.now()}`;
    const hostModule = await import(hostUrl);
    assert.equal(typeof hostModule.apply, 'function', 'Package `.` must export apply()');
    assert.ok(hostModule.name, 'Package `.` must export name');
    assert.ok(Array.isArray(hostModule.inject), 'Package `.` must export inject array');
    assert.ok(hostModule.Config, 'Package `.` must export Config');

    // Evaluate `./client` in Node vm
    const clientCode = await fs.readFile(path.join(extractedPkgDir, clientRel), 'utf8');
    const { exportsObj: clientExports } = evaluateClientBundleInVm(clientCode, clientRel);

    const summary = {
      pkgDir: extractedPkgDir,
      tgzPath,
      packInfo,
      pkgJson,
      packedFiles,
      extractedFiles,
      hostModule,
      clientExports,
    };

    if (typeof verify === 'function') {
      await verify(summary);
    }

    return {
      filename: packInfo.filename,
      packedFileCount: packedFiles.length,
      extractedFileCount: extractedFiles.length,
      version: pkgJson.version,
      name: pkgJson.name,
      packedFiles,
      extractedFiles,
    };
  } finally {
    await fs.rm(packDir, { recursive: true, force: true });
    await fs.rm(extractDir, { recursive: true, force: true });
  }
}
