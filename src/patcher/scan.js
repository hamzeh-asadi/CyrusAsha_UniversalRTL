/**
 * scan.js — شناسایی پویا و چنددرایویِ اپ‌های Electron
 * ============================================================================
 * چرا این فایل لازم است؟
 * ----------------------------------------------------------------------------
 * نسخه‌ی قبلی پچر فقط مسیرهای استاندارد درایو C را می‌گشت
 * (%LOCALAPPDATA%\Programs، Program Files، …). اگر کاربر به‌خاطر پر شدن
 * درایو C، برنامه‌ها را به درایو دیگری منتقل کند (مثلاً D:\Agents\Perch یا
 * E:\Apps\WorkBuddy)، پچر آن‌ها را پیدا نمی‌کرد و باید مسیر را دستی می‌داد.
 * هر روز هم Agent تازه‌ای معرفی می‌شود (Perch، WorkBuddy، …)؛ پس «فهرست
 * اسم‌های ثابت» جواب نمی‌دهد و باید بر اساس «ساختار خود برنامه» شناسایی کرد.
 *
 * این ماژول برنامه را پویا از چند منبع پیدا می‌کند:
 *
 *   ۱. مسیرهای استاندارد سیستم‌عامل (همان قبلی‌ها: LOCALAPPDATA/Programs،
 *      Program Files، Program Files (x86)، ProgramW6432، …)
 *   ۲. همه‌ی درایوهای آماده‌ی ویندوز (C:، D:، E:، …) — قلب حل مشکل
 *      «انتقال به درایو دیگر». فقط پوشه‌های سیستمیِ درایو سیستم رد می‌شوند
 *      و در درایوهای داده حتی پوشه‌های با نام دلخواه/فارسی هم گشته می‌شوند.
 *   ۳. فهرست نرم‌افزارهای نصب‌شده: دفاتر ثبت Windows (Uninstall registry) و
 *      Start Menu / Desktop shortcuts — بدون گشتن کل دیسک می‌فهمیم کجا نصب شده.
 *   ۴. مسیرهای ذخیره‌شده‌ی کاربر + مسیرهای انتخابی در پنل (پویا).
 *
 * شناسایی بر اساس ساختار است، نه نام: هر پوشه‌ای که
 *   <app>/resources/app.asar
 * یا
 *   <app>/resources/app/package.json  (یا app-<version>/package.json)
 * داشته باشد، یک کاندید است. بنابراین هر Agent جدیدی هم خودکار پیدا می‌شود.
 *
 * عملکرد: هیچ‌کدام از این کارها کل فایل app.asar را نمی‌خواند — فقط هدر
 * ASAR و package.json (چند کیلوبایت). خروجی‌ها کش می‌شوند تا فراخوانی‌های
 * مکرر پنل کنترل ارزان باشند.
 * ============================================================================
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const asar = require('./asar');

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

function realKey(p) {
  let s = path.resolve(String(p || '')).toLowerCase();
  if (process.platform === 'win32') s = s.replace(/\//g, '\\');
  return s;
}

function dedupePaths(list) {
  const out = [];
  const seen = new Set();
  for (const p of list || []) {
    if (!p) continue;
    const key = realKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(p));
  }
  return out;
}

/* پوشه‌هایی که هرگز نباید داخلشان گشت (سیستم، بازیافت، ماژول‌ها، …). */
const SKIP_DIR_NAMES = new Set([
  'node_modules', '.git', '.cache', 'coverage', '__pycache__',
  '$recycle.bin', 'system volume information', 'windows', 'winsxs',
  'windowsapps', 'recovery', 'perflogs', 'msocache', '$windows.~bt',
  '$windows.~ws', '$winreagent', 'config.msi', 'documents and settings',
  'onedrivetemp', 'boot', 'efi'
]);

/* در اسکنِ درایو سیستم، این پوشه‌های سطح-اول از قبل با عمق مناسب پوشش داده
 * شده‌اند یا غول‌پیکر و بی‌ربط‌اند؛ رد کردنشان اسکن را سریع نگه می‌دارد.
 * Program Filesها در windowsDefaultRoots اسکن می‌شوند. */
const SYSTEM_TOP_SKIP = new Set([
  'windows', 'users', 'programdata', 'recovery', 'perflogs', 'msocache',
  'boot', 'efi', 'onedrivetemp', '$winreagent', 'config.msi', '$recycle.bin',
  'system volume information', 'program files', 'program files (x86)',
  'program files (arm)', 'documents and settings', 'intel', 'amd', 'nvidia'
]);

/* روی درایو داده (D:، E:، …) فقط زباله‌های سیستمی و بی‌ربط رد می‌شوند تا هر
 * Agentی در هر پوشه‌ای — حتی با نام دلخواه یا فارسی — پیدا شود. */
const DATA_TOP_SKIP = new Set([
  '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
  'msocache', '$windows.~bt', '$windows.~ws', '$winreagent', 'config.msi',
  'onedrivetemp', 'windowsapps'
]);

/* پوشه‌هایی که در هر شرایطی (حتی اگر junction/symlink باشند) اسکن نمی‌شوند:
 * زباله‌ی سیستمی و ماژول‌ها. */
const ABSOLUTE_SKIP = new Set([
  'node_modules', '.git', '.cache', 'coverage', '__pycache__',
  '$recycle.bin', 'system volume information', 'winsxs', 'windowsapps',
  'msocache', '$windows.~bt', '$windows.~ws', 'recovery', 'perflogs',
  'config.msi', 'onedrivetemp'
]);

function shouldSkipDir(name, isTopLevel, topSkip, ent) {
  const lower = String(name || '').toLowerCase();
  if (ABSOLUTE_SKIP.has(lower)) return true;
  if (lower.startsWith('.')) return true;
  // اگر پوشه symlink/junction باشد (حتی روی ویندوز که readdir آن را symlink
  // گزارش می‌کند)، نامش دلیل کافی برای رد کردن نیست؛ ممکن است کاربر برنامه را
  // با junction به درایو دیگری منتقل کرده باشد.
  const isLink = !!(ent && typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink());
  if (SKIP_DIR_NAMES.has(lower)) return !isLink;
  if (isTopLevel && topSkip && topSkip.has(lower)) return !isLink;
  return false;
}

/* نام‌هایی که احتمال «پوشه‌ی برنامه» بودنشان بیشتر است؛ در صف اسکن زودتر
 * بررسی می‌شوند تا اگر بودجه‌ی زمانی محدود شد، اول آن‌ها پیدا شوند. این
 * فقط اولویت است، نه فیلتر — بقیه‌ی پوشه‌ها هم اسکن می‌شوند. */
const PRIORITY_NAME_RE = /agent|ai\b|\bai\b|app|tool|studio|desktop|electron|assistant|bot\b|chat|copilot|program|perch|workbuddy|work buddy|code|dev|client|workspace/i;

function priorityOf(name) {
  return PRIORITY_NAME_RE.test(String(name || '')) ? 0 : 1;
}

/* ------------------------------------------------------------------ *
 * ASAR / unpacked app inspection
 * ------------------------------------------------------------------ */

/* ورودی readdirSync با Dirent. روی ویندوز، Junction (mklink /J) به‌صورت
 * symbolic link گزارش می‌شود نه دایرکتوری؛ اگر کاربر برنامه‌ها را با Junction
 * به درایو دیگر منتقل کرده باشد باید باز هم دنبالشان بگردیم. */
function isDirectoryEntry(parentDir, ent) {
  if (!ent) return false;
  if (ent.isDirectory()) return true;
  if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) {
    try { return fs.statSync(path.join(parentDir, ent.name)).isDirectory(); } catch (e) { return false; }
  }
  return false;
}

/* بعضی برنامه‌ها به‌جای app.asar، پوشه‌ی unpacked دارند:
 *   <app>/resources/app/package.json
 *   <app>/resources/app-<version>/package.json
 * این تابع آن‌ها را پیدا می‌کند تا «هیچ اپ Electron پیدا نشد» بی‌مورد رخ ندهد. */
function findUnpackedResourcesDir(resourcesDir) {
  if (!isDir(resourcesDir)) return null;
  const direct = path.join(resourcesDir, 'app', 'package.json');
  if (isFile(direct)) return path.join(resourcesDir, 'app');
  let entries = [];
  try { entries = fs.readdirSync(resourcesDir, { withFileTypes: true }); } catch (e) { return null; }
  const versions = [];
  for (const ent of entries) {
    if (!isDirectoryEntry(resourcesDir, ent)) continue;
    if (/^app-\d/i.test(ent.name)) {
      const p = path.join(resourcesDir, ent.name);
      if (isFile(path.join(p, 'package.json'))) versions.push({ p, name: ent.name });
    }
  }
  if (!versions.length) return null;
  versions.sort((a, b) => String(b.name).localeCompare(String(a.name), undefined, { numeric: true }));
  return versions[0].p;
}

function readUnpackedManifest(appDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

/* probeResourcesDir — قلب شناسایی:
 * ورودی: پوشه‌ی resources یک برنامه (مثلاً D:\Agents\Perch\resources)
 * خروجی: { kind: 'asar' | 'unpacked', asarPath, appDir, manifest } یا null
 */
function probeResourcesDir(resourcesDir) {
  if (!isDir(resourcesDir)) return null;
  const asarPath = path.join(resourcesDir, 'app.asar');
  if (isFile(asarPath)) {
    return { kind: 'asar', asarPath, appDir: null, manifest: asar.readManifest(asarPath) };
  }
  const unpacked = findUnpackedResourcesDir(resourcesDir);
  if (unpacked) {
    return { kind: 'unpacked', asarPath: null, appDir: unpacked, manifest: readUnpackedManifest(unpacked) };
  }
  return null;
}

/* پیدا کردن exe اصلی برنامه در پوشه‌ی نصب. */
function findLauncherExe(appRoot, name) {
  if (!appRoot || !isDir(appRoot)) return null;
  let entries = [];
  try { entries = fs.readdirSync(appRoot); } catch (e) { return null; }
  const exes = entries.filter((f) => /\.exe$/i.test(f));
  if (!exes.length) return null;
  const wanted = String(name || '').toLowerCase().replace(/\s+/g, '');
  let best = null;
  if (wanted) {
    best = exes.find((f) => f.toLowerCase().replace(/\s+/g, '') === wanted + '.exe') ||
      exes.find((f) => f.toLowerCase().replace(/\s+/g, '').startsWith(wanted));
  }
  if (!best) best = exes.find((f) => !/^(unins|update|crash|squirrel|elevate)/i.test(f)) || exes[0];
  return best ? path.join(appRoot, best) : null;
}

/* یک «پوشه‌ی نصب» (appRoot) را بررسی می‌کند و اگر Electron بود، خروجی
 * استاندارد برمی‌گرداند. هم asar و هم unpacked را پوشش می‌دهد. */
function candidateFromAppRoot(appRoot, launcher) {
  if (!appRoot || !isDir(appRoot)) return null;
  const resourcesDir = path.join(appRoot, 'resources');
  const probe = probeResourcesDir(resourcesDir);
  if (!probe) return null;
  const info = probe.manifest || {};
  const name = info.productName || info.name || path.basename(appRoot);
  const version = info.version || null;
  const main = info.main || null;
  return {
    appRoot: path.resolve(appRoot),
    asar: probe.asarPath || null,
    kind: probe.kind,
    resourcesDir: path.resolve(resourcesDir),
    appDir: probe.appDir ? path.resolve(probe.appDir) : null,
    launcher: launcher || findLauncherExe(appRoot, name),
    name,
    version,
    main
  };
}

/* کلید یکتای هر کاندید: پوشه‌ی resources مبنای یکتایی است. */
function candidateKey(c) {
  return realKey((c && (c.resourcesDir || c.appRoot)) || '');
}

/* پوشه‌ی نصب را از یک مسیر ورودی (exe / پوشه / resources / app.asar) حدس می‌زند. */
function appRootFromPath(input) {
  if (!input) return null;
  let raw = String(input);
  // مسیر ویندوزی روی پلتفرم دیگر (تست/گزارش): قابل resolve نیست؛ null برگردان
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(raw) && !isDir(raw)) return null;
  const p = path.resolve(raw);
  if (isFile(p)) {
    const dir = path.dirname(p);
    const lowerBase = path.basename(p).toLowerCase();
    if (lowerBase === 'app.asar') return path.dirname(dir);
    if (isDir(path.join(dir, 'resources'))) return dir;
    if (path.basename(dir).toLowerCase() === 'resources') return path.dirname(dir);
    return walkUpForResources(dir, 3);
  }
  if (!isDir(p)) return null;
  if (isDir(path.join(p, 'resources'))) return p;
  if (path.basename(p).toLowerCase() === 'resources') return path.dirname(p);
  // اگر پوشه‌ی نصب یک برنامه‌ی unpacked باشد (…/resources/app)
  if (isFile(path.join(p, 'package.json')) && path.basename(path.dirname(p)).toLowerCase() === 'resources') {
    return path.dirname(path.dirname(p));
  }
  return walkUpForResources(p, 3);
}

function walkUpForResources(startDir, maxLevels) {
  let dir = startDir;
  for (let i = 0; i < maxLevels; i++) {
    if (isDir(path.join(dir, 'resources'))) return dir;
    if (path.basename(dir).toLowerCase() === 'resources') return path.dirname(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Windows metadata: drives, installed-software list, shortcuts
 * ----------------------------------------------------------------------------
 * هر سه از یک اسکریپت PowerShell کوتاه خوانده می‌شوند (یک بار spawn به‌جای سه
 * بار) و نتیجه ۱۰ دقیقه کش می‌شود. اگر PowerShell در دسترس نبود، fallback
 * بدون ابزار بیرونی (بررسی حروف درایو) استفاده می‌شود.
 * ------------------------------------------------------------------ */
const META_TTL_MS = 10 * 60 * 1000;
const metaCache = { at: 0, value: null };

/* آیا مسیر مطلق است؟ هم مسیر بومی سیستم و هم مسیر ویندوزی (مثل D:\Apps\X)
 * را می‌پذیرد؛ چون فهرست نصب ویندوز را ممکن است در تست یا گزارش روی
 * لینوکس/مک پردازش کنیم. */
function isAbsoluteAny(p) {
  const str = String(p || '');
  if (path.isAbsolute(str)) return true;
  return /^[A-Za-z]:[\\/]/.test(str);
}

/* تبدیل خروجی دفتر ثبت (ردیف‌های Uninstall) به فهرست مسیرهای کاندید.
 * این تابع خالص است تا در تست‌ها هم قابل بررسی باشد. */
function extractWindowsLocations(rows) {
  if (!rows) return [];
  if (!Array.isArray(rows)) rows = [rows];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.location) out.push(String(row.location));
    if (row.icon) {
      const icon = String(row.icon)
        .replace(/^"|"$/g, '')
        .replace(/,\s*\d+$/, '')
        .replace(/^["']|["']$/g, '')
        .trim();
      if (icon && isAbsoluteAny(icon)) out.push(anyDirname(icon));
    }
    if (row.uninstall) {
      const m = /([A-Za-z]:\\[^"]+?\.exe)/.exec(String(row.uninstall));
      if (m) out.push(anyDirname(m[1]));
    }
  }
  return Array.from(new Set(out.filter(Boolean)));
}

/* dirname سازگار با هر دو جداکننده: «D:\Apps\X\App.exe» → «D:\Apps\X»
 * حتی وقتی روی لینوکس/مک پردازش می‌شود. */
function anyDirname(p) {
  const str = String(p || '').replace(/^"|"$/g, '').trim();
  if (!str) return '';
  const idx = Math.max(str.lastIndexOf('\\'), str.lastIndexOf('/'));
  if (idx < 0) return '.';
  if (idx === 0) return str.slice(0, 1);
  // ریشه‌ی درایو مثل D:\
  if (idx === 2 && /^[A-Za-z]:/.test(str)) return str.slice(0, 3);
  return str.slice(0, idx);
}

function extractShortcutDirs(rows) {
  if (!rows) return [];
  if (!Array.isArray(rows)) rows = [rows];
  return Array.from(new Set(rows
    .filter((r) => typeof r === 'string' && r)
    .map((r) => anyDirname(r))
    .filter((d) => d && d !== '.')));
}

function runPowerShell(script, timeoutMs) {
  const shells = process.platform === 'win32' ? ['powershell', 'pwsh'] : ['pwsh', 'powershell'];
  for (const shell of shells) {
    try {
      const res = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: timeoutMs || 12000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024
      });
      if (res.error || res.status !== 0 || !res.stdout) continue;
      return String(res.stdout).replace(/^\uFEFF/, '');
    } catch (e) { /* try next shell */ }
  }
  return null;
}

/* فقط درایوهای داخلی/قابل‌حمل و آماده (نه CD-ROM، نه درایو شبکه‌ی قطع‌شده).
 * خروجی: ['C:\\', 'D:\\', …] */
function listWindowsDrivesFallback() {
  const drives = [];
  const envOverride = process.env.RTL_UNIVERSAL_DRIVES || '';
  if (envOverride.trim()) {
    for (const d of envOverride.split(path.delimiter)) {
      const m = /^([A-Za-z]):[\\/]?$/.exec(d.trim());
      if (m) drives.push(m[1].toUpperCase() + ':\\');
    }
    return drives;
  }
  if (process.platform !== 'win32') return drives;
  for (let c = 65; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':\\';
    try { fs.accessSync(d); drives.push(d); } catch (e) { /* not ready / cd-rom */ }
  }
  return drives;
}

/* خواندن یک‌باره‌ی همه‌ی متادیتای ویندوز:
 *   drives    — درایوهای آماده
 *   locations — مسیرهای نصب از فهرست نرم‌افزارهای نصب‌شده (Uninstall registry)
 *   shortcuts — پوشه‌ی هدف میان‌برهای Start Menu / Desktop
 * روی غیرویندوز: { drives: envDrives, locations: [], shortcuts: [] } */
function readWindowsMeta(options) {
  const opts = options || {};
  const envOverride = (process.env.RTL_UNIVERSAL_DRIVES || '').trim();
  const envDrives = envOverride
    ? envOverride.split(path.delimiter).map((d) => d.trim()).filter(Boolean)
    : [];
  const empty = { drives: envDrives.slice(), locations: [], shortcuts: [] };
  if (process.platform !== 'win32') return empty;

  if (!opts.fresh && metaCache.value && Date.now() - metaCache.at < META_TTL_MS) {
    return metaCache.value;
  }

  const script = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;",
    "$ErrorActionPreference='SilentlyContinue';",
    "$drives=@([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and ($_.DriveType -eq 'Fixed' -or $_.DriveType -eq 'Removable') } | ForEach-Object { $_.Name });",
    "$paths=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "$rows=@(); foreach($p in $paths){ Get-ItemProperty $p | ForEach-Object { if($_.InstallLocation -or $_.DisplayIcon -or $_.UninstallString){ $rows += @{ location=$_.InstallLocation; icon=$_.DisplayIcon; uninstall=$_.UninstallString } } } };",
    "$lnks=@(); $sh=New-Object -ComObject WScript.Shell;",
    "$roots=@($env:ProgramData + '\\Microsoft\\Windows\\Start Menu\\Programs', $env:APPDATA + '\\Microsoft\\Windows\\Start Menu\\Programs', [Environment]::GetFolderPath('Desktop'));",
    "foreach($r in $roots){ if(Test-Path $r){ Get-ChildItem -Path $r -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object { $t=$sh.CreateShortcut($_.FullName).TargetPath; if($t){ $lnks += $t } } } };",
    "@{ drives=$drives; uninstall=$rows; shortcuts=$lnks } | ConvertTo-Json -Compress -Depth 4"
  ].join('\n');

  let meta = null;
  const out = runPowerShell(script, 10000);
  if (out) {
    try {
      const parsed = JSON.parse(out);
      const drives = (Array.isArray(parsed.drives) ? parsed.drives : (parsed.drives ? [parsed.drives] : []))
        .map((d) => { const m = /^([A-Za-z]):[\\/]?$/.exec(String(d || '').trim()); return m ? m[1].toUpperCase() + ':\\' : null; })
        .filter(Boolean);
      meta = {
        drives: Array.from(new Set([...drives, ...envDrives])),
        locations: extractWindowsLocations(parsed.uninstall),
        shortcuts: extractShortcutDirs(parsed.shortcuts)
      };
    } catch (e) { meta = null; }
  }
  if (!meta) {
    meta = { drives: Array.from(new Set([...listWindowsDrivesFallback(), ...envDrives])), locations: [], shortcuts: [] };
  }
  metaCache.at = Date.now();
  metaCache.value = meta;
  return meta;
}

function listWindowsDrives(options) {
  return readWindowsMeta(options).drives.slice();
}
function readWindowsRegistryInstallDirs(options) {
  return readWindowsMeta(options).locations.slice();
}
function readWindowsShortcutTargets(options) {
  return readWindowsMeta(options).shortcuts.slice();
}

/* ------------------------------------------------------------------ *
 * Scanning directory trees
 * ------------------------------------------------------------------ */

/**
 * walkForApps(root, results, seen, options)
 * -----------------------------------------
 * درخت پوشه‌ای را تا عمق مشخص می‌گردد و هر پوشه‌ای که resources دارد را
 * probe می‌کند. از پوشه‌ی یک برنامه داخل‌تر نمی‌رود.
 *
 * options:
 *   maxDepth (پیش‌فرض ۳) — سطح ۰ خود ریشه است؛ با maxDepth=1 پوشه‌های
 *       سطح ۱ و ۲ بررسی می‌شوند (مثل Program Files\Vendor\App)
 *   maxEntries (سقف پوشه‌های پردازش‌شده)
 *   deadline (timestamp پایان اسکن)
 *   topSkip (Set نام پوشه‌های سطح-اول برای رد کردن)
 *   visited (Set مشترک) — تا یک پوشه در چند فراخوانی دوباره اسکن نشود
 */
function walkForApps(root, results, seen, options) {
  if (!root || !isDir(root)) return;
  const opts = options || {};
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 3;
  const maxEntries = opts.maxEntries || 5000;
  const deadline = opts.deadline || Infinity;
  const topSkip = opts.topSkip || null;
  const visited = opts.visited instanceof Set ? opts.visited : new Set();

  const realVisited = new Set();

  const probeAndPush = (candidateDir) => {
    const resolved = path.resolve(candidateDir);
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch (e) { /* keep resolved */ }
    const realK = realKey(real);
    if (realVisited.has(realK)) return;
    realVisited.add(realK);
    const info = candidateFromAppRoot(resolved, null);
    if (!info) return;
    const key = candidateKey(info);
    if (seen.has(key)) return;
    seen.add(key);
    results.push(info);
  };

  const rootResolved = path.resolve(root);
  if (isDir(path.join(rootResolved, 'resources'))) {
    probeAndPush(rootResolved);
    return;
  }

  const queue = [{ dir: rootResolved, depth: 0, name: path.basename(rootResolved) }];
  let head = 0;
  let processed = 0;
  while (head < queue.length) {
    if (processed >= maxEntries || Date.now() > deadline) break;
    const item = queue[head++];
    if (item.depth > maxDepth) continue;
    const dirK = realKey(item.dir);
    if (visited.has(dirK)) continue;
    visited.add(dirK);
    processed++;
    let entries = [];
    try { entries = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (e) { continue; }

    const next = [];
    for (const ent of entries) {
      if (!isDirectoryEntry(item.dir, ent)) continue;
      if (shouldSkipDir(ent.name, item.depth === 0, topSkip, ent)) continue;
      const child = path.join(item.dir, ent.name);
      if (isDir(path.join(child, 'resources'))) {
        probeAndPush(child);
        continue; // داخل پوشه‌ی نصب دنبال برنامه‌ی دیگری نگرد
      }
      if (item.depth < maxDepth) {
        next.push({ dir: child, depth: item.depth + 1, name: ent.name });
      } else {
        // آخرین سطح: بعضی برنامه‌ها (Squirrel مثل Slack/Discord/… یا نسخه‌دار)
        // ساختار <App>\app-<version>\resources\app.asar دارند.
        probeSquirrelChildren(child, probeAndPush);
      }
    }
    // اولویت: پوشه‌هایی که نامشان شبیه برنامه/Agent است زودتر بررسی شوند.
    if (next.length > 1) {
      next.sort((a, b) => priorityOf(a.name) - priorityOf(b.name) || String(a.name).localeCompare(String(b.name)));
    }
    for (const n of next) queue.push(n);
  }
}

/* اگر داخل پوشه‌ی داده‌شده زیرپوشه‌های app-<version> با resources باشد
 * (نصب‌های Squirrel/auto-update)، همان‌ها را به‌عنوان کاندید probe می‌کند. */
function probeSquirrelChildren(dir, probeAndPush) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    if (!isDirectoryEntry(dir, ent)) continue;
    if (!/^app[-.]?\d/i.test(ent.name)) continue;
    const child = path.join(dir, ent.name);
    if (isDir(path.join(child, 'resources'))) probeAndPush(child);
  }
}

/* ------------------------------------------------------------------ *
 * Default OS roots
 * ------------------------------------------------------------------ */
function windowsDefaultRoots() {
  const out = [];
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (isDir(resolved) && !out.some((x) => realKey(x) === realKey(resolved))) out.push(resolved);
  };
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    add(localAppData);
    add(path.join(localAppData, 'Programs'));
  }
  add(process.env.ProgramFiles);
  add(process.env['ProgramFiles(x86)']);
  add(process.env.ProgramW6432);
  return out;
}

/* پوشه‌های شخصی کاربر که ممکن است برنامه‌ی portable/Electron در آن‌ها باشد. */
function userDataRoots() {
  const out = [];
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (isDir(resolved) && !out.some((x) => realKey(x) === realKey(resolved))) out.push(resolved);
  };
  const home = os.homedir();
  if (home) {
    add(path.join(home, 'Applications'));
    add(path.join(home, 'Apps'));
    add(path.join(home, 'Programs'));
    add(path.join(home, 'Agents'));
    add(path.join(home, '.local', 'share'));
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Drive scanning (Windows auto — and testable on any platform)
 * ------------------------------------------------------------------ */
const DRIVE_BUDGET_MS = { perDrive: 2500, global: 7000, maxEntries: 2500, maxDepth: 3 };

/* نام‌های رایجِ ریشه‌ی درایو که اول از همه بررسی می‌شوند تا حتی با بودجه‌ی
 * محدود، ساختارهای معمول (Program Files، Apps، Agents، …) کامل گشته شوند. */
const COMMON_DRIVE_DIRS = [
  'Program Files', 'Program Files (x86)', 'Programs', 'Apps', 'Applications',
  'Agents', 'AI', 'AI Agents', 'Tools', 'Portable', 'Software', 'Dev'
];

function scanDrive(drive, results, seen, options) {
  if (!drive || !isDir(drive)) return;
  const opts = options || {};
  const systemDrive = String(process.env.SystemDrive || 'C:').toUpperCase();
  const resolvedDrive = path.resolve(drive);
  const isSystem = resolvedDrive.toUpperCase().startsWith(systemDrive);
  const isRealRoot = path.dirname(resolvedDrive) === resolvedDrive;
  const topSkip = (isSystem && isRealRoot) ? SYSTEM_TOP_SKIP : DATA_TOP_SKIP;
  const now = Date.now();
  const deadline = Math.min(now + (opts.perDriveBudgetMs || DRIVE_BUDGET_MS.perDrive), opts.globalDeadline || Infinity);
  const visited = opts.visited instanceof Set ? opts.visited : new Set();
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DRIVE_BUDGET_MS.maxDepth;

  // ۱) پوشه‌های آشنای ریشه‌ی درایو، اول و کامل (عمق ۲)
  if (isRealRoot) {
    for (const name of COMMON_DRIVE_DIRS) {
      if (Date.now() > deadline) break;
      const dir = path.join(resolvedDrive, name);
      if (!isDir(dir)) continue;
      walkForApps(dir, results, seen, {
        maxDepth: 2,
        maxEntries: 900,
        deadline: Math.min(deadline, Date.now() + 700),
        visited
      });
    }
  }

  // ۲) پیمایش خود درایو با بودجه‌ی باقی‌مانده
  if (Date.now() <= deadline) {
    walkForApps(resolvedDrive, results, seen, {
      maxDepth,
      maxEntries: opts.maxEntries || DRIVE_BUDGET_MS.maxEntries,
      deadline,
      topSkip,
      visited
    });
  }
}

/* ------------------------------------------------------------------ *
 * macOS / Linux
 * ------------------------------------------------------------------ */
function findMacApps(results, seen, options) {
  const bases = ['/Applications', path.join(os.homedir(), 'Applications'),
    '/System/Applications', '/usr/local/Applications'];
  for (const base of bases) {
    if (!isDir(base)) continue;
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (!/\.app$/i.test(ent.name)) continue;
      const appRoot = path.join(base, ent.name);
      const resourcesDir = path.join(appRoot, 'Contents', 'Resources');
      const probe = probeResourcesDir(resourcesDir);
      if (!probe) continue;
      const key = realKey(resourcesDir);
      if (seen.has(key)) continue;
      seen.add(key);
      const info = probe.manifest || {};
      results.push({
        appRoot,
        asar: probe.asarPath || null,
        kind: probe.kind,
        resourcesDir,
        appDir: probe.appDir || null,
        launcher: path.join(appRoot, 'Contents', 'MacOS', ent.name.replace(/\.app$/i, '')),
        name: info.productName || info.name || ent.name.replace(/\.app$/i, ''),
        version: info.version || null,
        main: info.main || null
      });
    }
  }
}

function findLinuxApps(results, seen, options) {
  const home = os.homedir();
  const roots = ['/opt', '/usr/lib', '/usr/share', path.join(home, '.local', 'share'),
    path.join(home, 'Applications'), path.join(home, 'Apps'),
    path.join(home, 'Programs'), '/snap'];
  for (const root of roots) {
    if (!isDir(root)) continue;
    walkForApps(root, results, seen, {
      maxDepth: 2,
      maxEntries: 1500,
      deadline: Date.now() + 1500,
      topSkip: DATA_TOP_SKIP
    });
  }
  // snap: /snap/<pkg>/current/resources/app.asar
  try {
    for (const snap of fs.readdirSync('/snap')) {
      const cur = path.join('/snap', snap, 'current');
      if (isDir(cur)) walkForApps(cur, results, seen, { maxDepth: 2, maxEntries: 600, deadline: Date.now() + 800 });
    }
  } catch (e) { /* no snap */ }
}

/* ------------------------------------------------------------------ *
 * Main entry
 * ------------------------------------------------------------------ */
function envScanRoots() {
  const raw = process.env.RTL_UNIVERSAL_SCAN_ROOTS || process.env.RTL_UNIVERSAL_SCAN_DIRS || '';
  return raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}

function envDrives() {
  const raw = process.env.RTL_UNIVERSAL_DRIVES || '';
  return raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}

function addCandidate(candidate, results, seen) {
  if (!candidate) return;
  const key = candidateKey(candidate);
  if (!key || seen.has(key)) return;
  seen.add(key);
  results.push(candidate);
}

function detectConfig(options) {
  const opts = options || {};
  return {
    platform: process.platform,
    onlyCustom: !!opts.onlyCustom || process.env.RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN === '1',
    deepDriveScan: opts.deepDriveScan !== false,
    registerRoots: opts.registerRoots !== false,
    drives: Array.isArray(opts.drives) ? opts.drives : [],
    roots: Array.isArray(opts.roots) ? opts.roots : [],
    envRoots: envScanRoots(),
    envDrives: envDrives()
  };
}

/* فقط داخل ریشه‌های داده‌شده اسکن می‌کند (بدون درایوهای خودکار/دفتر ثبت).
 * برای «افزودن مسیر» در پنل: کاربر یک پوشه یا درایو می‌دهد و می‌خواهیم بدانیم
 * چند برنامه داخلش هست. */
function scanInRoots(roots, options) {
  const opts = options || {};
  const results = [];
  const seen = new Set();
  const visited = new Set();
  for (const r of dedupePaths(roots || [])) {
    const appRoot = appRootFromPath(r);
    if (appRoot) addCandidate(candidateFromAppRoot(appRoot, null), results, seen);
    if (isDir(r)) {
      walkForApps(r, results, seen, {
        maxDepth: typeof opts.maxDepth === 'number' ? opts.maxDepth : 4,
        maxEntries: opts.maxEntries || 4000,
        deadline: Date.now() + (opts.budgetMs || 4000),
        topSkip: DATA_TOP_SKIP,
        visited
      });
    }
  }
  results.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return results;
}

/* کش اسکن: فراخوانی مکرر /api/state نباید هر بار کل درایوها را بگردد. */
const scanCache = { key: null, at: 0, list: null };

/**
 * detectApps(options)
 * -------------------
 * فهرست همه‌ی برنامه‌های Electron قابل‌پچ را برمی‌گرداند (پویا، بدون فهرست
 * اسم ثابت).
 *
 * options:
 *   deepDriveScan (bool, پیش‌فرض true) — اسکن همه‌ی درایوهای ویندوز
 *   registerRoots (bool, پیش‌فرض true) — خواندن دفتر ثبت و میان‌برهای ویندوز
 *   roots (string[], اختیاری) — مسیرهای دستی اضافی (مثلاً config.scanDirs)
 *   drives (string[], اختیاری) — ریشه‌ی درایوهای دلخواه (تست/حالت خاص)
 *   onlyCustom (bool) — فقط مسیرهای داده‌شده (تست‌ها/ابزار پرتابل)
 *   fresh (bool) — نادیده‌گرفتن کش
 */
function detectApps(options) {
  const opts = options || {};
  const cfg = detectConfig(opts);
  const cacheKey = JSON.stringify([
    cfg.platform, cfg.onlyCustom, cfg.deepDriveScan, cfg.registerRoots,
    cfg.drives, cfg.roots, cfg.envRoots, cfg.envDrives
  ]);
  const ttl = (() => {
    if (typeof opts.cacheTtlMs === 'number') return opts.cacheTtlMs;
    const envTtl = Number(process.env.RTL_UNIVERSAL_SCAN_CACHE_MS);
    if (Number.isFinite(envTtl) && envTtl >= 0) return envTtl;
    // کش طولانی: اسکن همه‌ی درایوها سنگین است و پنل هر چند ثانیه /api/state
    // صدا می‌زند. اسکن مجدد دستی (/api/scan)، افزودن/حذف مسیر یا تغییر
    // درایوها کش را باطل می‌کند.
    return 5 * 60 * 1000;
  })();
  if (!opts.fresh && scanCache.list && scanCache.key === cacheKey && Date.now() - scanCache.at < ttl) {
    return scanCache.list.slice();
  }

  const results = [];
  const seen = new Set();
  const visited = new Set();
  const push = (c) => addCandidate(c, results, seen);

  /* درایوهای خودکار ویندوز: همه‌ی درایوهای آماده (C، D، E، …). */
  const autoDrives = (cfg.platform === 'win32' && !cfg.onlyCustom && cfg.deepDriveScan)
    ? readWindowsMeta(opts).drives
    : [];

  /* مسیرهای ثبت‌شده در متغیرهای محیطی (برای تست/ابزار پرتابل) همیشه اسکن
   * می‌شوند — حتی در حالت onlyCustom. RTL_UNIVERSAL_SCAN_ROOTS جای
   * RTL_UNIVERSAL_DISABLE_DEFAULT_SCAN را برای تست‌های ایزوله می‌گیرد. */
  for (const extra of cfg.envRoots) {
    const appRoot = appRootFromPath(extra);
    if (appRoot) push(candidateFromAppRoot(appRoot, null));
    if (isDir(extra)) {
      walkForApps(extra, results, seen, { maxDepth: 4, maxEntries: 4000, deadline: Date.now() + 3000, topSkip: DATA_TOP_SKIP, visited });
    }
  }

  if (!cfg.onlyCustom) {
    if (cfg.platform === 'darwin') {
      findMacApps(results, seen, opts);
    } else if (cfg.platform === 'win32') {
      /* ۱) مسیرهای استاندارد سیستم‌عامل */
      const localAppData = process.env.LOCALAPPDATA ? realKey(process.env.LOCALAPPDATA) : null;
      const standardDeadline = Date.now() + 2500;
      for (const base of windowsDefaultRoots()) {
        const isLocalRoot = localAppData && realKey(base) === localAppData;
        const isLocalPrograms = localAppData && realKey(base) === realKey(path.join(process.env.LOCALAPPDATA, 'Programs'));
        walkForApps(base, results, seen, {
          // LOCALAPPDATA خودش پر از پوشه‌های سیستمی/بزرگ است؛ فقط فرزندان مستقیمش
          // بررسی می‌شوند (به‌علاوه‌ی app-<version>های Squirrel). Program Filesها
          // و Programs تا یک سطح داخل‌تر (Vendor\App) می‌روند.
          maxDepth: isLocalRoot ? 0 : 1,
          maxEntries: isLocalPrograms ? 2000 : 3000,
          deadline: Math.min(standardDeadline, Date.now() + 1200),
          topSkip: isLocalRoot ? new Set(['temp', 'packages', 'microsoft', 'google', 'electron', 'npm-cache', 'crashdumps', 'connecteddevicesplatform']) : null,
          visited
        });
      }
      /* ۲) فهرست نرم‌افزارهای نصب‌شده: دفاتر ثبت + Start Menu/Desktop shortcuts */
      if (cfg.registerRoots) {
        const meta = readWindowsMeta(opts);
        for (const dir of [...meta.locations, ...meta.shortcuts]) {
          const appRoot = appRootFromPath(dir);
          if (appRoot) {
            push(candidateFromAppRoot(appRoot, null));
            continue;
          }
          // بعضی InstallLocationها پوشه‌ی والدِ چند برنامه‌اند (مثلاً D:\Agents)
          if (isDir(dir)) {
            walkForApps(dir, results, seen, {
              maxDepth: 1, maxEntries: 600, deadline: Date.now() + 500, topSkip: DATA_TOP_SKIP, visited
            });
          }
        }
      }
      /* ۳) پوشه‌های شخصی کاربر (نصب‌های per-user بیرون از LOCALAPPDATA) */
      for (const dir of userDataRoots()) {
        walkForApps(dir, results, seen, { maxDepth: 1, maxEntries: 1200, deadline: Date.now() + 800, topSkip: DATA_TOP_SKIP, visited });
      }
    } else {
      findLinuxApps(results, seen, opts);
    }
  }

  /* ۴) همه‌ی درایوها: خودکار (ویندوز) + صریح (options.drives / env) — این
   *    بخش برنامه‌های منتقل‌شده به درایو دیگر را پیدا می‌کند. حتی در حالت
   *    onlyCustom هم درایوهای صریح اسکن می‌شوند تا تست/ابزار پرتابل بتواند. */
  const drives = dedupePaths([...autoDrives, ...cfg.drives, ...cfg.envDrives]);
  if (drives.length) {
    const globalDeadline = Date.now() + DRIVE_BUDGET_MS.global;
    for (const drive of drives) {
      if (Date.now() > globalDeadline) break;
      scanDrive(drive, results, seen, Object.assign(withDriveOpts(opts, globalDeadline), { visited }));
    }
  }

  /* ۵) مسیرهای اضافی کاربر/پنل (config.scanDirs) — هر کدام می‌تواند exe،
   *    پوشه‌ی نصب، یا پوشه‌ی والدِ چند برنامه باشد. */
  for (const extra of cfg.roots) {
    if (!extra) continue;
    const appRoot = appRootFromPath(extra);
    if (appRoot) push(candidateFromAppRoot(appRoot, null));
    if (isDir(extra)) {
      walkForApps(extra, results, seen, { maxDepth: 4, maxEntries: 4000, deadline: Date.now() + 3000, topSkip: DATA_TOP_SKIP, visited });
    }
  }

  const list = results.filter((c) => c && c.appRoot);
  list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  scanCache.key = cacheKey;
  scanCache.at = Date.now();
  scanCache.list = list;
  return list.slice();
}

function withDriveOpts(options, globalDeadline) {
  return {
    perDriveBudgetMs: Math.max(300, Math.min(DRIVE_BUDGET_MS.perDrive, globalDeadline - Date.now())),
    maxDepth: options && typeof options.maxDepth === 'number' ? options.maxDepth : DRIVE_BUDGET_MS.maxDepth,
    maxEntries: options && options.maxEntries ? options.maxEntries : DRIVE_BUDGET_MS.maxEntries,
    globalDeadline
  };
}

/* پاک‌کردن کش اسکن (بعد از پچ/اضافه‌کردن مسیر یا دکمه‌ی اسکن مجدد). */
function invalidateScanCache() {
  scanCache.key = null; scanCache.at = 0; scanCache.list = null;
  metaCache.at = 0; metaCache.value = null;
}

/* نسخه‌ی async برای پنل: کار سنگین را در tick بعدی انجام می‌دهد تا پاسخ
 * HTTP اولیه سریع برگردد، و در پایان همان خروجی detectApps را می‌دهد. */
function detectAppsAsync(options) {
  return new Promise((resolve) => {
    setImmediate(() => {
      let list = [];
      try { list = detectApps(options); } catch (e) { list = []; }
      resolve(list);
    });
  });
}

module.exports = {
  detectApps,
  detectAppsAsync,
  scanInRoots,
  probeResourcesDir,
  findUnpackedResourcesDir,
  candidateFromAppRoot,
  candidateKey,
  appRootFromPath,
  walkForApps,
  scanDrive,
  listWindowsDrives,
  windowsDefaultRoots,
  userDataRoots,
  envScanRoots,
  envDrives,
  findMacApps,
  findLinuxApps,
  realKey,
  findLauncherExe,
  extractWindowsLocations,
  readWindowsMeta,
  readWindowsRegistryInstallDirs,
  readWindowsShortcutTargets,
  extractShortcutDirs,
  invalidateScanCache,
  isDir,
  isFile,
  SKIP_DIR_NAMES,
  SYSTEM_TOP_SKIP,
  DATA_TOP_SKIP
};
