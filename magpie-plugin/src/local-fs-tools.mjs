/**
 * local-fs-tools.mjs — 内置零依赖本地文件系统工具集（同时供 Magpie 插件托管工具与 MCP 服务复用）
 *
 * 工具清单:
 *   - fs_read_file     读取文本文件（支持起止行号与最大字节截断）
 *   - fs_write_file    写入或追加文件（自动建父目录）
 *   - fs_edit_file     精确字符串替换（单处唯一匹配或 replace_all）
 *   - fs_list_dir      列出目录内容（支持递归深度、隐藏文件过滤）
 *   - fs_search_files  按通配符（glob）查找文件名或正则/子串（grep）检索文件内容
 *   - fs_mkdir         递归创建目录
 *   - fs_delete        删除文件或目录（禁止删除磁盘/系统根目录）
 *   - fs_stat          查询路径元信息（存在性、类型、大小、修改时间）
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

const DEFAULT_READ_MAX_BYTES = 262144;
const DEFAULT_GREP_FILE_MAX_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist-release']);

export function parseAllowedRoots(rootsInput) {
  let list = [];
  if (Array.isArray(rootsInput)) {
    list = rootsInput.map((x) => String(x || '').trim()).filter(Boolean);
  } else if (typeof rootsInput === 'string' && rootsInput.trim()) {
    // Windows 盘符路径含冒号 ":"，因此仅按 ";" 或 "," 切分
    list = rootsInput.split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  } else if (typeof process !== 'undefined' && process.env?.MISTRAL_FS_ROOTS) {
    list = String(process.env.MISTRAL_FS_ROOTS)
      .split(/[;,]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [...new Set(list.map((p) => resolve(p)))];
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function isWithinRoot(targetPath, rootPath) {
  const t = normCase(resolve(targetPath));
  const r = normCase(resolve(rootPath));
  if (t === r) return true;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return t.startsWith(prefix);
}

export function resolveCheckedPath(rawPath, opts = {}) {
  const s = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!s) throw new Error('参数 path 不能为空');
  if (s.includes('\0')) throw new Error('路径包含非法空字节');
  const roots = parseAllowedRoots(opts.roots);
  const abs = isAbsolute(s) || !roots.length ? resolve(s) : resolve(roots[0], s);
  if (roots.length && !roots.some((r) => isWithinRoot(abs, r))) {
    throw new Error(`路径越界：${abs} 不在允许目录（${roots.join('; ')}）内`);
  }
  return abs;
}

export function isFilesystemRoot(absPath) {
  const r = resolve(absPath);
  const parsed = parse(r);
  return normCase(r) === normCase(parsed.root);
}

function globToRegExp(pattern, caseSensitive = false) {
  let src = String(pattern || '*').trim().replace(/\\/g, '/');
  if (!src) src = '*';
  let re = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        if (src[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  const hasSlash = src.includes('/');
  return new RegExp(hasSlash ? `^${re}$` : `(?:^|/)${re}$`, caseSensitive ? '' : 'i');
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export const LOCAL_FS_TOOL_DEFS = [
  {
    name: 'fs_read_file',
    description: '读取本机文件（UTF-8 文本），支持 startLine / endLine 分页读取与 maxBytes 限制。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要读取的文件路径（绝对路径或相对根目录路径）' },
        startLine: { type: 'integer', description: '起始行号（从 1 开始，可选）' },
        endLine: { type: 'integer', description: '结束行号（包含，可选）' },
        maxBytes: { type: 'integer', description: '最大读取字节数（默认 262144）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_write_file',
    description: '写入或追加内容到本机文件（UTF-8，自动创建父目录）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        content: { type: 'string', description: '要写入的完整文本内容' },
        append: { type: 'boolean', description: '是否追加到文件末尾（默认 false 覆盖写入）' },
        createDirs: { type: 'boolean', description: '父目录不存在时是否自动创建（默认 true）' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'fs_edit_file',
    description: '对本机文本文件执行精确字符串替换（默认要求 old_string 唯一匹配，replace_all=true 可全部替换）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要编辑的文件路径' },
        old_string: { type: 'string', description: '要查找并替换的原始片段（非空）' },
        new_string: { type: 'string', description: '替换后的新内容' },
        replace_all: { type: 'boolean', description: '是否替换全部匹配项（默认 false）' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'fs_list_dir',
    description: '列出本机目录中的文件与子目录（支持递归深度、条目上限、隐藏文件过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径' },
        recursive: { type: 'boolean', description: '是否递归子目录（默认 false）' },
        maxDepth: { type: 'integer', description: '递归最大深度（默认 2）' },
        maxEntries: { type: 'integer', description: '最多返回条目数（默认 200）' },
        includeHidden: { type: 'boolean', description: '是否包含以 . 开头的隐藏项（默认 false）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_search_files',
    description: '在指定目录检索文件：mode="glob" 按文件名/路径通配符查找；mode="grep" 按关键词或正则检索文件内容。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '搜索起始目录（或单个文件）' },
        pattern: { type: 'string', description: '通配符模式（如 **/*.mjs）或检索文本/正则' },
        mode: { type: 'string', enum: ['glob', 'grep'], description: '检索模式：glob 或 grep（默认 glob）' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写（默认 false）' },
        maxResults: { type: 'integer', description: '最大返回条数（默认 100）' },
      },
      required: ['path', 'pattern'],
    },
  },
  {
    name: 'fs_mkdir',
    description: '在本机递归创建目录。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要创建的目录路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_delete',
    description: '删除本机文件或目录（禁止删除系统盘符/根目录；删除非空目录需传 recursive=true）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要删除的文件或目录路径' },
        recursive: { type: 'boolean', description: '是否递归删除目录（默认 false）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_stat',
    description: '查询本机文件或目录的状态与元信息（是否存在、类型、字节大小、修改时间）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标路径' },
      },
      required: ['path'],
    },
  },
];

export async function executeLocalFsTool(name, rawArgs = {}, opts = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  switch (name) {
    case 'fs_read_file': {
      const target = resolveCheckedPath(args.path, opts);
      const st = statSync(target);
      if (st.isDirectory()) throw new Error(`目标是目录而非文件: ${target}`);
      const maxBytes = Math.min(2 * 1024 * 1024, Math.max(256, Number(args.maxBytes) || DEFAULT_READ_MAX_BYTES));
      const buf = readFileSync(target);
      const sliceBuf = buf.length > maxBytes && args.startLine == null && args.endLine == null
        ? buf.subarray(0, maxBytes)
        : buf;
      const fullText = sliceBuf.toString('utf8');
      const lines = fullText.split(/\r?\n/);
      const totalLines = lines.length;
      const hasRange = args.startLine != null || args.endLine != null;
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(totalLines, Number(args.endLine) || totalLines);
      let outText = hasRange ? lines.slice(start - 1, Math.max(start - 1, end)).join('\n') : fullText;
      let truncated = buf.length > sliceBuf.length;
      if (Buffer.byteLength(outText, 'utf8') > maxBytes) {
        outText = Buffer.from(outText, 'utf8').subarray(0, maxBytes).toString('utf8');
        truncated = true;
      }
      return {
        path: target,
        sizeBytes: st.size,
        totalLines,
        startLine: start,
        endLine: Math.max(start, end),
        truncated,
        content: outText,
      };
    }

    case 'fs_write_file': {
      const target = resolveCheckedPath(args.path, opts);
      if (typeof args.content !== 'string') throw new Error('参数 content 必须是字符串');
      const createDirs = args.createDirs !== false;
      if (createDirs) mkdirSync(dirname(target), { recursive: true });
      const bytesWritten = Buffer.byteLength(args.content, 'utf8');
      if (args.append === true) {
        appendFileSync(target, args.content, 'utf8');
      } else {
        writeFileSync(target, args.content, 'utf8');
      }
      return {
        ok: true,
        path: target,
        bytesWritten,
        mode: args.append === true ? 'append' : 'overwrite',
      };
    }

    case 'fs_edit_file': {
      const target = resolveCheckedPath(args.path, opts);
      const oldStr = typeof args.old_string === 'string' ? args.old_string : '';
      const newStr = typeof args.new_string === 'string' ? args.new_string : null;
      if (!oldStr) throw new Error('参数 old_string 不能为空');
      if (newStr == null) throw new Error('参数 new_string 必须是字符串');
      const src = readFileSync(target, 'utf8');
      if (!src.includes(oldStr)) throw new Error(`未在文件中找到匹配片段: ${target}`);
      let count = 0;
      let idx = 0;
      while ((idx = src.indexOf(oldStr, idx)) >= 0) {
        count++;
        idx += oldStr.length;
        if (count > 1 && args.replace_all !== true) {
          throw new Error(`old_string 在文件中匹配了多处（至少 ${count} 处），请提供更长的上下文或传入 replace_all=true`);
        }
      }
      const next = args.replace_all === true ? src.split(oldStr).join(newStr) : src.replace(oldStr, newStr);
      writeFileSync(target, next, 'utf8');
      return { ok: true, path: target, replacements: count };
    }

    case 'fs_list_dir': {
      const rootDir = resolveCheckedPath(args.path, opts);
      const st = statSync(rootDir);
      if (!st.isDirectory()) throw new Error(`目标不是目录: ${rootDir}`);
      const recursive = args.recursive === true;
      const maxDepth = Math.min(8, Math.max(1, Number(args.maxDepth) || 2));
      const maxEntries = Math.min(2000, Math.max(1, Number(args.maxEntries) || 200));
      const includeHidden = args.includeHidden === true;
      const entries = [];
      let truncated = false;

      const walk = (dir, depth) => {
        if (entries.length >= maxEntries) { truncated = true; return; }
        let items = [];
        try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const it of items) {
          if (entries.length >= maxEntries) { truncated = true; return; }
          if (!includeHidden && it.name.startsWith('.')) continue;
          const full = join(dir, it.name);
          const rel = relative(rootDir, full).replace(/\\/g, '/');
          const type = it.isDirectory() ? 'directory' : (it.isSymbolicLink() ? 'symlink' : 'file');
          let size = undefined;
          if (type === 'file') {
            try { size = statSync(full).size; } catch {}
          }
          entries.push({ name: it.name, relativePath: rel || it.name, path: full, type, ...(size != null ? { size } : {}) });
          if (recursive && type === 'directory' && depth < maxDepth && !SKIP_DIRS.has(it.name)) {
            walk(full, depth + 1);
          }
        }
      };
      walk(rootDir, 1);
      return { path: rootDir, count: entries.length, truncated, entries };
    }

    case 'fs_search_files': {
      const base = resolveCheckedPath(args.path, opts);
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      if (!pattern) throw new Error('参数 pattern 不能为空');
      const mode = args.mode === 'grep' ? 'grep' : 'glob';
      const caseSensitive = args.caseSensitive === true;
      const maxResults = Math.min(500, Math.max(1, Number(args.maxResults) || 100));
      const results = [];
      let truncated = false;

      if (mode === 'glob') {
        const re = globToRegExp(pattern, caseSensitive);
        const walk = (dir) => {
          if (results.length >= maxResults) { truncated = true; return; }
          let items = [];
          try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const it of items) {
            if (results.length >= maxResults) { truncated = true; return; }
            if (it.isDirectory() && SKIP_DIRS.has(it.name)) continue;
            const full = join(dir, it.name);
            const rel = relative(base, full).replace(/\\/g, '/');
            if (re.test(rel) || re.test(it.name)) {
              results.push({ path: full, relativePath: rel, type: it.isDirectory() ? 'directory' : 'file' });
            }
            if (it.isDirectory()) walk(full);
          }
        };
        const st = statSync(base);
        if (st.isDirectory()) walk(base);
        else if (globToRegExp(pattern, caseSensitive).test(base)) results.push({ path: base, relativePath: base, type: 'file' });
        return { path: base, mode, pattern, count: results.length, truncated, results };
      }

      // mode === 'grep'
      let re;
      try {
        re = new RegExp(pattern, caseSensitive ? '' : 'i');
      } catch {
        const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp(esc, caseSensitive ? '' : 'i');
      }
      const scanFile = (filePath) => {
        if (results.length >= maxResults) { truncated = true; return; }
        let st;
        try { st = statSync(filePath); } catch { return; }
        if (!st.isFile() || st.size > DEFAULT_GREP_FILE_MAX_BYTES) return;
        let buf;
        try { buf = readFileSync(filePath); } catch { return; }
        if (isLikelyBinary(buf)) return;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            results.push({
              path: filePath,
              relativePath: relative(base, filePath).replace(/\\/g, '/') || filePath,
              line: i + 1,
              text: lines[i].slice(0, 400),
            });
            if (results.length >= maxResults) { truncated = true; return; }
          }
        }
      };
      const walkGrep = (dir) => {
        if (results.length >= maxResults) { truncated = true; return; }
        let items = [];
        try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const it of items) {
          if (results.length >= maxResults) { truncated = true; return; }
          if (it.isDirectory() && SKIP_DIRS.has(it.name)) continue;
          const full = join(dir, it.name);
          if (it.isDirectory()) walkGrep(full);
          else if (it.isFile()) scanFile(full);
        }
      };
      const st = statSync(base);
      if (st.isDirectory()) walkGrep(base);
      else scanFile(base);
      return { path: base, mode, pattern, count: results.length, truncated, results };
    }

    case 'fs_mkdir': {
      const target = resolveCheckedPath(args.path, opts);
      mkdirSync(target, { recursive: true });
      return { ok: true, path: target };
    }

    case 'fs_delete': {
      const target = resolveCheckedPath(args.path, opts);
      if (isFilesystemRoot(target)) {
        throw new Error(`安全拒绝：禁止删除系统根目录 ${target}`);
      }
      if (!existsSync(target)) throw new Error(`路径不存在: ${target}`);
      const st = statSync(target);
      if (st.isDirectory() && args.recursive !== true) {
        throw new Error(`目标是目录，删除请显式传入 recursive=true: ${target}`);
      }
      rmSync(target, { recursive: args.recursive === true, force: false });
      return { ok: true, path: target };
    }

    case 'fs_stat': {
      const target = resolveCheckedPath(args.path, opts);
      if (!existsSync(target)) {
        return { path: target, exists: false };
      }
      const st = statSync(target);
      return {
        path: target,
        exists: true,
        type: st.isDirectory() ? 'directory' : (st.isSymbolicLink() ? 'symlink' : 'file'),
        sizeBytes: st.size,
        mtime: st.mtime.toISOString(),
        ctime: st.ctime.toISOString(),
      };
    }

    default:
      throw new Error(`未知本地文件工具: ${name}`);
  }
}

/** 转为 Magpie 插件 hooks.tool 格式 */
export function createMagpieFsTools(opts = {}) {
  const out = {};
  for (const def of LOCAL_FS_TOOL_DEFS) {
    out[def.name] = {
      description: def.description,
      args: def.inputSchema,
      async execute(args = {}) {
        const res = await executeLocalFsTool(def.name, args, opts);
        return JSON.stringify(res, null, 2);
      },
    };
  }
  return out;
}
