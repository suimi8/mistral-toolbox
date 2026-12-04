/**
 * usage.mjs — Magpie auth.usage 钩子：
 *   - 直连模式：探测账号 user.session + billing.budget（10 分钟缓存），展示套餐与月度额度；
 *   - 反代池模式：结合 /admin/pool 与 accounts.json，按 Pro / Free 分档统计额度，
 *     自动剔除已失效账号并避免返回过期 resetsAt（防止显示 0001-01-01），过期时按需后台/即时轻探刷新。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchBudget, fetchSession } from './mistral-api.mjs';
import { cookieOf } from './pool-engine.mjs';

const cache = new Map();
let CACHE_TTL_MS = 10 * 60 * 1000;

export function setUsageCacheTtl(ms) {
  if (Number.isFinite(ms) && ms >= 0) CACHE_TTL_MS = ms;
}

export function clearUsageCache() {
  cache.clear();
}

function keyFingerprint(secret) {
  return createHash('sha256').update(String(secret || '')).digest('hex').slice(0, 16);
}

/** 把可能过期的 reset_at 规范化到未来月度窗口（保证不给 magpie 返回过去时间） */
export function normalizeFutureReset(rawResetAt, now = Date.now()) {
  if (!rawResetAt) return undefined;
  const t = typeof rawResetAt === 'number' ? rawResetAt : Date.parse(String(rawResetAt));
  if (!Number.isFinite(t) || t <= 0) return undefined;
  if (t > now) return t;
  // 按 UTC 月初向前滚动至下一个未来重置点（防止返回过去时间被置为 0001-01-01）
  const d = new Date(t);
  let guard = 0;
  while (d.getTime() <= now && guard++ < 36) {
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return d.getTime() > now ? d.getTime() : undefined;
}

/** 直连单账号探测（10 分钟缓存，绝不抛出） */
export async function probeDirectUsage(cookie, opts = {}) {
  const fp = keyFingerprint(cookie);
  const hit = cache.get(fp);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;

  const result = { plan: 'Mistral Le Chat', windows: [] };
  try {
    const [sessR, budgetR] = await Promise.allSettled([
      fetchSession(cookie, { timeoutMs: 8000, proxy: opts.proxy }),
      fetchBudget(cookie, { timeoutMs: 8000, proxy: opts.proxy }),
    ]);
    if (sessR.status === 'fulfilled' && sessR.value) {
      const s = sessR.value;
      result.plan = s.isLeChatPro ? `Le Chat Pro (${s.leChatPlan || 'PRO'})` : `Le Chat Free (${s.leChatPlan || 'FREE'})`;
    }
    if (budgetR.status === 'fulfilled' && budgetR.value && typeof budgetR.value === 'object') {
      const b = budgetR.value;
      const pct = Number(b.usage_percentage ?? 0);
      const resetsAt = normalizeFutureReset(b.reset_at);
      result.windows.push({
        name: '月度额度',
        used: Math.min(100, Math.max(0, Math.round(pct))),
        ...(resetsAt ? { resetsAt, span: 30 * 24 * 3600 } : {}),
      });
    } else if (budgetR.status === 'rejected') {
      result.error = String(budgetR.reason?.message || budgetR.reason).slice(0, 180);
    }
  } catch (e) {
    result.error = String(e?.message || e).slice(0, 180);
  }

  if (!result.error) cache.set(fp, { at: Date.now(), result });
  return result;
}

function summarizeGroupWindow(name, list, now) {
  const pcts = [];
  const resets = [];
  for (const acc of list) {
    const b = acc?.budget;
    if (!b || typeof b.usage_percentage !== 'number') continue;
    const rawReset = Date.parse(b.reset_at || '');
    // 若本地记录重置时间已过期，说明 usage_percentage 是上月旧值；若仍有数值则仅当未过期或已刷新时计入
    if (Number.isFinite(rawReset) && rawReset <= now) continue;
    pcts.push(b.usage_percentage);
    if (Number.isFinite(rawReset)) resets.push(rawReset);
  }
  if (!pcts.length) return null;
  const used = Math.min(100, Math.max(0, Math.round(pcts.reduce((s, x) => s + x, 0) / pcts.length)));
  const resetsAt = resets.length ? Math.min(...resets) : undefined;
  return {
    name,
    used,
    ...(resetsAt ? { resetsAt, span: 30 * 24 * 3600 } : {}),
  };
}

/** 代理池模式 usage：先读 /admin/pool，再按 Pro/Free 聚合 accounts.json（必要时轻量探测刷新过期样本） */
export async function probePoolUsage({ base, headers = {}, projectDir = null, accountsFile = null, poolStatusOverride = null, liveProbe = true, proxy = undefined } = {}) {
  let plan = 'Le Chat 账号池';
  const formatPoolPlan = (p) => {
    const parts = [
      `Pro ${p.proAvailable ?? '?'}${p.proCount != null ? `/${p.proCount}` : ''}`,
      `Free ${p.freeAvailable ?? '?'}${p.freeCount != null ? `/${p.freeCount}` : ''}`,
    ];
    if (p.blocked) parts.push(`冷却 ${p.blocked}`);
    if (p.proOnly) parts.push('仅Pro');
    else if ((p.poolStrategy || p.strategy) === 'round-robin') parts.push('混合轮询');
    else if (p.poolStrategy || p.strategy) parts.push('Pro优先');
    return `Le Chat 池 · ${parts.join(' · ')}`;
  };
  if (poolStatusOverride) {
    plan = formatPoolPlan(poolStatusOverride);
  } else if (base) {
    try {
      const r = await fetch(`${base}/admin/pool`, { headers, signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const p = await r.json();
        plan = formatPoolPlan(p);
      }
    } catch { /* ignore */ }
  }

  const windows = [];
  const accPath = accountsFile || (projectDir ? join(projectDir, 'accounts.json') : null);
  if (!accPath) return { plan, windows };

  let accs = {};
  try {
    accs = JSON.parse(readFileSync(accPath, 'utf8')) || {};
  } catch {
    return { plan, windows };
  }

  const now = Date.now();
  const active = Object.values(accs).filter((a) => a && a.valid !== false);
  const proAccs = active.filter((a) => a.pro === true);
  const freeAccs = active.filter((a) => a.pro !== true);

  let proWin = summarizeGroupWindow('Pro 池月度额度', proAccs, now);
  let freeWin = summarizeGroupWindow('Free 池月度额度', freeAccs, now);

  // 当 accounts.json 里的体检数据缺失或重置日已过期时，对每组最多轻探 1 个代表账号（10 分钟缓存）
  if (liveProbe && (!proWin || !freeWin)) {
    const probeOne = async (label, group) => {
      const sample = group.find((a) => cookieOf(a));
      if (!sample) return null;
      const ck = cookieOf(sample);
      const cacheKey = `pool:${label}:${keyFingerprint(ck)}`;
      const hit = cache.get(cacheKey);
      if (hit && now - hit.at < CACHE_TTL_MS) return hit.win;
      try {
        const b = await fetchBudget(ck, { timeoutMs: 5000, proxy });
        if (b && typeof b.usage_percentage === 'number') {
          const resetsAt = normalizeFutureReset(b.reset_at, now);
          const win = {
            name: label,
            used: Math.min(100, Math.max(0, Math.round(b.usage_percentage))),
            ...(resetsAt ? { resetsAt, span: 30 * 24 * 3600 } : {}),
          };
          cache.set(cacheKey, { at: now, win });
          return win;
        }
      } catch { /* 静默降级到旧缓存 */ }
      return null;
    };
    const [pProbe, fProbe] = await Promise.all([
      !proWin && proAccs.length ? probeOne('Pro 池月度额度', proAccs) : Promise.resolve(null),
      !freeWin && freeAccs.length ? probeOne('Free 池月度额度', freeAccs) : Promise.resolve(null),
    ]);
    if (pProbe) proWin = pProbe;
    if (fProbe) freeWin = fProbe;
  }

  // 若实时轻探也不可达，兜底使用旧记录但自动修正过去 reset_at（绝不传过去时间）
  const fallbackWindow = (name, group) => {
    const pcts = [];
    const resets = [];
    for (const acc of group) {
      const b = acc?.budget;
      if (!b || typeof b.usage_percentage !== 'number') continue;
      pcts.push(b.usage_percentage);
      const r = normalizeFutureReset(b.reset_at, now);
      if (r) resets.push(r);
    }
    if (!pcts.length) return null;
    return {
      name,
      used: Math.min(100, Math.max(0, Math.round(pcts.reduce((s, x) => s + x, 0) / pcts.length))),
      ...(resets.length ? { resetsAt: Math.min(...resets), span: 30 * 24 * 3600 } : {}),
    };
  };

  if (!proWin && proAccs.length) proWin = fallbackWindow('Pro 池月度额度', proAccs);
  if (!freeWin && freeAccs.length) freeWin = fallbackWindow('Free 池月度额度', freeAccs);

  if (proWin) windows.push(proWin);
  if (freeWin) windows.push(freeWin);

  return { plan, windows };
}
