import { resolve } from 'node:path';
import { deleteAccountsByEmails, loadAccountsFile, writeAccountsAtomic } from './account-store.mjs';
import { fetchBudget } from './mistral-api.mjs';

export const DEFAULT_LOW_BALANCE_THRESHOLD = 10;

function roundAmount(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function extractAccountCookie(acc) {
  if (!acc) return '';
  if (typeof acc === 'string') return acc.trim();
  const sessCookies = acc?.session?.cookies;
  if (sessCookies && typeof sessCookies === 'object' && !Array.isArray(sessCookies)) {
    const ck = Object.entries(sessCookies)
      .filter(([k, v]) => k && (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '')
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (ck) return ck;
  }
  if (typeof acc.cookie === 'string' && acc.cookie.trim()) return acc.cookie.trim();
  if (typeof acc.cookies === 'string' && acc.cookies.trim()) return acc.cookies.trim();
  if (Array.isArray(acc.cookies)) {
    return acc.cookies
      .filter((c) => c && c.name && c.value != null)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
  if (acc.cookies && typeof acc.cookies === 'object') {
    return Object.entries(acc.cookies)
      .filter(([k, v]) => k && (typeof v === 'string' || typeof v === 'number'))
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  return '';
}

export function computeAccountBalance(budget) {
  if (!budget || typeof budget !== 'object') {
    return {
      known: false,
      currency: null,
      initial: null,
      used: null,
      remaining: null,
      usagePercentage: null,
      paygEnabled: false,
      resetAt: null,
      expired: false,
      isZero: false,
    };
  }

  const currency = typeof budget.currency === 'string' && budget.currency.trim()
    ? budget.currency.trim()
    : null;
  const initialRaw = Number(budget.initial_budget);
  const initial = Number.isFinite(initialRaw) && budget.initial_budget !== null && budget.initial_budget !== ''
    ? roundAmount(Math.max(0, initialRaw))
    : null;
  const pctRaw = Number(budget.usage_percentage);
  const usagePercentage = Number.isFinite(pctRaw) && budget.usage_percentage !== null && budget.usage_percentage !== ''
    ? roundAmount(Math.max(0, Math.min(100, pctRaw)), 2)
    : null;
  const resetAt = typeof budget.reset_at === 'string' && budget.reset_at.trim()
    ? budget.reset_at.trim()
    : null;
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  const expired = Number.isFinite(resetMs) && resetMs <= Date.now();
  const paygEnabled = budget.payg_enabled === true;

  const usedRaw = Number(budget.used_budget);
  let used = Number.isFinite(usedRaw) && budget.used_budget !== null && budget.used_budget !== ''
    ? roundAmount(Math.max(0, usedRaw))
    : null;

  const remRaw = Number(budget.remaining_budget);
  let remaining = Number.isFinite(remRaw) && budget.remaining_budget !== null && budget.remaining_budget !== ''
    ? roundAmount(Math.max(0, remRaw))
    : null;

  if (used === null && initial !== null && usagePercentage !== null) {
    used = roundAmount(Math.max(0, initial * (usagePercentage / 100)));
  }
  if (remaining === null && initial !== null) {
    if (used !== null) {
      remaining = roundAmount(Math.max(0, initial - used));
    } else if (usagePercentage !== null) {
      remaining = roundAmount(Math.max(0, initial * (1 - usagePercentage / 100)));
    }
  }
  if (used === null && initial !== null && remaining !== null) {
    used = roundAmount(Math.max(0, initial - remaining));
  }

  const known = remaining !== null || initial !== null || usagePercentage !== null;
  const zeroByRemaining = remaining !== null && remaining <= 1e-6;
  const zeroByPct = usagePercentage !== null && usagePercentage >= 100 - 1e-6;
  const isZero = known && !paygEnabled && !expired && (zeroByRemaining || zeroByPct);

  return {
    known,
    currency,
    initial,
    used,
    remaining,
    usagePercentage,
    paygEnabled,
    resetAt,
    expired,
    isZero,
  };
}

export function isLowBalanceAccount(
  balance,
  {
    maxRemaining = DEFAULT_LOW_BALANCE_THRESHOLD,
    minUsagePct = null,
    includeZero = true,
    quotaError = null,
  } = {}
) {
  if (quotaError) return false;
  if (!balance || !balance.known || balance.paygEnabled || balance.expired) return false;
  if (!includeZero && balance.isZero) return false;

  const hasMax = maxRemaining !== null && maxRemaining !== undefined && maxRemaining !== '' && Number.isFinite(Number(maxRemaining));
  const hasPct = minUsagePct !== null && minUsagePct !== undefined && minUsagePct !== '' && Number.isFinite(Number(minUsagePct));
  const hitMax = hasMax && balance.remaining !== null && balance.remaining <= Number(maxRemaining) + 1e-6;
  const hitPct = hasPct && balance.usagePercentage !== null && balance.usagePercentage >= Number(minUsagePct) - 1e-6;
  return Boolean(hitMax || hitPct);
}

export function summarizeBalances(
  items = [],
  {
    maxRemaining = DEFAULT_LOW_BALANCE_THRESHOLD,
    minUsagePct = null,
    includeZero = true,
  } = {}
) {
  const totalsByCurrency = {};
  let knownCount = 0;
  let zeroBalanceCount = 0;
  let lowBalanceCount = 0;
  let liveSucceeded = 0;
  let liveFailed = 0;
  let proCount = 0;
  let freeCount = 0;
  const zeroEmails = [];
  const lowEmails = [];

  for (const item of items) {
    if (item.pro) proCount++;
    else freeCount++;
    if (item.source === 'live') {
      if (item.ok) liveSucceeded++;
      else liveFailed++;
    }
    const bal = item.balance || computeAccountBalance(null);
    if (bal.known) knownCount++;
    if (item.confirmedZero) {
      zeroBalanceCount++;
      zeroEmails.push(item.email);
    }
    const itemQuotaErr = item.quotaError || item.quota_error || (item.source === 'live' && !item.ok ? (item.error || 'fetch_failed') : null);
    if (isLowBalanceAccount(bal, { maxRemaining, minUsagePct, includeZero, quotaError: itemQuotaErr })) {
      lowBalanceCount++;
      lowEmails.push(item.email);
    }
    if (bal.known && (bal.initial !== null || bal.remaining !== null || bal.used !== null)) {
      const cur = bal.currency || 'EUR';
      if (!totalsByCurrency[cur]) {
        totalsByCurrency[cur] = { currency: cur, accounts: 0, initial: 0, used: 0, remaining: 0 };
      }
      const bucket = totalsByCurrency[cur];
      bucket.accounts++;
      if (bal.initial !== null) bucket.initial = roundAmount(bucket.initial + bal.initial, 4);
      if (bal.used !== null) bucket.used = roundAmount(bucket.used + bal.used, 4);
      if (bal.remaining !== null) bucket.remaining = roundAmount(bucket.remaining + bal.remaining, 4);
    }
  }

  const primaryCurrency = totalsByCurrency.EUR
    ? 'EUR'
    : (Object.keys(totalsByCurrency)[0] || 'EUR');
  const primary = totalsByCurrency[primaryCurrency] || { initial: 0, used: 0, remaining: 0 };

  return {
    total: items.length,
    proCount,
    freeCount,
    knownCount,
    liveSucceeded,
    liveFailed,
    zeroBalanceCount,
    zeroEmails,
    lowBalanceThreshold: maxRemaining,
    lowBalanceCount,
    lowEmails,
    currency: primaryCurrency,
    totalInitial: primary.initial,
    totalUsed: primary.used,
    totalRemaining: primary.remaining,
    totalsByCurrency,
  };
}

export async function queryAllAccountBalances({
  accountsFile = null,
  accountsMap = null,
  emails = null,
  live = true,
  concurrency = 4,
  timeoutMs = 10000,
  proxy = undefined,
  writeBack = true,
  pruneZero = false,
  dryRun = false,
  onProgress = null,
} = {}) {
  const accPath = accountsFile ? resolve(accountsFile) : null;
  const all = accountsMap
    ? { ...accountsMap }
    : (accPath ? loadAccountsFile(accPath) : {});

  const targetFilter = Array.isArray(emails) && emails.length > 0
    ? new Set(emails.map((e) => String(e || '').trim()).filter(Boolean))
    : null;

  const targetEmails = Object.keys(all).filter((email) => !targetFilter || targetFilter.has(email));
  const results = new Array(targetEmails.length);
  const liveUpdates = new Map();

  let cursor = 0;
  let completed = 0;
  const workerCount = live ? Math.max(1, Math.min(20, Number(concurrency) || 4, targetEmails.length || 1)) : 1;

  async function processOne(idx) {
    const email = targetEmails[idx];
    const rec = all[email] || {};
    const cookie = extractAccountCookie(rec);
    const pro = rec.pro === true;
    const valid = rec.valid !== false;

    if (!live) {
      const cachedBudget = rec.budget || null;
      const balance = computeAccountBalance(cachedBudget);
      const confirmedZero = !rec.quota_error && balance.isZero === true;
      const item = {
        email,
        pro,
        plan: rec.pro_plan || null,
        valid,
        source: cachedBudget ? 'cached' : 'none',
        ok: Boolean(cachedBudget),
        status: null,
        error: cachedBudget ? null : 'no_cached_budget',
        quotaError: rec.quota_error || null,
        quotaCheckedAt: rec.quota_checked_at || null,
        budget: cachedBudget,
        balance,
        confirmedZero,
      };
      results[idx] = item;
      completed++;
      if (onProgress) {
        try { onProgress({ completed, total: targetEmails.length, item }); } catch {}
      }
      return;
    }

    if (!cookie) {
      const item = {
        email,
        pro,
        plan: rec.pro_plan || null,
        valid,
        source: 'live',
        ok: false,
        status: 0,
        error: 'missing_cookie',
        quotaCheckedAt: rec.quota_checked_at || null,
        budget: null,
        balance: computeAccountBalance(null),
        confirmedZero: false,
      };
      results[idx] = item;
      completed++;
      if (onProgress) {
        try { onProgress({ completed, total: targetEmails.length, item }); } catch {}
      }
      return;
    }

    let budgetObj = null;
    let errObj = null;
    try {
      const raw = await fetchBudget(cookie, {
        timeoutMs,
        proxy: rec.proxy || proxy,
        cfClearance: rec.cf_clearance || undefined,
        userAgent: rec.user_agent || undefined,
      });
      if (raw && typeof raw === 'object' && 'ok' in raw && 'budget' in raw) {
        if (raw.ok && raw.budget && typeof raw.budget === 'object') budgetObj = raw.budget;
        else errObj = { status: raw.status || 0, message: raw.error || 'fetch_failed' };
      } else if (raw && typeof raw === 'object') {
        budgetObj = raw;
      } else {
        errObj = { status: 0, message: 'empty_budget_response' };
      }
    } catch (err) {
      errObj = {
        status: err?.status || 0,
        message: String(err?.message || err),
      };
    }

    const nowIso = new Date().toISOString();
    if (budgetObj && typeof budgetObj === 'object') {
      const balance = computeAccountBalance(budgetObj);
      const confirmedZero = balance.isZero === true;
      liveUpdates.set(email, { ok: true, budget: budgetObj, quotaCheckedAt: nowIso });
      const updated = { ...rec, budget: budgetObj, quota_checked_at: nowIso };
      delete updated.quota_error;
      all[email] = updated;
      const item = {
        email,
        pro,
        plan: rec.pro_plan || null,
        valid,
        source: 'live',
        ok: true,
        status: 200,
        error: null,
        quotaCheckedAt: nowIso,
        budget: budgetObj,
        balance,
        confirmedZero,
      };
      results[idx] = item;
    } else {
      const errMsg = errObj?.message || (errObj?.status ? `HTTP ${errObj.status}` : 'fetch_failed');
      liveUpdates.set(email, { ok: false, error: errMsg, quotaCheckedAt: nowIso });
      // Never delete or report isZero: true when live query fails.
      const item = {
        email,
        pro,
        plan: rec.pro_plan || null,
        valid,
        source: 'live',
        ok: false,
        status: errObj?.status || 0,
        error: errMsg,
        quotaCheckedAt: rec.quota_checked_at || null,
        budget: null,
        balance: computeAccountBalance(null),
        confirmedZero: false,
      };
      results[idx] = item;
    }

    completed++;
    if (onProgress) {
      try { onProgress({ completed, total: targetEmails.length, item: results[idx] }); } catch {}
    }
  }

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targetEmails.length) break;
      await processOne(idx);
    }
  }

  if (targetEmails.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  if (live && writeBack && accPath && !dryRun && liveUpdates.size > 0) {
    const latest = loadAccountsFile(accPath);
    let dirty = false;
    for (const [email, upd] of liveUpdates.entries()) {
      if (!latest[email]) continue;
      if (upd.ok) {
        latest[email].budget = upd.budget;
        latest[email].quota_checked_at = upd.quotaCheckedAt;
        delete latest[email].quota_error;
        dirty = true;
      } else {
        latest[email].quota_error = upd.error;
        dirty = true;
      }
    }
    if (dirty) {
      writeAccountsAtomic(accPath, latest);
    }
  }

  const summary = summarizeBalances(results);
  let pruned = null;
  if (pruneZero) {
    if (dryRun) {
      pruned = {
        dryRun: true,
        accountsFile: accPath,
        deleted: summary.zeroEmails.slice(),
        remaining: Math.max(0, Object.keys(all).length - summary.zeroEmails.length),
        backupFile: null,
      };
    } else if (summary.zeroEmails.length > 0) {
      if (accPath) {
        pruned = {
          dryRun: false,
          ...deleteAccountsByEmails(accPath, summary.zeroEmails, { backup: true }),
        };
      } else {
        for (const email of summary.zeroEmails) delete all[email];
        pruned = {
          dryRun: false,
          accountsFile: null,
          deleted: summary.zeroEmails.slice(),
          remaining: Object.keys(all).length,
          backupFile: null,
        };
      }
    } else {
      pruned = {
        dryRun: false,
        accountsFile: accPath,
        deleted: [],
        remaining: Object.keys(all).length,
        backupFile: null,
      };
    }
  }

  return {
    accountsFile: accPath,
    live: Boolean(live),
    dryRun: Boolean(dryRun),
    ...summary,
    items: results,
    pruned,
  };
}

export async function pruneZeroBalanceAccounts(opts = {}) {
  return queryAllAccountBalances({ ...opts, pruneZero: true });
}

function selectLowBalanceItems(items, { maxRemaining = DEFAULT_LOW_BALANCE_THRESHOLD, minUsagePct = null, includeZero = true, live = false } = {}) {
  return (items || [])
    .filter((it) => {
      if (live && !it.ok) return false;
      const quotaError = it.quotaError || it.quota_error || (it.source === 'live' && !it.ok ? (it.error || 'fetch_failed') : null);
      return isLowBalanceAccount(it.balance, { maxRemaining, minUsagePct, includeZero, quotaError });
    })
    .sort((a, b) => {
      const ra = a.balance?.remaining ?? Infinity;
      const rb = b.balance?.remaining ?? Infinity;
      if (ra !== rb) return ra - rb;
      return String(a.email || '').localeCompare(String(b.email || ''));
    });
}

export async function listLowBalanceAccounts({
  accountsFile = null,
  accountsMap = null,
  emails = null,
  maxRemaining = DEFAULT_LOW_BALANCE_THRESHOLD,
  minUsagePct = null,
  includeZero = true,
  live = false,
  concurrency = 4,
  timeoutMs = 10000,
  proxy = undefined,
  writeBack = true,
} = {}) {
  const res = await queryAllAccountBalances({
    accountsFile,
    accountsMap,
    emails,
    live,
    concurrency,
    timeoutMs,
    proxy,
    writeBack,
    pruneZero: false,
    dryRun: false,
  });
  const threshold = { maxRemaining, minUsagePct, includeZero };
  const lowBalanceItems = selectLowBalanceItems(res.items, { ...threshold, live });
  const lowEmails = lowBalanceItems.map((it) => it.email);
  return {
    ...res,
    threshold,
    lowBalanceThreshold: maxRemaining,
    lowBalanceCount: lowBalanceItems.length,
    lowEmails,
    lowBalanceItems,
  };
}

export async function pruneLowBalanceAccounts({
  accountsFile = null,
  accountsMap = null,
  emails = null,
  maxRemaining = DEFAULT_LOW_BALANCE_THRESHOLD,
  minUsagePct = null,
  includeZero = true,
  live = true,
  concurrency = 4,
  timeoutMs = 10000,
  proxy = undefined,
  dryRun = false,
} = {}) {
  const accPath = accountsFile ? resolve(accountsFile) : null;
  const res = await queryAllAccountBalances({
    accountsFile: accPath,
    accountsMap,
    emails,
    live,
    concurrency,
    timeoutMs,
    proxy,
    writeBack: !dryRun,
    pruneZero: false,
    dryRun,
  });
  const threshold = { maxRemaining, minUsagePct, includeZero };
  const lowBalanceItems = selectLowBalanceItems(res.items, { ...threshold, live });
  const targetEmails = lowBalanceItems.map((it) => it.email);

  let pruned;
  if (dryRun) {
    pruned = {
      dryRun: true,
      accountsFile: accPath,
      deleted: targetEmails.slice(),
      remaining: Math.max(0, res.total - targetEmails.length),
      backupFile: null,
    };
  } else if (targetEmails.length > 0) {
    if (accPath) {
      pruned = {
        dryRun: false,
        ...deleteAccountsByEmails(accPath, targetEmails, { backup: true }),
      };
    } else if (accountsMap) {
      for (const email of targetEmails) delete accountsMap[email];
      pruned = {
        dryRun: false,
        accountsFile: null,
        deleted: targetEmails.slice(),
        remaining: Object.keys(accountsMap).length,
        backupFile: null,
      };
    } else {
      pruned = {
        dryRun: false,
        accountsFile: null,
        deleted: targetEmails.slice(),
        remaining: Math.max(0, res.total - targetEmails.length),
        backupFile: null,
      };
    }
  } else {
    pruned = {
      dryRun: false,
      accountsFile: accPath,
      deleted: [],
      remaining: res.total,
      backupFile: null,
    };
  }

  return {
    ...res,
    threshold,
    lowBalanceThreshold: maxRemaining,
    lowBalanceCount: lowBalanceItems.length,
    lowEmails: targetEmails,
    lowBalanceItems,
    pruned,
  };
}

export function deleteAccountRecords({
  accountsFile = null,
  accountsMap = null,
  emails = [],
  backup = true,
  dryRun = false,
} = {}) {
  const accPath = accountsFile ? resolve(accountsFile) : null;
  const uniqueTargets = [...new Set(
    (Array.isArray(emails) ? emails : Array.from(emails || []))
      .map((e) => String(e || '').trim())
      .filter(Boolean)
  )];

  if (dryRun) {
    const all = accPath ? loadAccountsFile(accPath) : (accountsMap || {});
    const deleted = uniqueTargets.filter((e) => Boolean(all[e]));
    return {
      dryRun: true,
      accountsFile: accPath,
      deleted,
      remaining: Math.max(0, Object.keys(all).length - deleted.length),
      backupFile: null,
    };
  }

  if (accPath) {
    return {
      dryRun: false,
      ...deleteAccountsByEmails(accPath, uniqueTargets, { backup }),
    };
  }

  const map = accountsMap || {};
  const deleted = [];
  for (const email of uniqueTargets) {
    if (Object.prototype.hasOwnProperty.call(map, email)) {
      delete map[email];
      deleted.push(email);
    }
  }
  return {
    dryRun: false,
    accountsFile: null,
    deleted,
    remaining: Object.keys(map).length,
    backupFile: null,
  };
}
