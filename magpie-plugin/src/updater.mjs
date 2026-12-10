/**
 * updater.mjs — 插件在线检查更新与一键升级模块（零外部依赖，兼容 Node >=18 与 Bun）
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const DEFAULT_GITHUB_REPO = 'suimi8/mistral-toolbox';
const DEFAULT_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SAFE_UPDATE_ITEMS = [
  'index.mjs',
  'package.json',
  'README.md',
  'LICENSE',
  'selftest.mjs',
  'gateway_e2e.mjs',
  'mcp-call.mjs',
  'src',
  'tools',
  'test',
];

export function getLocalPluginVersion(pluginDir = DEFAULT_PLUGIN_DIR) {
  try {
    const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
    return String(pkg?.version || '0.0.0').trim();
  } catch {
    return '0.0.0';
  }
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export async function checkForPluginUpdate({
  pluginDir = DEFAULT_PLUGIN_DIR,
  repo = DEFAULT_GITHUB_REPO,
  fetchFn = globalThis.fetch,
  timeoutMs = 12000,
} = {}) {
  const currentVersion = getLocalPluginVersion(pluginDir);
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': `magpie-provider-mistral-pool/${currentVersion}`,
  };

  let latestVersion = null;
  let releaseUrl = `https://github.com/${repo}/releases`;
  let releaseNotes = '';
  let publishedAt = null;
  let downloadUrl = null;
  let source = 'github-release';

  try {
    const r = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) {
      const rel = await r.json();
      latestVersion = String(rel?.tag_name || '').replace(/^v/i, '').trim() || null;
      releaseUrl = rel?.html_url || releaseUrl;
      releaseNotes = String(rel?.body || '').trim();
      publishedAt = rel?.published_at || null;
      const assets = Array.isArray(rel?.assets) ? rel.assets : [];
      const zipAsset = assets.find((a) => /\.zip$/i.test(String(a?.name || '')) && /mistral-pool/i.test(String(a?.name || '')));
      downloadUrl = zipAsset?.browser_download_url || rel?.zipball_url || null;
    }
  } catch {}

  if (!latestVersion) {
    source = 'github-main';
    const r2 = await fetchFn(`https://raw.githubusercontent.com/${repo}/main/magpie-plugin/package.json`, {
      headers: { 'user-agent': headers['user-agent'] },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r2.ok) {
      throw new Error(`检查更新失败（GitHub 返回 HTTP ${r2.status}）`);
    }
    const pkg = await r2.json();
    latestVersion = String(pkg?.version || '').trim();
    releaseUrl = `https://github.com/${repo}`;
    downloadUrl = `https://codeload.github.com/${repo}/zip/refs/heads/main`;
  }

  return {
    ok: true,
    repo,
    source,
    currentVersion,
    latestVersion,
    hasUpdate: Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0),
    releaseUrl,
    releaseNotes,
    publishedAt,
    downloadUrl,
    checkedAt: new Date().toISOString(),
  };
}

function findExtractedPluginRoot(extractDir) {
  const directPkg = join(extractDir, 'package.json');
  if (existsSync(directPkg)) return extractDir;

  const entries = readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of entries) {
    const sub = join(extractDir, d.name);
    if (existsSync(join(sub, 'package.json')) && existsSync(join(sub, 'index.mjs'))) {
      return sub;
    }
    const nested = join(sub, 'magpie-plugin');
    if (existsSync(join(nested, 'package.json')) && existsSync(join(nested, 'index.mjs'))) {
      return nested;
    }
  }
  return null;
}

function runExtractCmd(cmd, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.once('error', rejectPromise);
    child.once('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${cmd} 退出码 ${code}: ${err.slice(0, 200)}`));
    });
  });
}

/** 零外部依赖纯 Node.js ZIP 解压（支持 Store/Deflate，兼容最小化 Linux/Alpine 容器） */
export function extractZipPureNode(zipPath, destDir) {
  const buf = readFileSync(zipPath);
  const rootDest = resolve(destDir);
  mkdirSync(rootDest, { recursive: true });

  // 查找 End of Central Directory (PK\x05\x06)
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('无效 ZIP 文件（缺少 EOCD 标记）');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdOff + 46 > buf.length || buf.readUInt32LE(cdOff) !== 0x02014b50) {
      throw new Error('无效 ZIP 中央目录结构');
    }
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const entryName = buf.toString('utf8', cdOff + 46, cdOff + 46 + nameLen);
    cdOff += 46 + nameLen + extraLen + commentLen;

    const cleanRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const outPath = resolve(rootDest, cleanRel);
    if (!outPath.startsWith(rootDest)) continue;

    if (cleanRel.endsWith('/')) {
      mkdirSync(outPath, { recursive: true });
      continue;
    }

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`无效 ZIP 本地文件头: ${entryName}`);
    }
    const lfNameLen = buf.readUInt16LE(localOff + 26);
    const lfExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lfNameLen + lfExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compSize);

    let fileData;
    if (method === 0) {
      fileData = rawData;
    } else if (method === 8) {
      fileData = inflateRawSync(rawData);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法: ${method} (${entryName})`);
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, fileData);
  }
}

async function extractArchive(zipPath, destDir) {
  if (process.platform === 'win32') {
    try {
      await runExtractCmd('C:\\Windows\\System32\\tar.exe', ['-xf', zipPath, '-C', destDir]);
      return;
    } catch {
      extractZipPureNode(zipPath, destDir);
      return;
    }
  }
  // Linux / macOS: 优先 unzip -> python3 -m zipfile -> 纯 Node.js 内置 ZIP 解压（彻底规避 GNU/BusyBox tar 不支持 zip 的 invalid tar magic）
  const candidates = [
    ['unzip', ['-o', '-q', zipPath, '-d', destDir]],
    ['python3', ['-m', 'zipfile', '-e', zipPath, destDir]],
    ['python', ['-m', 'zipfile', '-e', zipPath, destDir]],
  ];
  let lastErr = null;
  for (const [cmd, args] of candidates) {
    try {
      await runExtractCmd(cmd, args);
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  try {
    extractZipPureNode(zipPath, destDir);
  } catch (e) {
    throw new Error(`解压更新包失败: ${e.message}${lastErr ? ` (${lastErr.message})` : ''}`);
  }
}

export async function applyPluginUpdate({
  pluginDir = DEFAULT_PLUGIN_DIR,
  repo = DEFAULT_GITHUB_REPO,
  downloadUrl = null,
  fetchFn = globalThis.fetch,
  timeoutMs = 60000,
  onProgress = null,
} = {}) {
  const emit = (step, percent, message, extra = {}) => {
    try { onProgress?.({ step, percent, message, ...extra }); } catch {}
  };
  const previousVersion = getLocalPluginVersion(pluginDir);
  let targetUrl = downloadUrl;
  let expectedVersion = null;
  if (!targetUrl) {
    emit('check', 10, '正在检查 GitHub 最新版本信息...');
    const info = await checkForPluginUpdate({ pluginDir, repo, fetchFn, timeoutMs: 15000 });
    targetUrl = info.downloadUrl || `https://codeload.github.com/${repo}/zip/refs/heads/main`;
    expectedVersion = info.latestVersion;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'mistral-plugin-update-'));
  try {
    const zipPath = join(tmp, 'update.zip');
    const extractDir = join(tmp, 'extracted');
    emit('download', 25, `正在下载更新包 ${expectedVersion ? `v${expectedVersion}` : ''}...`);
    const res = await fetchFn(targetUrl, {
      headers: { 'user-agent': `magpie-provider-mistral-pool/${previousVersion}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`下载更新包失败（HTTP ${res.status}）`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) {
      throw new Error(`更新包体积异常（${buf.length} 字节）`);
    }
    writeFileSync(zipPath, buf);
    emit('extract', 60, `下载完成（${(buf.length / 1024).toFixed(1)} KB），正在解压更新包...`, {
      downloadedBytes: buf.length,
      totalBytes: buf.length,
    });

    const fsMod = await import('node:fs');
    fsMod.mkdirSync(extractDir, { recursive: true });
    await extractArchive(zipPath, extractDir);

    const srcRoot = findExtractedPluginRoot(extractDir);
    if (!srcRoot) {
      throw new Error('更新包内未找到有效的 magpie-plugin 目录结构');
    }

    emit('copy', 80, '正在覆盖更新插件代码（完整保留 accounts.json 等本地数据）...');
    const updatedFiles = [];
    for (const item of SAFE_UPDATE_ITEMS) {
      const from = join(srcRoot, item);
      if (!existsSync(from)) continue;
      const to = join(pluginDir, item);
      cpSync(from, to, { recursive: true, force: true });
      updatedFiles.push(item);
    }

    const updatedVersion = getLocalPluginVersion(pluginDir) || expectedVersion || previousVersion;
    emit('done', 100, `更新完成：v${previousVersion} → v${updatedVersion}`);
    return {
      ok: true,
      previousVersion,
      updatedVersion,
      updatedFiles,
      pluginDir,
      restartRequired: true,
      updatedAt: new Date().toISOString(),
    };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

export function scheduleSelfRestart(delayMs = 600) {
  const script = process.argv[1];
  if (!script) return false;
  setTimeout(() => {
    try {
      const child = spawn(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref?.();
    } catch {}
    process.exit(0);
  }, delayMs).unref?.();
  return true;
}
