/**
 * Dynamic / multi-drive Electron app discovery tests.
 * Run: node test/dynamic-scan.test.js
 * ============================================================================
 * چرا این تست مهم است؟
 * ----------------------------------------------------------------------------
 * کاربر گزارش داد که فضای درایو C پر شده و Agentها را به درایو دیگری منتقل
 * کرده (مثلاً D:\Agents\Perch یا E:\Apps\WorkBuddy). پچر قبلی فقط مسیرهای
 * استاندارد درایو C را می‌گشت و این برنامه‌ها را پیدا نمی‌کرد.
 *
 * این تست‌ها ثابت می‌کنند:
 *   ۱. اسکنر پویا ساختار Electron را در هر پوشه‌ای پیدا می‌کند — نه از روی اسم.
 *   ۲. «شبیه‌سازی درایوهای دیگر» (D:\) با پوشه‌های دلخواه/فارسی/عمیق کار می‌کند.
 *   ۳. اپ‌های unpacked (resources/app) هم شناسایی و پچ/آنپچ می‌شوند.
 *   ۴. فهرست نرم‌افزارهای نصب‌شده (دفتر ثبت/میان‌بر) و مسیرهای دستی ادغام می‌شوند.
 *   ۵. اسکن مجدد اپ تازه‌ای را که بعد از اجرای پنل نصب/کپی شده پیدا می‌کند.
 * ============================================================================
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const official = require('@electron/asar');
const scanner = require('../src/patcher/scan');
const patcher = require('../src/patcher/patch-electron');

const ROOT = path.join(__dirname, '..');

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; failures.push({ name, error: e }); console.log('  \u2717 ' + name + ' — ' + e.message); }
}

const tempDirs = [];
function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function cleanupTemp() {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

/* ساخت اپ Electron جعلی در یک پوشه‌ی دلخواه: asar یا unpacked یا app-<ver> */
async function makeApp(parentDir, folder, name, version, options = {}) {
  const appRoot = path.join(parentDir, folder);
  const resources = path.join(appRoot, 'resources');
  fs.mkdirSync(resources, { recursive: true });
  const src = mkTemp('dyn-src-');
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({
    name: name.toLowerCase().replace(/\s+/g, '-'),
    productName: name,
    version,
    main: options.main || 'main.js'
  }, null, 2));
  fs.writeFileSync(path.join(src, options.main || 'main.js'),
    "'use strict';\nconst { app, BrowserWindow } = require('electron');\n" +
    'app.whenReady().then(() => new BrowserWindow({ width: 800 }));\n');
  fs.writeFileSync(path.join(src, 'preload.js'), "const { contextBridge } = require('electron');\n");
  if (options.unpacked) {
    const target = options.versionDir
      ? path.join(resources, options.versionDir)
      : path.join(resources, 'app');
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(src, target, { recursive: true });
  } else {
    await official.createPackage(src, path.join(resources, 'app.asar'));
  }
  fs.writeFileSync(path.join(appRoot, name.replace(/\s+/g, '') + '.exe'), 'MZ');
  return { appRoot, resources, asarPath: options.unpacked ? null : path.join(resources, 'app.asar') };
}

(async function main() {
  console.log('\nDynamic multi-drive scan tests\n');

  /* ------------------------------------------------------------------ */
  await test('scans a simulated second drive with arbitrary folder names (Perch, WorkBuddy)', async () => {
    // شبیه‌سازی «درایو D»: یک ریشه با پوشه‌های دلخواه، فارسی، و عمیق
    const drive = mkTemp('sim-drive-d-');
    await makeApp(path.join(drive, 'Agents', 'Perch'), '', 'Perch Terminal', '2.5.11');
    await makeApp(path.join(drive, 'My AI Stuff', 'WorkBuddy'), '', 'WorkBuddy', '5.11.7');
    await makeApp(path.join(drive, 'برنامه‌ها', 'Agent فارسی'), '', 'نماینده هوشمند', '1.2.3');
    await makeApp(path.join(drive, 'Vendor', 'Some New Agent 2027'), '', 'Brand New Agent', '0.1.0');

    const list = scanner.detectApps({
      onlyCustom: true,
      drives: [drive],
      roots: [],
      fresh: true
    });
    const names = list.map((c) => c.name).sort();
    assert.deepStrictEqual(names, ['Brand New Agent', 'Perch Terminal', 'WorkBuddy', 'نماینده هوشمند']);
    const perch = list.find((c) => c.name === 'Perch Terminal');
    assert.ok(perch.asar && perch.asar.includes(path.join('Agents', 'Perch', 'resources', 'app.asar')));
    assert.strictEqual(perch.kind, 'asar');
    assert.ok(perch.launcher && perch.launcher.endsWith('.exe'), 'launcher exe must be found');
  });

  /* ------------------------------------------------------------------ */
  await test('finds nested vendor layout and unpacked resources/app + app-<version>', async () => {
    const base = mkTemp('sim-layouts-');
    await makeApp(base, path.join('VendorX', 'App One'), 'App One', '1.0.0');
    await makeApp(base, path.join('UnpackedApp'), 'Unpacked App', '2.0.0', { unpacked: true });
    await makeApp(base, path.join('VersionedApp'), 'Versioned App', '3.0.0', {
      unpacked: true, versionDir: 'app-3.0.0'
    });
    // Squirrel-style: <App>/app-<v>/resources/app.asar
    await makeApp(path.join(base, 'SquirrelApp'), 'app-4.1.0', 'Squirrel App', '4.1.0');

    const list = scanner.detectApps({ onlyCustom: true, drives: [base], roots: [], fresh: true });
    const byName = Object.fromEntries(list.map((c) => [c.name, c]));
    assert.ok(byName['App One'], 'nested vendor layout missed');
    assert.ok(byName['Unpacked App'], 'unpacked app missed');
    assert.strictEqual(byName['Unpacked App'].kind, 'unpacked');
    assert.ok(byName['Unpacked App'].appDir && byName['Unpacked App'].appDir.endsWith(path.join('resources', 'app')));
    assert.ok(byName['Versioned App'], 'resources/app-<version> missed');
    assert.ok(byName['Versioned App'].appDir.endsWith('app-3.0.0'), 'must pick app-<version> dir');
    assert.ok(byName['Squirrel App'], 'Squirrel app-<v>/resources layout missed');
    assert.strictEqual(byName['Squirrel App'].kind, 'asar');
  });

  /* ------------------------------------------------------------------ */
  await test('finds apps added after the server started (dynamic rescan)', async () => {
    const base = mkTemp('sim-dynamic-');
    await makeApp(base, 'FirstAgent', 'First Agent', '1.0.0');
    const first = scanner.detectApps({ onlyCustom: true, roots: [base], fresh: true });
    assert.deepStrictEqual(first.map((c) => c.name), ['First Agent']);

    // حالا کاربر یک Agent تازه روی همان درایو نصب می‌کند.
    await makeApp(path.join(base, 'New Stuff'), 'FreshAgent', 'Fresh Agent', '9.0.0');
    const second = scanner.detectApps({ onlyCustom: true, roots: [base], fresh: true });
    assert.deepStrictEqual(second.map((c) => c.name).sort(), ['First Agent', 'Fresh Agent']);
  });

  /* ------------------------------------------------------------------ */
  await test('extracts install paths from Windows uninstall registry rows (pure parser)', async () => {
    const rows = [
      { location: 'D:\\Agents\\Perch' },
      { icon: '"D:\\Apps\\WorkBuddy\\WorkBuddyAI.exe",0' },
      { uninstall: '"E:\\Program Files\\SomeAgent\\Uninstall SomeAgent.exe" /S' },
      { location: 'C:\\Program Files\\Vendor\\Nested' }
    ];
    const dirs = scanner.extractWindowsLocations(rows);
    assert.ok(dirs.includes('D:\\Agents\\Perch'));
    assert.ok(dirs.includes('D:\\Apps\\WorkBuddy'));
    assert.ok(dirs.includes('E:\\Program Files\\SomeAgent'));
    assert.ok(dirs.includes('C:\\Program Files\\Vendor\\Nested'));
    assert.strictEqual(dirs.length, 4);
  });

  /* ------------------------------------------------------------------ */
  await test('extracts shortcut target folders (pure parser)', async () => {
    const dirs = scanner.extractShortcutDirs([
      'D:\\Agents\\Perch\\Perch.exe',
      'E:\\Tools\\WorkBuddy\\WorkBuddy.exe',
      'C:\\Windows\\notepad.exe'
    ]);
    assert.deepStrictEqual(dirs.sort(), ['D:\\Agents\\Perch', 'E:\\Tools\\WorkBuddy', 'C:\\Windows'].sort());
  });

  /* ------------------------------------------------------------------ */
  await test('manual roots (add-path / config.scanDirs) discover a parent folder', async () => {
    const base = mkTemp('sim-manual-');
    await makeApp(base, 'A', 'Manual One', '1.0.0');
    await makeApp(base, 'B', 'Manual Two', '1.0.0');
    const found = scanner.scanInRoots([base]);
    assert.deepStrictEqual(found.map((c) => c.name).sort(), ['Manual One', 'Manual Two']);
  });

  /* ------------------------------------------------------------------ */
  await test('patch + status + unpatch work on an unpacked app (resources/app)', async () => {
    const base = mkTemp('sim-unpacked-patch-');
    const app = await makeApp(base, 'UnpackedAgent', 'Unpacked Agent', '2.0.0', { unpacked: true });
    const appDir = path.join(app.resources, 'app');
    const mainBefore = fs.readFileSync(path.join(appDir, 'main.js'), 'utf8');

    const dry = patcher.patchApp(app.appRoot, { dryRun: true });
    assert.ok(dry.ok && dry.dryRun, JSON.stringify(dry));
    assert.strictEqual(dry.plan.kind, 'unpacked');
    assert.ok(!fs.existsSync(path.join(appDir, 'rtl-universal.cjs')), 'dry-run must not write');

    const res = patcher.patchApp(app.appRoot, { mode: 'smart' });
    assert.ok(res.ok, JSON.stringify(res));
    assert.strictEqual(res.plan.kind, 'unpacked');
    assert.ok(fs.existsSync(path.join(appDir, 'rtl-universal.cjs')));
    assert.ok(fs.existsSync(path.join(appDir, 'rtl-universal-engine.js')));
    assert.ok(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8').includes('rtl-universal-hook'));
    assert.ok(fs.existsSync(path.join(appDir, 'main.js.rtl-backup')), 'backup of main.js must exist');
    assert.ok(patcher.isPatched({ kind: 'unpacked', appDir }));
    assert.ok(patcher.isPatchCurrent({ kind: 'unpacked', appDir }));

    // resolveTarget روی exe باید به همان resources/app برسد
    const exe = path.join(app.appRoot, 'UnpackedAgent.exe');
    const t = patcher.resolveTarget(exe);
    assert.ok(t && t.kind === 'unpacked' && t.appDir === appDir);

    // پچ دوباره نباید هُک را تکرار کند
    assert.ok(patcher.patchApp(app.appRoot, {}).ok);
    const count = (fs.readFileSync(path.join(appDir, 'main.js'), 'utf8').match(/rtl-universal-hook/g) || []).length;
    assert.strictEqual(count, 1, 'hook must not be duplicated');

    const un = patcher.unpatchApp(app.appRoot);
    assert.ok(un.ok, JSON.stringify(un));
    assert.ok(!fs.existsSync(path.join(appDir, 'rtl-universal.cjs')));
    assert.ok(!fs.existsSync(path.join(appDir, 'rtl-universal-engine.js')));
    assert.strictEqual(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), mainBefore,
      'main.js must be restored byte-for-byte');
    assert.ok(!fs.existsSync(path.join(appDir, 'main.js.rtl-backup')));
  });

  /* ------------------------------------------------------------------ */
  await test('detectApps respects RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN and scan roots env', async () => {
    const base = mkTemp('sim-env-');
    await makeApp(base, 'EnvAgent', 'Env Agent', '1.0.0');
    const out = spawnSync(process.execPath, ['-e', `
      const s = require(${JSON.stringify(path.join(ROOT, 'src', 'patcher', 'scan.js'))});
      const list = s.detectApps({ fresh: true });
      console.log(JSON.stringify(list.map(c => c.name)));
    `], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN: '1',
        RTL_UNIVERSAL_SCAN_ROOTS: base
      })
    });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.deepStrictEqual(JSON.parse(out.stdout.trim()), ['Env Agent']);
  });

  /* ------------------------------------------------------------------ */
  await test('Control Panel lists apps on a different drive (simulated) and patches them', async () => {
    const drive = mkTemp('sim-gui-drive-');
    await makeApp(path.join(drive, 'Agents'), 'Perch', 'Perch Terminal', '2.5.11');
    await makeApp(path.join(drive, 'Apps'), 'WorkBuddy', 'WorkBuddy', '5.11.7', { unpacked: true });
    const home = mkTemp('sim-gui-home-');
    const port = 4517;
    const server = spawn(process.execPath, [path.join(ROOT, 'src', 'gui', 'server.js'), '--port', String(port), '--no-open'], {
      env: Object.assign({}, process.env, {
        RTL_UNIVERSAL_SCAN_DIRS: drive,
        RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN: '1',
        RTL_UNIVERSAL_HOME: home,
        PORT: String(port)
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let logs = '';
    server.stdout.on('data', (d) => { logs += d; });
    server.stderr.on('data', (d) => { logs += d; });
    try {
      let state = null;
      for (let i = 0; i < 80; i++) {
        try {
          const r = await fetch('http://127.0.0.1:' + port + '/api/state');
          if (r.ok) { state = await r.json(); break; }
        } catch (e) { /* wait */ }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(state, 'server not ready: ' + logs);
      const names = state.apps.map((a) => a.name).sort();
      assert.deepStrictEqual(names, ['Perch Terminal', 'WorkBuddy']);
      assert.ok(state.apps.some((a) => a.kind === 'unpacked'), 'unpacked app must be marked');
      assert.ok(Array.isArray(state.scanLocations), 'scanLocations must be exposed to the UI');

      // patch unpacked WorkBuddy via API
      const wb = state.apps.find((a) => a.name === 'WorkBuddy');
      const patchRes = await (await fetch('http://127.0.0.1:' + port + '/api/patch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appRoot: wb.appRoot })
      })).json();
      assert.ok(patchRes.ok, JSON.stringify(patchRes));
      const after = await (await fetch('http://127.0.0.1:' + port + '/api/state')).json();
      const wb2 = after.apps.find((a) => a.name === 'WorkBuddy');
      assert.strictEqual(wb2.patched, true);
      assert.strictEqual(wb2.patchCurrent, true);
      assert.ok(wb2.appDir && fs.existsSync(path.join(wb2.appDir, 'rtl-universal-engine.js')));

      // add-path with a parent folder must discover the freshly copied app
      const newDrive = mkTemp('sim-gui-drive2-');
      await makeApp(path.join(newDrive, 'Future'), 'FutureAgent', 'Future Agent', '7.0.0');
      const addRes = await (await fetch('http://127.0.0.1:' + port + '/api/add-path', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: newDrive })
      })).json();
      assert.ok(addRes.ok, JSON.stringify(addRes));
      assert.strictEqual(addRes.kind, 'folder');
      assert.ok(addRes.found.some((f) => f.name === 'Future Agent'));

      // rescan endpoint keeps it after a fresh scan
      const scanRes = await (await fetch('http://127.0.0.1:' + port + '/api/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      })).json();
      assert.ok(scanRes.ok);
      assert.ok(scanRes.apps.some((a) => a.name === 'Future Agent'));
    } finally {
      server.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  /* ------------------------------------------------------------------ */
  await test('control panel UI supports dynamic scan scope, drive chips, and unpacked badge (static HTML checks)', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'gui', 'public', 'index.html'), 'utf8');
    // محدوده‌ی اسکن پویا در HTML و رندر آن وجود دارد
    assert.ok(html.includes('id="scan-scope"'), 'scan-scope element missing');
    assert.ok(html.includes('function renderScanScope'), 'renderScanScope missing');
    assert.ok(html.includes('scanLocations'), 'scanLocations wiring missing');
    // نشان درایو و نشان اپ unpacked
    assert.ok(html.includes("chip drive"), 'drive chip markup missing');
    assert.ok(html.includes("chip.unpacked"), 'unpacked chip translation missing');
    assert.ok(html.includes('chip.unpackedTitle'), 'unpacked chip tooltip missing');
    // placeholder جدید باید درایو/پوشه‌ی والد را هم پیشنهاد دهد
    assert.ok(html.includes('D:\\') && /placeholder="[^"]*D:\\/.test(html), 'add-path placeholder should mention a non-C drive');
    // هر دو زبان کلیدهای جدید را داشته باشند
    for (const key of ['scan.scope', 'scan.scopeNoDrives', 'chip.unpacked', 'toast.pathAddedMany']) {
      const matches = html.split("'" + key + "':").length - 1;
      assert.strictEqual(matches, 2, key + ' must exist in both fa and en dictionaries (found ' + matches + ')');
    }
    // inline script باید سالم پارس شود
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1);
    for (const sc of scripts) assert.doesNotThrow(() => new Function(sc[1]), 'inline panel script failed to parse');
  });

  /* ------------------------------------------------------------------ */
  await test('patcher CLI --list shows apps discovered on a non-system drive via explicit roots', async () => {
    const drive = mkTemp('sim-cli-drive-');
    await makeApp(path.join(drive, 'Agents'), 'CLIAgent', 'CLI Agent', '1.0.0');
    const out = spawnSync(process.execPath, [
      path.join(ROOT, 'src', 'patcher', 'patch-electron.js'), '--list'
    ], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN: '1',
        RTL_UNIVERSAL_SCAN_ROOTS: drive
      })
    });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.ok(out.stdout.includes('CLI Agent'), out.stdout);
  });

  cleanupTemp();

  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  if (failed) {
    failures.forEach((f) => console.error('FAILED: ' + f.name + '\n' + f.error.stack + '\n'));
    process.exit(1);
  }
})();
