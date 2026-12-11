import { app, BrowserWindow, Tray, Menu, dialog, nativeImage, ipcMain, shell, screen, clipboard } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, writeFileSync, chmodSync, watch, statSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loginCodex, refreshIfExpiring } from './codex-oauth.js';
import { loginCommandcode, loginOpencodeGo } from './apikey-login.js';
import { firstBinOnPath, openProductLogin } from './login-launcher.js';
import { configureLogFile, logEvent } from './server/log.js';
import { aboutHtml, aboutText } from './about.js';
import { loadData, getDataPath } from './server/store.js';
import { loadPrices, estimateCost } from './server/prices.js';

// Packaged-app stdout is lost (Finder/Dock launch) — tee events to a
// size-capped file next to the other vibe-usage logs. npm start still sees
// everything live in the terminal.
configureLogFile(join(homedir(), '.vibe-usage', 'logs', 'desktop.log'));

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.env.VIBE_USAGE_PORT || 3456);
const HOST = '127.0.0.1';
const DASHBOARD_URL = `http://${HOST}:${PORT}/`;
// Smoke mode must never share the normal instance's lock or dialogs: with a
// real app already running, requestSingleInstanceLock() fails and app.quit()
// exits 0 before the checks run — a silent false pass.
const IS_SMOKE = process.env.VIBE_DESKTOP_SMOKE === '1';

const gotLock = IS_SMOKE || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let win = null;
let tray = null;
let portInUse = false;
// Menu-bar title mirrors the dashboard's selected range. The renderer pushes
// the descriptor after every load ('vibe-tray-range'); the default matches the
// dashboard's own default ("today").
let trayRange = { kind: 'today' };
// Set by startServer(); supplies filterBuckets so the tray aggregates with the
// exact same window logic as GET /api/usage.
let serverApi = null;

async function startServer() {
  // Must run before importing server.js: the server resolves its expected
  // API key from config.json once, at module-load time. Without this, a
  // fresh install (no config) runs the server in permissive mode while the
  // dashboard gets an empty injected key -> every /api/usage call 401s.
  ensureLocalCliConfig();
  const mod = await import('./server/server.js');
  const { server, start } = mod;
  serverApi = mod;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      portInUse = true;
      console.warn(`[server] port ${PORT} in use — connecting to the already-running local server (same data file).`);
    } else {
      console.error('[server]', err);
    }
  });
  start();
  await new Promise((r) => setTimeout(r, 600));
  if (portInUse && !IS_SMOKE) {
    dialog.showMessageBox({
      type: 'info',
      title: 'Vibe Usage Desktop',
      message: `Port ${PORT} is already in use.`,
      detail: 'The dashboard will connect to the existing local server (they share the same data file). Quit the other server (e.g. launchd agent) to let this app host it.',
    });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Vibe Usage Desktop',
    icon: join(__dirname, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      additionalArguments: [`--vibe-app-version=${app.getVersion()}`],
    },
  });
  win.loadURL(DASHBOARD_URL);
  win.once('ready-to-show', () => {
    showInDock();
    win.show();
  });
  // Dashboard starts from its local default; hand it the canonical range as
  // soon as it can listen (it re-renders onto the broadcast).
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('vibe-range-changed', trayRange);
  });
  win.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      win.hide();
      if (!aboutWin || !aboutWin.isVisible()) hideFromDock();
    }
  });
  win.on('closed', () => { win = null; });
}

// macOS menu-bar behaviour: the Dock icon exists only while an app window is
// open. Closing the dashboard removes it (leaving the tray icon), reopening it
// brings back the Dock icon and the application menu. The tray popover never
// needs a Dock icon.
function showInDock() {
  if (process.platform === 'darwin' && app.dock && !app.dock.isVisible()) app.dock.show();
}

function hideFromDock() {
  if (process.platform === 'darwin' && app.dock && app.dock.isVisible()) app.dock.hide();
}

function showDashboard() {
  if (!win) createWindow();
  showInDock();
  win.show();
  win.focus();
}

function createTray() {
  const icon = nativeImage
    .createFromPath(join(__dirname, 'build', 'icon.png'))
    .resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip(`Vibe Usage Desktop ${app.getVersion()}`);
  refreshTrayMenu();
  updateTrayTitle();
  // Data keeps growing while the window is hidden (the daemon syncs), so
  // refresh on a timer as well as on every renderer-reported range change.
  setInterval(updateTrayTitle, 60000);
  watchQuotaConfig();
  if (process.platform === 'darwin') {
    // With a context menu set, AppKit turns every left click into menu-open
    // and 'click' never fires. So: left click toggles the popover panel,
    // right click pops the menu. Other platforms keep the classic
    // menu-on-click tray (their click anchoring is unreliable).
    tray.on('click', toggleTrayPanel);
    tray.on('right-click', () => tray.popUpContextMenu(trayMenu));
  } else {
    tray.on('click', () => { showDashboard(); });
  }
}

// --- Menu-bar readout: cost + tokens for the dashboard's selected range ---
// The renderer reports its range selection after every load; main aggregates
// the shared data file with the server's own helpers (same window filter and
// live pricing as GET /api/usage), so tray and dashboard KPIs never disagree.
// macOS shows a two-line readout (cost over tokens next to a mark). An
// NSStatusItem title is single-line, so the whole thing is drawn on a canvas
// in a hidden window and pushed as a 2x image. It is drawn all-black and set
// as a template image: AppKit then recolors it for the menu bar's actual
// appearance — which matters because the bar can be tinted dark by the
// wallpaper while the system reports light. Other platforms have no text
// slot, so the numbers land in the tooltip.

function sanitizeTrayRange(r) {
  if (!r || typeof r !== 'object') return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  if (r.kind === 'today') return { kind: 'today' };
  if (r.kind === 'hours') {
    const h = num(r.h);
    return h && h > 0 ? { kind: 'hours', h } : null;
  }
  if (r.kind === 'preset') {
    const days = num(r.days);
    return days && days > 0 ? { kind: 'preset', days } : null;
  }
  if (r.kind === 'custom') {
    const from = num(r.from);
    const to = num(r.to);
    return from != null && to != null && from <= to ? { kind: 'custom', from, to } : null;
  }
  return null;
}

// Mirrors the dashboard's computeRange() (server/ui/dashboard.html). Presets
// go over as days= so both sides anchor the rolling window at request time.
function trayQueryParams() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  if (trayRange.kind === 'hours') return { from: iso(now - trayRange.h * 3600000), to: iso(now) };
  if (trayRange.kind === 'preset') return { days: String(trayRange.days) };
  if (trayRange.kind === 'custom') return { from: iso(trayRange.from), to: iso(trayRange.to) };
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return { from: iso(midnight.getTime()), to: iso(now) };
}

// Formatting copies the dashboard's money()/fmtTok() so both surfaces show the
// same string — keep in sync when those change.
const trayMoney = (v) => '$' + (v >= 1 ? v.toFixed(2) : v.toFixed(4));
const trayFmtTok = (n) => {
  n = n || 0;
  const units = ['', 'K', 'M', 'B', 'T'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i += 1; }
  if (i > 0 && i < units.length - 1 && n >= 999.5) { n /= 1000; i += 1; }
  return i === 0 ? String(n) : n.toFixed(i === 1 ? 0 : 1) + units[i];
};

// Renders the two-line readout (mark + cost over tokens) on a canvas and
// returns a 2x PNG data URL. Lives in a hidden window: the main process has no
// DOM, and a plain hidden page needs no paint/compositing for toDataURL.
// Geometry was tuned against the reference menu-bar app: 18pt mark, 11/10
// text at semibold, tight leading, block top-aligned with the mark.
const TRAY_RENDER_PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0"><script>
function renderTray(o) {
  const family = '-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';
  const font = (weight, size) => weight + ' ' + size + 'px ' + family;
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = font(700, 11);
  const costW = probe.measureText(o.cost).width;
  probe.font = font(600, 10);
  const tokW = probe.measureText(o.tok).width;
  const mark = 18;
  const gap = 6;
  const height = 20;
  // Blank strings mean "no usage in range" — drop the gap too, so the mark
  // sits alone instead of leaving 6px of dead space after it.
  const textW = Math.max(costW, tokW);
  const width = Math.ceil(mark + (textW > 0 ? gap + textW : 0)) + 0.5;
  const canvas = document.createElement('canvas');
  canvas.width = width * 2;
  canvas.height = height * 2;
  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(0.75, 2.25, 16.5, 16.5, 1.8);
  ctx.stroke();
  ctx.font = font(700, 11);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('U', 9, 10.9);
  ctx.textAlign = 'left';
  ctx.font = font(600, 10);
  ctx.fillText(o.tok, mark + gap, 14.4);
  ctx.font = font(700, 11);
  ctx.fillText(o.cost, mark + gap, 5.5);
  return canvas.toDataURL('image/png');
}
</script></body>`;

let trayImageWin = null;
let lastTrayKey = null;

function trayImageWindow() {
  if (trayImageWin && !trayImageWin.isDestroyed()) return trayImageWin;
  trayImageWin = new BrowserWindow({
    show: false,
    width: 400,
    height: 80,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  trayImageWin.on('closed', () => { trayImageWin = null; });
  trayImageWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(TRAY_RENDER_PAGE));
  return trayImageWin;
}

async function renderTrayImage(money, tok) {
  const page = trayImageWindow();
  if (page.webContents.isLoading()) {
    await new Promise((resolve) => page.webContents.once('did-finish-load', resolve));
  }
  return page.webContents.executeJavaScript(`renderTray(${JSON.stringify({ cost: money, tok })})`);
}

// Human label for the panel header, mirroring the dashboard's range picker.
function trayRangeLabel() {
  const r = trayRange;
  const md = (d) => (d.getMonth() + 1) + '/' + d.getDate();
  if (r.kind === 'today') return '今天';
  if (r.kind === 'hours') return `近 ${r.h} 小時`;
  if (r.kind === 'preset') return `近 ${r.days} 天`;
  if (r.kind === 'custom') return `${md(new Date(r.from))} – ${md(new Date(r.to))}`;
  return '';
}

// Panel chart bars, aligned to the selected range: hourly bins for
// today / last-N-hours, daily bins otherwise. A custom range wider than ~24
// bins is merged (step>1) so the chart stays readable; labels are sparse.
// Color: bars use the dashboard's --accent.
function trayRangeSeries(prices) {
  // trayQueryParams() expresses preset ranges as a rolling days= window with
  // no from/to — resolve the bounds here, or Date.parse(undefined) is NaN and
  // the chart comes back empty for 7D/30D/90D.
  let from;
  let to;
  if (trayRange.kind === 'preset') {
    to = Date.now();
    from = to - trayRange.days * 86400000;
  } else {
    const params = trayQueryParams();
    from = Date.parse(params.from);
    to = Date.parse(params.to);
  }
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  const hourly = trayRange.kind === 'today' || trayRange.kind === 'hours';
  const unit = hourly ? 3600000 : 86400000;
  let start;
  if (hourly) start = Math.floor(from / unit) * unit;
  else {
    const d = new Date(from);
    d.setHours(0, 0, 0, 0);
    start = d.getTime();
  }
  const n = Math.max(1, Math.floor((to - start) / unit) + 1);
  const step = Math.max(1, Math.ceil(n / 24));
  const binMs = unit * step;
  const count = Math.ceil(n / step);
  const totals = new Array(count).fill(0);
  for (const b of loadData().buckets) {
    const t = new Date(b.bucketStart).getTime();
    if (!Number.isFinite(t) || t < start || t > to) continue;
    const i = Math.floor((t - start) / binMs);
    if (i < 0 || i >= count) continue;
    const c = estimateCost(b, prices);
    if (c != null) totals[i] += c;
  }
  // No per-bar captions: the axis line under the chart carries just the two
  // endpoints (impossible to collide), each bar's full label lives in its
  // hover tooltip.
  const md = (d) => (d.getMonth() + 1) + '/' + d.getDate();
  const bins = totals.map((v, i) => {
    const d = new Date(start + i * binMs);
    return { v: Math.round(v * 100) / 100, t: hourly ? md(d) + ' ' + d.getHours() + '時' : md(d) };
  });
  // Evenly spaced axis ticks, sized so labels can't collide (~6 slots apart
  // max). Short labels under hourly (N時), full dates under daily bins.
  const tickEvery = Math.max(1, Math.round(count / 6));
  const tickIdx = [];
  for (let i = 0; i < count; i += tickEvery) tickIdx.push(i);
  const lastTick = tickIdx[tickIdx.length - 1];
  if (lastTick !== count - 1) {
    if (count - 1 - lastTick <= Math.ceil(tickEvery / 2)) tickIdx[tickIdx.length - 1] = count - 1;
    else tickIdx.push(count - 1);
  }
  const shortLabel = (i) => (hourly ? bins[i].t.split(' ')[1] : bins[i].t);
  return {
    bins,
    ticks: tickIdx.map((i) => ({ i, t: shortLabel(i) })),
  };
}

// Per-model usage for the selected range, best-cost first: top 3 plus one
// aggregated tail row. The model list counts new tokens (cache reads excluded)
// so cost and volume stay comparable; the tray title keeps the cache-inclusive
// total and shows the new-token count beside it. Trailing -20yymmdd date
// suffixes are stripped from model names.
function bucketTotalTokens(b) {
  return (b.inputTokens || 0) + (b.outputTokens || 0) + (b.reasoningOutputTokens || 0)
    + (b.cachedInputTokens || 0) + (b.cacheCreation5mTokens || 0) + (b.cacheCreation1hTokens || 0);
}

function bucketFreshTokens(b) {
  return (b.inputTokens || 0) + (b.outputTokens || 0) + (b.reasoningOutputTokens || 0)
    + (b.cacheCreation5mTokens || 0) + (b.cacheCreation1hTokens || 0);
}

function trayModelBreakdown(buckets, prices) {
  const byModel = new Map();
  let total = 0;
  for (const b of buckets) {
    const key = b.model || 'unknown';
    let e = byModel.get(key);
    if (!e) {
      e = { tokens: 0, cost: 0 };
      byModel.set(key, e);
    }
    const c = estimateCost(b, prices);
    if (c != null) {
      e.cost += c;
      total += c;
    }
    e.tokens += bucketFreshTokens(b);
  }
  // Top 3 + an aggregated "其他" row: the tail is rarely decision-relevant
  // (top 3 usually cover ~90%), and 6 rows turned the quick panel into a
  // scroll session. Aggregating keeps the ledger complete at 4 rows.
  const sorted = [...byModel.entries()]
    .sort((a, b) => (b[1].cost - a[1].cost) || (b[1].tokens - a[1].tokens));
  const top = sorted.slice(0, 3);
  const rest = sorted.slice(3);
  const rows = top.map(([model, e]) => ({
    model: model.replace(/-20\d{6}$/, ''),
    tokens: trayFmtTok(e.tokens),
    cost: trayMoney(e.cost),
    pct: total > 0 ? Math.round((e.cost / total) * 100) : 0,
  }));
  if (rest.length) {
    let restTokens = 0;
    let restCost = 0;
    for (const [, e] of rest) {
      restTokens += e.tokens;
      restCost += e.cost;
    }
    rows.push({
      model: `其他 ${rest.length} 個`,
      tokens: trayFmtTok(restTokens),
      cost: trayMoney(restCost),
      pct: total > 0 ? Math.round((restCost / total) * 100) : 0,
    });
  }
  return rows;
}

// Cost delta vs the previous equal-length window — same math and display as
// the dashboard KPI cards' delta(): green +n% growth, red -n%, 持平 when
// flat, nothing when there is no prior spend to compare against.
function trayCostDelta(curCost, prices) {
  const params = trayQueryParams();
  const from = Date.parse(params.from);
  const to = Date.parse(params.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  const prevBuckets = serverApi.filterBuckets(loadData().buckets, {
    from: new Date(from - (to - from)).toISOString(),
    to: new Date(from).toISOString(),
  });
  let prev = 0;
  for (const b of prevBuckets) {
    const c = estimateCost(b, prices);
    if (c != null) prev += c;
  }
  if (!prev) return null;
  const d = ((curCost - prev) / prev) * 100;
  if (Math.abs(d) < 0.05) return { txt: '持平', cls: '' };
  return { txt: (d > 0 ? '+' : '') + d.toFixed(0) + '%', cls: d >= 0 ? 'up' : 'down' };
}

// Quotas are current snapshots, not historical usage for the selected range.
// Only products the user enabled in quota sync appear (mirrors the tray
// menu checkboxes). The row is pinned to the rolling 5-hour window so every
// product reads on the same scale; the dashboard cards carry every window.
// A product without a 5h window (pay-as-you-go Command Code) falls back to
// its most constrained one. The warning colour still tracks the tightest
// window, so a spent weekly/monthly pool is never hidden by a calm 5h.
// The subscription tier and reset credits ride along as `plan` and `credits`
// for the row's badges.
function trayQuotaSummary(snapshots, now = Date.now()) {
  const enabled = new Set(quotaSyncEnabled());
  // M/D HH:MM in 24h everywhere: year, seconds and 上午/下午 markers add
  // nothing at a glance.
  const dtOpts = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
  return QUOTA_PRODUCTS.filter((p) => enabled.has(p.id)).map(({ id, label }) => {
    const matches = snapshots.filter((s) => s.id === id);
    // The plan is an account fact, not a per-window number, so one badge can
    // only speak for the whole row when every host reporting this product
    // agrees; a mixed Pro/Max pair drops it rather than let it lie.
    const plans = [...new Set(matches.map((s) => s.planLabel).filter(Boolean))];
    const plan = plans.length === 1 ? plans[0] : '';
    // Reset credits follow the plan's agreement rule for the same reason:
    // the chip speaks for the whole row, so a disagreed count hides it.
    // Omission is "unknown", not zero (the CLI writes only positive counts),
    // so a host without the field doesn't veto an agreed value.
    const counts = [...new Set(matches.map((s) => s.resetCredits)
      .filter((v) => Number.isInteger(v) && v >= 0))];
    const credits = counts.length === 1 && counts[0] > 0 ? counts[0] : 0;
    let creditTip = '';
    if (credits) {
      const lines = [...new Set(matches
        .filter((s) => s.resetCredits === credits)
        .flatMap((s) => s.resetCreditsAt || []))].map((iso) => {
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-TW', dtOpts);
      }).filter(Boolean);
      if (lines.length) creditTip = '重置券到期日\n' + lines.join('\n');
    }
    // Hostnames only earn their place when hosts actually differ — the rule
    // the dashboard's quota foot follows.
    const multiHost = new Set(matches.map((s) => s.hostname)).size > 1;
    const details = [];
    const meters = matches.flatMap((s) => {
      if (s.status !== 'ok') return [];
      return (s.meters || []).filter((m) => Number.isFinite(m.utilization))
        .map((m) => ({ ...m, snapshot: s }));
    }).sort((a, b) => b.utilization - a.utilization);
    if (!meters.length) {
      return { label, plan, credits, note: '未取得', remaining: null, tone: '', tip: creditTip };
    }
    for (const m of meters) {
      // The row's own value already says 剩餘, so the compact "label: NN%"
      // segments stay on one line even with three windows.
      details.push((multiHost && m.snapshot.hostname ? m.snapshot.hostname + ' · ' : '') + m.label
        + ': ' + Math.round(100 - m.utilization) + '%');
    }
    // meters is sorted by utilisation desc, so meters[0] is the tightest.
    const tightest = meters[0];
    const meter = meters.find((m) => m.label === '5h') || tightest;
    const remaining = Math.max(0, Math.min(100, 100 - meter.utilization));
    const reset = Date.parse(meter.resetsAt);
    const asOf = Date.parse(meter.snapshot.dataAsOf || meter.snapshot.fetchedAt);
    const stale = !Number.isFinite(asOf) || now - asOf > 5 * 60000;
    const resetText = Number.isFinite(reset)
      ? (reset <= now ? '重置待更新' : new Date(reset).toLocaleString('zh-TW', dtOpts) + ' 重置')
      : '重置時間未知';
    return {
      label, plan, credits, remaining: Math.round(remaining),
      note: meter.label + ' · ' + resetText + (stale ? ' · 舊資料' : ''),
      tone: tightest.utilization >= 95 ? 'full' : tightest.utilization >= 80 ? 'warn' : '',
      tip: details.join(multiHost ? '\n' : ' · ')
        + (creditTip ? '\n' + creditTip : ''),
    };
  });
}

// Panel KPI efficiency line, mirroring the dashboard's rateOf(): cache hit =
// cached read / (cached read + uncached input). null when there is no input.
function trayCacheStats(buckets) {
  let cached = 0;
  let input = 0;
  for (const b of buckets) {
    cached += b.cachedInputTokens || 0;
    input += b.inputTokens || 0;
  }
  if (cached + input <= 0) return null;
  return { hit: Math.round((cached / (cached + input)) * 100), read: trayFmtTok(cached) };
}

// Data freshness for the panel: mtime of the shared data file — the same
// file the daemon writes and GET /api/usage reads. null when unreadable.
function trayDataAsOf() {
  try {
    return new Date(statSync(getDataPath()).mtime).toLocaleTimeString('zh-Hant', {
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
  } catch {
    return null;
  }
}

async function updateTrayTitle() {
  if (!tray || !serverApi) return;
  const prices = loadPrices();
  const buckets = serverApi.filterBuckets(loadData().buckets, trayQueryParams());
  let cost = 0;
  let tokens = 0;
  let fresh = 0;
  for (const b of buckets) {
    const c = estimateCost(b, prices);
    if (c != null) cost += c;
    tokens += bucketTotalTokens(b);
    fresh += bucketFreshTokens(b);
  }
  const money = trayMoney(cost);
  const tok = trayFmtTok(tokens);
  const freshTok = trayFmtTok(fresh);
  const newPct = tokens > 0 ? (fresh / tokens) * 100 : 0;
  // The menu-bar strip hides its numbers when the range holds no usage — there
  // is nothing to glance at, and `$0.0000 / 0` just reads as noise. The popover
  // has room, so it keeps the real strings and shows the zero plainly.
  const unused = tokens === 0;
  const hit = trayCacheStats(buckets);
  const trend = trayRangeSeries(prices);
  const versionLabel = `Vibe Usage Desktop ${app.getVersion()}`;
  tray.setToolTip(unused ? versionLabel : `${versionLabel} — ${money} · ${tok}`);
  pushTrayPanel({
    version: app.getVersion(),
    label: trayRangeLabel(),
    cost: money,
    tok,
    fresh: freshTok,
    newPct,
    cache: hit,
    asOf: trayDataAsOf(),
    delta: trayCostDelta(cost, prices),
    series: trend.bins,
    ticks: trend.ticks,
    models: trayModelBreakdown(buckets, prices),
    quotas: trayQuotaSummary(loadData().quotas),
    range: trayRange,
  });
  if (process.platform !== 'darwin') return;
  // Menu-bar strip: blank over unused, matching the tooltip above.
  const stripMoney = unused ? '' : money;
  const stripTok = unused ? '' : tok;
  // Skip identical re-renders (the 60s tick usually changes nothing).
  const key = `${stripMoney}|${stripTok}`;
  if (key === lastTrayKey) return;
  try {
    const dataUrl = await renderTrayImage(stripMoney, stripTok);
    const image = nativeImage.createEmpty();
    image.addRepresentation({ scaleFactor: 2, dataURL: dataUrl });
    image.setTemplateImage(true);
    tray.setImage(image);
    tray.setTitle('');
    lastTrayKey = key;
  } catch (err) {
    // Never leave the tray blank: fall back to the single-line text title.
    console.error('[tray] image render failed, using text title:', err.message);
    tray.setTitle(unused ? '' : `${money} · ${tok}`, { fontType: 'monospacedDigit' });
    lastTrayKey = null;
  }
}

// About window's Copy button: the string is assembled in the main process, so
// the page never has to know the CLI version itself.
ipcMain.handle('vibe-copy-version', () => {
  clipboard.writeText(aboutText(aboutValues()));
  return true;
});

ipcMain.on('vibe-tray-range', (_event, r) => {
  const next = sanitizeTrayRange(r);
  if (!next) return;
  // Main owns the canonical range. Load-time echoes (dashboard reports what
  // it was told) must not re-broadcast, or dashboard would loop load() forever.
  const changed = JSON.stringify(next) !== JSON.stringify(trayRange);
  trayRange = next;
  updateTrayTitle();
  if (changed) broadcastRange();
});

// Fan the canonical range out to every renderer (dashboard applies + reloads,
// other windows ignore what they don't listen for).
function broadcastRange() {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('vibe-range-changed', trayRange);
  }
}

ipcMain.on('vibe-open-dashboard', () => {
  showDashboard();
});

// --- Tray popover panel (macOS) ---
// Left-clicking the tray opens a small quick-glance panel anchored under the
// icon: selected-range KPIs (+ delta vs the prior equal-length window), a
// range-aligned cost chart, per-model usage with cost share, and a shortcut
// into the full dashboard. Everything reuses the tray title's
// aggregation (main pushes on every updateTrayTitle), so panel, tray and
// dashboard never disagree. The page itself is inline — same pattern as
// TRAY_RENDER_PAGE, no new files.
const PANEL_W = 320;
const PANEL_H = 540;

// Palette mirrors server/ui/dashboard.html :root (dark-only) — keep in sync,
// same rule as trayMoney/trayFmtTok.
const PANEL_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; background: transparent; }
  [hidden] { display: none !important; }
  :focus-visible { outline: 2px solid #33cc99; outline-offset: 2px; }
  #card {
    box-sizing: border-box; height: 100%; display: flex; flex-direction: column;
    gap: 8px; padding: 14px 16px;
    background: #171717; color: #ffffff;
    border: 1px solid #292929; border-radius: 6px;
    font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-user-select: none; user-select: none;
  }
  .label { font-size: 11px; font-weight: 600; letter-spacing: .04em; color: #858585; }
  #chips { display: flex; gap: 5px; }
  #chips button {
    flex: 1; padding: 4px 0; border: 1px solid #292929; border-radius: 4px;
    background: transparent; color: #a1a1a1; font-size: 11px; cursor: pointer;
  }
  #chips button:hover { border-color: #858585; color: #ffffff; }
  #chips button.active { background: #292929; color: #ffffff; border-color: #858585; }
  .costr { display: flex; align-items: baseline; gap: 8px; }
  .cost { font-size: 28px; font-weight: 700; letter-spacing: -.02em; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .delta { font-size: 11px; font-weight: 600; color: #858585; font-variant-numeric: tabular-nums; }
  .delta.up { color: #33cc99; }
  .delta.down { color: #f87171; }
  .tstats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .tstat { min-width: 0; background: #1f1f1f; border: 1px solid #292929; border-radius: 4px; padding: 5px 8px; }
  .tstat span { display: block; font-size: 9px; color: #858585; }
  .tstat b { display: block; margin-top: 1px; font-size: 13px; font-weight: 700; color: #ffffff; font-variant-numeric: tabular-nums; }
  .tstat.accent b { color: #33cc99; }
  .tbar { height: 6px; border-radius: 3px; background: #3a3a3a; overflow: hidden; }
  .tbar i { display: block; height: 100%; width: 0; background: #33cc99; border-radius: 3px; }
  .tbarlbl { display: flex; justify-content: space-between; margin-top: 2px; font-size: 8px; color: #858585; font-variant-numeric: tabular-nums; }
  .tbarlbl span:first-child { color: #33cc99; }
  .asof { font-size: 10px; color: #858585; font-variant-numeric: tabular-nums; }
  .foot { display: flex; gap: 6px; margin-top: 2px; }
  #summary { flex: 1; min-height: 0; overflow-y: auto; }
  .section-title { font-size: 10px; font-weight: 600; color: #858585; margin: 12px 0 7px; }
  #bars { display: flex; align-items: flex-end; gap: 5px; height: 48px; }
  .bar { flex: 1; height: 100%; min-width: 0; display: flex; flex-direction: column; justify-content: flex-end; }
  .bar i { display: block; background: #33cc99; border-radius: 3px 3px 1px 1px; min-height: 2px; }
  #axis { position: relative; height: 12px; font-size: 9px; color: #858585; font-variant-numeric: tabular-nums; }
  .tick { position: absolute; top: 0; white-space: nowrap; }
  .tick.first { left: 0; }
  .tick.last { right: 0; }
  .tick.mid { left: 50%; transform: translateX(-50%); }
  #models { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; border-top: 1px solid #292929; }
  .mitem { display: flex; flex-direction: column; gap: 3px; }
  .mrow { display: flex; align-items: baseline; gap: 8px; font-size: 12px; }
  .mname { flex: 1; color: #a1a1a1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mtok { color: #858585; font-size: 10px; white-space: nowrap; flex: 0 0 44px; text-align: right; }
  .mcost { color: #ffffff; font-weight: 600; white-space: nowrap; flex: 0 0 88px; text-align: right; font-variant-numeric: tabular-nums; }
  .mtrack { height: 3px; background: #232323; border-radius: 2px; overflow: hidden; }
  .mtrack i { display: block; height: 100%; background: #33cc99; border-radius: 2px; }
  #quotas { display: flex; flex-direction: column; gap: 9px; }
  .qrow { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 12px; }
  .qname { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .qlabel { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .qplan { flex-shrink: 0; background: #2f2f2f; color: #d4d4d4; border-radius: 4px; padding: 1px 6px; font-size: 9px; font-weight: 600; }
  .qchip { flex-shrink: 0; color: #fbbf24; background: rgba(251,191,36,.13); border-radius: 999px; padding: 1px 7px; font-size: 9px; font-weight: 600; }
  [data-tip] { cursor: help; }
  #tip {
    position: fixed; z-index: 10; left: 0; top: 0; max-width: 264px; padding: 6px 9px;
    background: #252526; color: #d4d4d4; border: 1px solid #3c3c3c; border-radius: 4px;
    font-size: 11px; line-height: 1.5; white-space: pre-line; font-variant-numeric: tabular-nums;
    pointer-events: none; opacity: 0; transition: opacity .1s;
  }
  #tip.show { opacity: 1; }
  .qvalue { font-weight: 600; color: #33cc99; font-variant-numeric: tabular-nums; }
  .qvalue.warn { color: #fbbf24; }
  .qvalue.full { color: #f87171; }
  .qvalue.unknown, .empty { color: #858585; font-size: 11px; }
  .qnote { color: #858585; font-size: 10px; margin-top: 3px; font-variant-numeric: tabular-nums; }
  #open {
    flex: 1; padding: 7px 0; border: 1px solid #292929; border-radius: 4px;
    background: transparent; color: #a1a1a1; font-size: 12px; cursor: pointer;
  }
  #open:hover, #sync:hover:not(:disabled) { border-color: #858585; color: #ffffff; }
  #sync {
    padding: 7px 12px; border: 1px solid #292929; border-radius: 4px;
    background: transparent; color: #a1a1a1; font-size: 12px; cursor: pointer; white-space: nowrap;
  }
  #sync:disabled { opacity: .5; cursor: default; }
  #ver { text-align: center; font-size: 9px; color: #6e6e6e; letter-spacing: .02em; font-variant-numeric: tabular-nums; }
</style></head><body><div id="card">
  <div class="label" id="label"></div>
  <div id="chips">
    <button data-kind="today">今天</button>
    <button data-kind="hours" data-h="24">24H</button>
    <button data-kind="preset" data-days="7">7D</button>
    <button data-kind="preset" data-days="30">30D</button>
  </div>
  <div class="costr"><span class="cost" id="cost"></span><span class="delta" id="delta" hidden></span></div>
  <div class="tstats">
    <div class="tstat"><span>總 Token</span><b id="t-total">—</b></div>
    <div class="tstat accent"><span>新 Token</span><b id="t-fresh">—</b></div>
    <div class="tstat"><span>快取讀</span><b id="t-cache">—</b></div>
    <div class="tstat accent"><span>命中率</span><b id="t-hit">—</b></div>
  </div>
  <div class="tbar"><i id="tbar-new"></i></div>
  <div class="tbarlbl"><span id="tbar-new-lbl">新 0%</span><span id="tbar-cache-lbl">快取 0%</span></div>
  <div class="asof" id="asof" hidden></div>
  <div id="summary">
  <div class="section-title">模型 · 新 Token / 成本</div>
  <div id="models"></div>
  <div class="section-title">區間成本趨勢</div>
  <div id="bars"></div>
  <div id="axis"></div>
  <div class="section-title" id="quotas-title">目前配額 · 5 小時窗口（非所選區間）</div>
  <div id="quotas"></div>
  </div>
  <div class="foot">
    <button id="sync">更新</button>
    <button id="open">Open Dashboard</button>
  </div>
  <div id="ver"><span class="ver-num"></span></div>
</div>
<div id="tip"></div><script>
  // Instant hover tips mirroring the dashboard's data-tip system: the native
  // title attribute waits ~1s to appear and the 60s re-render cancels it.
  const tip = document.getElementById('tip');
  const card = document.getElementById('card');
  let tipTarget = null;
  function hideTip() { tipTarget = null; tip.classList.remove('show'); }
  function moveTip(x, y) {
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(x + 12, window.innerWidth - r.width - 4)) + 'px';
    tip.style.top = Math.max(4, Math.min(y + 16, window.innerHeight - r.height - 4)) + 'px';
  }
  card.addEventListener('pointerover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (t && t !== tipTarget) {
      tipTarget = t;
      tip.textContent = t.dataset.tip;
      tip.classList.add('show');
      moveTip(e.clientX, e.clientY);
    }
  });
  card.addEventListener('pointermove', (e) => { if (tipTarget) moveTip(e.clientX, e.clientY); });
  card.addEventListener('pointerout', (e) => {
    if (tipTarget && !tipTarget.contains(e.relatedTarget)) hideTip();
  });
  function renderPanel(o) {
    hideTip(); // the rows below are rebuilt every push; never strand a tip on a detached node
    document.getElementById('label').textContent = o.label;
    document.querySelectorAll('#chips button').forEach((b) => {
      const k = b.dataset.kind;
      let active = o.range.kind === k;
      if (k === 'preset') active = o.range.kind === 'preset' && o.range.days === Number(b.dataset.days);
      if (k === 'hours') active = o.range.kind === 'hours' && o.range.h === Number(b.dataset.h);
      b.classList.toggle('active', active);
    });
    document.getElementById('cost').textContent = o.cost;
    const d = document.getElementById('delta');
    if (o.delta) {
      d.textContent = '較前期 ' + o.delta.txt;
      d.className = 'delta ' + o.delta.cls;
      d.hidden = false;
    } else {
      d.hidden = true;
    }
    document.getElementById('t-total').textContent = o.tok;
    document.getElementById('t-fresh').textContent = o.fresh;
    document.getElementById('t-cache').textContent = o.cache ? o.cache.read : '—';
    document.getElementById('t-hit').textContent = o.cache ? o.cache.hit + '%' : '—';
    const newPct = o.newPct || 0;
    document.getElementById('tbar-new').style.width = (newPct > 0 ? Math.max(1, newPct) : 0) + '%';
    document.getElementById('tbar-new-lbl').textContent = '新 ' + newPct.toFixed(1) + '%';
    document.getElementById('tbar-cache-lbl').textContent = '快取 ' + (100 - newPct).toFixed(1) + '%';
    const asof = document.getElementById('asof');
    asof.hidden = !o.asOf;
    if (o.asOf) asof.textContent = '更新於 ' + o.asOf;
    const ver = document.getElementById('ver');
    ver.hidden = !o.version;
    if (o.version) document.querySelector('#ver .ver-num').textContent = 'v' + o.version;
    const bars = document.getElementById('bars');
    bars.textContent = '';
    const max = Math.max(...o.series.map((x) => x.v), 0.0001);
    for (const x of o.series) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.title = x.t + ' — $' + x.v.toFixed(2);
      const fill = document.createElement('i');
      fill.style.height = Math.max(3, Math.round((x.v / max) * 100)) + '%';
      bar.append(fill);
      bars.append(bar);
    }
    // Mid ticks sit over their bar's center (left = (i+0.5)/n); endpoints pin
    // to the edges so nothing clips.
    const axis = document.getElementById('axis');
    axis.textContent = '';
    const n = o.series.length;
    for (const tick of o.ticks) {
      const s = document.createElement('span');
      s.textContent = tick.t;
      s.className = 'tick ' + (tick.i === 0 ? 'first' : tick.i === n - 1 ? 'last' : 'mid');
      if (s.className.includes('mid')) {
        s.style.left = (((tick.i + 0.5) / n) * 100).toFixed(2) + '%';
        s.style.transform = 'translateX(-50%)';
      }
      axis.append(s);
    }
    const models = document.getElementById('models');
    models.textContent = '';
    if (!o.models.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '此區間無模型使用紀錄';
      models.append(empty);
    }
    for (const m of o.models) {
      const item = document.createElement('div');
      item.className = 'mitem';
      item.title = m.model + ' — 新 ' + m.tokens + ' tokens — ' + m.cost + ' (' + m.pct + '% 成本)';
      const row = document.createElement('div');
      row.className = 'mrow';
      const name = document.createElement('span');
      name.className = 'mname';
      name.textContent = m.model;
      const tk = document.createElement('span');
      tk.className = 'mtok';
      tk.textContent = m.tokens;
      const cost = document.createElement('span');
      cost.className = 'mcost';
      cost.textContent = m.cost + ' · ' + m.pct + '%';
      row.append(name, tk, cost);
      const track = document.createElement('div');
      track.className = 'mtrack';
      const share = document.createElement('i');
      share.style.width = m.pct + '%';
      track.append(share);
      item.append(row, track);
      models.append(item);
    }
    const quotas = document.getElementById('quotas');
    quotas.textContent = '';
    // No enabled quota products -> drop the whole section, header included.
    document.getElementById('quotas-title').hidden = o.quotas.length === 0;
    quotas.hidden = o.quotas.length === 0;
    for (const q of o.quotas) {
      const item = document.createElement('div');
      if (q.tip) item.dataset.tip = q.tip;
      const row = document.createElement('div');
      row.className = 'qrow';
      // The subscription tier rides beside the product name, the way the
      // dashboard's card head shows it; the value stays pinned right, and the
      // name ellipsises before the badge does.
      const name = document.createElement('span');
      name.className = 'qname';
      const product = document.createElement('span');
      product.className = 'qlabel';
      product.textContent = q.label;
      name.append(product);
      if (q.plan) {
        const plan = document.createElement('span');
        plan.className = 'qplan';
        plan.textContent = q.plan;
        name.append(plan);
      }
      if (q.credits) {
        const chip = document.createElement('span');
        chip.className = 'qchip';
        chip.textContent = '重置券 ×' + q.credits;
        name.append(chip);
      }
      const value = document.createElement('span');
      value.className = 'qvalue ' + (q.remaining === null ? 'unknown' : q.tone);
      value.textContent = q.remaining === null ? '未取得' : '剩餘 ' + q.remaining + '%';
      row.append(name, value);
      item.append(row);
      if (q.remaining !== null) {
        const note = document.createElement('div');
        note.className = 'qnote';
        note.textContent = q.note;
        item.append(note);
      }
      quotas.append(item);
    }
  }
  // Chips ask main to change the canonical range; the refreshed push (same
  // updateTrayTitle path) comes back with new numbers AND the new active chip.
  document.querySelectorAll('#chips button').forEach((b) => {
    b.addEventListener('click', () => {
      const kind = b.dataset.kind;
      const r = kind === 'today' ? { kind: 'today' }
        : kind === 'hours' ? { kind: 'hours', h: Number(b.dataset.h) }
        : { kind: 'preset', days: Number(b.dataset.days) };
      window.vibeDesktop.setRange(r);
    });
  });
  document.getElementById('open').addEventListener('click', () => {
    window.vibeDesktop.openDashboard();
    window.close();
  });
  // Runs the same single-flight CLI sync the dashboard's 更新 button uses;
  // main refreshes tray + panel when it lands.
  const syncBtn = document.getElementById('sync');
  syncBtn.addEventListener('click', async () => {
    if (syncBtn.disabled) return;
    syncBtn.disabled = true;
    syncBtn.textContent = '更新中…';
    try { await window.vibeDesktop.syncNow(); } catch { /* main reports failures itself */ }
    syncBtn.disabled = false;
    syncBtn.textContent = '更新';
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });
</script></body></html>`;

let panel = null;
let panelHideTimer = null;

function createTrayPanel() {
  panel = new BrowserWindow({
    width: PANEL_W,
    height: PANEL_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      additionalArguments: [`--vibe-app-version=${app.getVersion()}`],
    },
  });
  // Stay above fullscreen apps and on every Space, like a real NSPopover.
  panel.setAlwaysOnTop(true, 'screen-saver');
  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  panel.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PANEL_PAGE));
  // Clicking anywhere outside must dismiss the panel — but the tray click that
  // re-toggles it also blurs it first, so hide on a short delay and let
  // toggleTrayPanel cancel the timer.
  panel.on('blur', () => {
    clearTimeout(panelHideTimer);
    panelHideTimer = setTimeout(() => { if (panel && !panel.isDestroyed()) panel.hide(); }, 150);
  });
  panel.on('closed', () => { panel = null; });
}

function positionTrayPanel() {
  const b = tray.getBounds();
  const { workArea } = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y });
  let x = b.x + Math.round(b.width / 2) - Math.round(PANEL_W / 2);
  x = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - PANEL_W - 8));
  let y = b.y + b.height + 5;
  if (y + PANEL_H > workArea.y + workArea.height) y = b.y - PANEL_H - 5;
  panel.setPosition(x, y, false);
}

function toggleTrayPanel() {
  if (!panel || panel.isDestroyed()) createTrayPanel();
  clearTimeout(panelHideTimer);
  if (panel.isVisible()) {
    panel.hide();
    return;
  }
  positionTrayPanel();
  panel.show();
  panel.focus();
  // Chromium hands initial focus to the first button (今天 chip) and marks it
  // :focus-visible — a green ring on every open. Blur it; real Tab navigation
  // still gets the ring.
  panel.webContents
    .executeJavaScript('document.activeElement && document.activeElement.blur()')
    .catch(() => {});
  // Fill the freshly shown card. If the page is still loading, the immediate
  // push no-ops (caught rejection) and this retry fills it on load.
  if (panel.webContents.isLoading()) {
    panel.webContents.once('did-finish-load', () => { if (panel.isVisible()) updateTrayTitle(); });
  }
  updateTrayTitle();
}

// Push is best-effort: panel may be closed mid-render; the 60s tick catches up.
function pushTrayPanel(stats) {
  if (!panel || panel.isDestroyed() || !panel.isVisible()) return;
  panel.webContents
    .executeJavaScript(`renderPanel(${JSON.stringify(stats)})`)
    .catch(() => {});
}


// Quota sync opt-in lives in the shared ~/.vibe-usage/config.json — the same
// fields the web dashboard's 管理 menu writes and the CLI reads. The tray
// mirrors those toggles natively; changes take effect on the daemon's next
// sync cycle. The server endpoint is the single writer path (validation plus
// the quotaSyncApiUrl binding), exactly like the web menu.
const QUOTA_PRODUCTS = [
  { id: 'codex', label: 'Codex' },
  { id: 'commandcode', label: 'CommandCode' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'opencode-go', label: 'OpenCode Go' },
];

function readConfigValue(key) {
  try {
    const dir = process.env.VIBE_USAGE_CONFIG_DIR?.trim() || join(homedir(), '.vibe-usage');
    return JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'))?.[key];
  } catch {
    return undefined;
  }
}

function quotaSyncEnabled() {
  const ids = readConfigValue('quotaSyncProducts');
  return Array.isArray(ids) ? ids.filter((id) => QUOTA_PRODUCTS.some((p) => p.id === id)) : [];
}

let quotaToggling = null;
function toggleQuotaProduct(id, on) {
  if (quotaToggling) return quotaToggling;
  quotaToggling = (async () => {
    const current = quotaSyncEnabled();
    const next = on ? [...new Set([...current, id])] : current.filter((x) => x !== id);
    try {
      const key = readConfigValue('apiKey');
      const res = await fetch(`http://${HOST}:${PORT}/api/usage/quota-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ products: next }),
      });
      if (!res.ok) {
        const why = res.status === 409 ? 'apiUrl must point at this machine (loopback)' : `HTTP ${res.status}`;
        dialog.showErrorBox('Quota sync', `Could not update quota products: ${why}`);
      }
    } catch (err) {
      dialog.showErrorBox('Quota sync', `Could not reach the local server: ${err.message}`);
    } finally {
      refreshTrayMenu();
    }
  })();
  const done = quotaToggling.finally(() => { quotaToggling = null; });
  quotaToggling = done;
  return done;
}

// The tray mirrors quotaSyncProducts from the shared config; the web 管理
// menu, the CLI (`quota sync enable/disable`), and manual edits all write
// that same file — watch it so the checkboxes never go stale, whichever
// surface changed it. Atomic writers replace the file (rename), so watch
// the directory and filter by name.
function watchQuotaConfig() {
  const dir = process.env.VIBE_USAGE_CONFIG_DIR?.trim() || join(homedir(), '.vibe-usage');
  let timer = null;
  try {
    watch(dir, (_event, fileName) => {
      if (fileName && fileName !== 'config.json') return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (tray) refreshTrayMenu(); }, 250);
    });
  } catch { /* config dir may not exist on a fresh machine yet */ }
}

let trayMenu = null;
function refreshTrayMenu() {
  const enabled = quotaSyncEnabled();
  trayMenu = Menu.buildFromTemplate([
    {
      label: 'Open Dashboard',
      click: () => { showDashboard(); },
    },
    { type: 'separator' },
    { label: 'Quota Sync (applies on next daemon run)', enabled: false },
    ...QUOTA_PRODUCTS.map((product) => ({
      label: product.label,
      type: 'checkbox',
      checked: enabled.includes(product.id),
      click: (mi) => toggleQuotaProduct(product.id, mi.checked),
    })),
    { type: 'separator' },
    {
      label: 'Launch at Login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (mi) => app.setLoginItemSettings({ openAtLogin: mi.checked }),
    },
    {
      label: 'Usage Daemon (background)',
      type: 'checkbox',
      checked: daemonInstalled(),
      click: (mi) => { if (mi.checked) installDaemon(); else uninstallDaemon(); },
    },
    { type: 'separator' },
    { label: 'About Vibe Usage Desktop', click: () => { createAboutWindow(); } },
    {
      label: 'Quit',
      click: () => { app.isQuitting = true; app.quit(); },
    },
  ]);
  // macOS pops the cached menu on right-click (see createTray); elsewhere the
  // menu stays attached so plain clicks open it.
  if (process.platform !== 'darwin') tray.setContextMenu(trayMenu);
}

// --- About: the one place that answers "which build is this?" ---
// package.json is the single source of truth; the packaged app exposes it as
// app.getVersion(). The bundled CLI carries upstream's numbering (0.13.x) and
// that number does not move when the fork changes, so the vendored commit is
// reported beside it — that is what distinguishes one build's CLI snapshot.
function bundledCliVersion() {
  try {
    return JSON.parse(readFileSync(join(__dirname, 'cli', 'package.json'), 'utf-8')).version || null;
  } catch {
    return null;
  }
}

function bundledCliCommit() {
  try {
    const ref = JSON.parse(readFileSync(join(__dirname, 'cli', 'vendor-ref.json'), 'utf-8')).commit;
    return typeof ref === 'string' && ref.trim() ? ref.trim().slice(0, 7) : null;
  } catch {
    return null;
  }
}

function platformLabel() {
  const name = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] || process.platform;
  return `${name} ${process.arch}`;
}

function aboutValues() {
  return {
    version: app.getVersion(),
    platform: platformLabel(),
    cli: bundledCliVersion(),
    cliCommit: bundledCliCommit(),
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node,
  };
}

const ABOUT_W = 360;
const ABOUT_H = 320;
let aboutWin = null;

// A small frameless panel rather than dialog.showMessageBox: the native alert
// put the long "Electron · Chromium · Node" line in a narrow column (wrapped
// mid-version) and left an empty band above the buttons.
function createAboutWindow() {
  if (aboutWin && !aboutWin.isDestroyed()) {
    aboutWin.show();
    aboutWin.focus();
    return;
  }
  const values = aboutValues();
  let iconDataUrl = '';
  try {
    iconDataUrl = nativeImage
      .createFromPath(join(__dirname, 'build', 'icon.png'))
      .resize({ width: 88 })
      .toDataURL();
  } catch { /* icon is optional */ }

  aboutWin = new BrowserWindow({
    width: ABOUT_W,
    height: ABOUT_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  aboutWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(aboutHtml({ ...values, iconDataUrl })));
  aboutWin.once('ready-to-show', () => {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    aboutWin.setPosition(
      Math.round(workArea.x + (workArea.width - ABOUT_W) / 2),
      Math.round(workArea.y + (workArea.height - ABOUT_H) / 2),
      false,
    );
    aboutWin.show();
    aboutWin.focus();
  });
  aboutWin.on('closed', () => {
    aboutWin = null;
    if (!win || !win.isVisible()) hideFromDock();
  });
}

// macOS needs a real application menu for About and the standard Edit
// shortcuts; on the menu-on-tray platforms the default Electron menu (About
// Electron, DevTools) is noise, so drop it and keep everything in the tray.
function installApplicationMenu() {
  const about = { label: 'About Vibe Usage Desktop', click: () => { createAboutWindow(); } };
  if (process.platform !== 'darwin') {
    // Replace the default Electron menu (its Help > About shows Electron, not
    // this app) while keeping the standard Edit/View accelerators.
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      { label: 'Help', submenu: [about] },
    ]));
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Vibe Usage Desktop',
      submenu: [
        about,
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit Vibe Usage Desktop' },
      ],
    },
    // File > Close (Cmd+W) hides the window and leaves the app in the menu
    // bar; the default Electron menu had it and the custom menu must keep it.
    { label: 'File', submenu: [{ role: 'close' }] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

// --- vibe-usage daemon service management (delegates to the CLI) ---
// Service-file locations mirror vibe-usage's daemon-service.js getServicePaths().
const DAEMON_LABEL = 'ai.vibecafe.vibe-usage';
const DAEMON_UNIT = 'vibe-usage';
const NPM_PKG = '@vibe-cafe/vibe-usage';

function daemonServiceFile() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`);
  if (process.platform === 'linux') return join(homedir(), '.config', 'systemd', 'user', `${DAEMON_UNIT}.service`);
  if (process.platform === 'win32') return join(homedir(), '.vibe-usage', 'daemon-task.xml');
  return null;
}

// Mirrors the CLI's installed-state semantics (daemon-service.js): launchd/
// systemd = service file exists; taskscheduler = live task OR leftover
// daemon-task.xml counts as installed, so the checkbox can always drive a
// clean uninstall. "Already installed" install-side checks live task only.
function daemonInstalled() {
  if (process.platform === 'win32') {
    let task = false;
    try {
      const r = spawnSync('schtasks', ['/Query', '/TN', 'vibe-usage'], { stdio: 'ignore', windowsHide: true });
      task = r.status === 0;
    } catch { /* schtasks missing — fall back to the file check */ }
    return task || existsSync(join(homedir(), '.vibe-usage', 'daemon-task.xml'));
  }
  const f = daemonServiceFile();
  return Boolean(f && existsSync(f));
}

function run(cmd, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...extraEnv } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (err) => resolve({ ok: false, out: String(err) }));
    p.on('close', (code) => resolve({ ok: code === 0, out }));
  });
}

// Locate the CLI. Preferred: the copy bundled in ./cli, run via this app's own
// Electron binary in Node mode — no npm/Node install required on the user's
// machine. Fallbacks: PATH binary; the launchd plist the CLI itself wrote
// (ProgramArguments = [node, script, 'daemon']) so repo-checkout installs work.
const bundledCli = () => {
  let bin = join(__dirname, 'cli', 'bin', 'vibe-usage.js');
  // In a packaged app the CLI lives in app.asar.unpacked (see electron-builder
  // asarUnpack) because ELECTRON_RUN_AS_NODE cannot execute scripts inside the
  // asar archive — translate the asar path Electron reports to the real one.
  bin = bin.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`);
  // client-meta reports VIBE_USAGE_SURFACE_VERSION as surfaceVersion, so the
  // server records which desktop build produced the usage; the CLI keeps its
  // own 0.13.x version for `--version`.
  return existsSync(bin)
    ? {
        cmd: process.execPath,
        pre: [bin],
        env: { ELECTRON_RUN_AS_NODE: '1', VIBE_USAGE_SURFACE_VERSION: app.getVersion() },
      }
    : null;
};

async function findDaemonCli() {
  const bundled = bundledCli();
  if (bundled) return bundled;
  const which = process.platform === 'win32' ? 'where' : 'which';
  const w = await run(which, ['vibe-usage']);
  if (w.ok && w.out.trim()) return { cmd: w.out.trim().split('\n')[0], pre: [] };
  if (process.platform === 'darwin' && daemonInstalled()) {
    try {
      const strings = [...readFileSync(daemonServiceFile(), 'utf8').matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
      const i = strings.indexOf('daemon');
      if (i >= 2) return { cmd: strings[i - 2], pre: [strings[i - 1]] };
    } catch { /* unreadable plist — fall through */ }
  }
  return null;
}

async function installDaemon() {
  let cli = await findDaemonCli();
  if (!cli) {
    const r = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Install', 'Cancel'],
      defaultId: 0,
      title: 'Vibe Usage Desktop',
      message: 'Install the vibe-usage CLI globally?',
      detail: `The background daemon needs the CLI.\n\nThis runs: npm install -g ${NPM_PKG}`,
    });
    if (r.response !== 0) { refreshTrayMenu(); return; }
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const inst = await run(npm, ['install', '-g', NPM_PKG]);
    if (!inst.ok) {
      dialog.showErrorBox('vibe-usage install failed', inst.out.trim() || 'npm install -g failed');
      refreshTrayMenu();
      return;
    }
    cli = await findDaemonCli();
  }
  if (!cli) {
    dialog.showErrorBox('vibe-usage CLI not found', 'npm install reported success but the CLI is still not on PATH.');
    refreshTrayMenu();
    return;
  }
  ensureLocalCliConfig();
  const res = await run(cli.cmd, [...cli.pre, 'daemon', 'install'], cli.env);
  if (!daemonInstalled()) dialog.showErrorBox('daemon install failed', res.out.trim() || 'unknown error');
  refreshTrayMenu();
}

// Startup nudge: a fresh machine has no daemon, so the shared data file never
// gets refreshed (the daemon is what syncs every 30m). Ask before installing
// anything — the tray menu's own toggle remains the manual path, and machines
// that already have the daemon see nothing.
async function offerDaemonInstall() {
  if (daemonInstalled()) return;
  const r = await dialog.showMessageBox({
    type: 'question',
    buttons: ['安裝', '稍後'],
    defaultId: 0,
    cancelId: 1,
    title: 'Vibe Usage Desktop',
    message: '要開啟背景自動同步嗎？',
    detail: '安裝 vibe-usage daemon 後，使用量會每 30 分鐘自動更新，不必手動按「更新」。之後可從選單列的「Usage Daemon」隨時關閉。',
  });
  if (r.response === 0) await installDaemon();
}

// Fresh-machine pairing: write ~/.vibe-usage/config.json so the daemon feeds
// this app's embedded server (same file the CLI and server both read; see
// vibe-usage config.js and server.js resolveExpectedKey). Never touch an
// existing config — that is a deliberate cloud or local pairing.
function ensureLocalCliConfig() {
  const dir = process.env.VIBE_USAGE_CONFIG_DIR?.trim() || join(homedir(), '.vibe-usage');
  const cfgPath = join(dir, 'config.json');
  if (existsSync(cfgPath)) return;
  const apiKey = 'vbu_' + randomBytes(24).toString('hex');
  mkdirSync(dir, { recursive: true });
  // File holds a vbu_ API key — owner-only on POSIX (best effort on Windows).
  writeFileSync(cfgPath, JSON.stringify({ apiUrl: `http://127.0.0.1:${PORT}`, apiKey }, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(cfgPath, 0o600); } catch { /* Windows permission model differs */ }
}

async function uninstallDaemon() {
  const cli = await findDaemonCli();
  if (!cli) {
    dialog.showErrorBox('vibe-usage CLI not found', 'Cannot locate the CLI that installed the daemon. Uninstall manually with: vibe-usage daemon uninstall');
    refreshTrayMenu();
    return;
  }
  const res = await run(cli.cmd, [...cli.pre, 'daemon', 'uninstall'], cli.env);
  if (daemonInstalled()) dialog.showErrorBox('daemon uninstall failed', res.out.trim() || 'unknown error');
  refreshTrayMenu();
}



app.on('before-quit', () => { app.isQuitting = true; });

// Dashboard "更新" button: run a one-shot `vibe-usage sync` (parse local usage
// files -> POST to this server), then the caller re-fetches the view. Guarded
// so overlapping clicks share one sync.
let syncing = null;
ipcMain.handle('vibe-sync', () => {
  if (syncing) return syncing;
  syncing = (async () => {
    // Machines without the official codex CLI have nobody to refresh the
    // OAuth token we wrote — top it up (cheap no-op while fresh) so the
    // sync never reads an expired ~/.codex/auth.json.
    try {
      await refreshIfExpiring({ log: (m) => logEvent('codex-oauth', m) });
    } catch (err) {
      logEvent('codex-oauth', 'refresh skipped: ' + ((err && err.message) || err));
    }
    const cli = await findDaemonCli();
    if (!cli) return { ok: false, out: 'vibe-usage CLI not found' };
    const res = await run(cli.cmd, [...cli.pre, 'sync'], cli.env);
    return { ok: res.ok, out: res.out.slice(-2000) };
  })();
  // Synced data lands in the shared file — refresh tray readout and the
  // quick panel (the dashboard refreshes itself from the resolved promise).
  const done = syncing.finally(() => { syncing = null; updateTrayTitle(); });
  syncing = done;
  return done;
});

// Quota card 登入/安裝 buttons: per-product official login. The binary is
// checked at click time — present, the platform's terminal runs the tool's own
// login command (each official login opens its browser OAuth itself and writes
// the credential file the quota providers read); missing, the product site
// opens instead. Ids are allowlisted and commands are static constants, never
// built from renderer input.
const QUOTA_LOGIN = {
  codex: { bin: ['codex'], cmd: 'codex login', url: 'https://github.com/openai/codex' },
  'claude-code': { bin: ['claude'], cmd: 'claude', hint: '已開啟 claude — 輸入 /login 登入', url: 'https://docs.anthropic.com/en/docs/claude-code/overview' },
  commandcode: { bin: ['command-code', 'cmd'], cmd: 'cmd login', url: 'https://commandcode.ai' },
  'opencode-go': { bin: ['opencode'], cmd: 'opencode auth login', url: 'https://opencode.ai/docs' },
};

// Claude's CLI can live where PATH never looks: when the user never installed it
// separately, the only copy is the one Claude Desktop ships under "Application
// Support", and a bare `claude` resolves to nothing. The quota providers already
// know how to find it (PATH, version managers, the usual prefixes and both
// Desktop bundle layouts), so the login action asks them instead of repeating a
// weaker search — a machine whose only Claude Code is Desktop's used to log
// `detected binary=none` and do nothing while its card asked to re-login.
async function claudeLoginBinary() {
  // In a packaged app the CLI lives in app.asar.unpacked (see electron-builder
  // asarUnpack), so the specifier resolves inside the archive where those files
  // are not — translate the path exactly like bundledCli does.
  const modulePath = join(__dirname, 'cli', 'src', 'quotas', 'providers', 'claude-code.js')
    .replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`);
  try {
    const { findClaudeBinary } = await import(pathToFileURL(modulePath).href);
    return findClaudeBinary();
  } catch {
    return null; // a broken or partial vendor sync must not take the button down
  }
}

// An absolute path run as a shell command needs quoting on POSIX, and Desktop's
// binary sits under "Application Support" — a directory name with a space.
function shellQuotedPath(path) {
  if (process.platform === 'win32') return JSON.stringify(path);
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

ipcMain.handle('vibe-quota-login', async (_event, productId) => {
  const act = QUOTA_LOGIN[productId];
  if (!act) return { action: 'none' };
  const claude = productId === 'claude-code' ? await claudeLoginBinary() : null;
  const bin = claude || firstBinOnPath(act.bin);
  const command = claude ? shellQuotedPath(claude) : act.cmd;
  logEvent('quota-login', 'detected binary=' + (bin || 'none'), { product: productId });
  return openProductLogin({
    bin,
    command,
    url: act.url,
    hint: act.hint || ('已開啟終端機：' + act.cmd),
    openExternal: (url) => shell.openExternal(url),
  });
});

ipcMain.handle('vibe-open-external', (_event, url) => {
  if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url);
  return { ok: true };
});

// In-app codex OAuth (Phase 1): pi-ai drives the browser flow, the credential
// lands in ~/.codex/auth.json (official format), then a one-shot sync fills
// the card immediately. Single-flight like vibe-sync. On failure the renderer
// falls back to the guided path (Terminal / 官網), which reports its own toast.
let oauthLogin = null;
ipcMain.handle('vibe-quota-oauth-login', (_event, productId) => {
  if (productId !== 'codex') return Promise.resolve({ ok: false, error: 'unsupported_product' });
  if (oauthLogin) return oauthLogin;
  oauthLogin = (async () => {
    try {
      await loginCodex({
        openUrl: (url) => shell.openExternal(url),
        log: (m) => logEvent('codex-oauth', m),
      });
      // Return the moment the credential lands — the renderer runs the sync
      // (refreshNow), so the user sees 已登入 immediately instead of after
      // a 30-60s CLI sync inside one silent IPC round-trip.
      return { ok: true };
    } catch (err) {
      logEvent('codex-oauth', 'login failed: ' + ((err && err.message) || err));
      return { ok: false, error: String((err && err.message) || err) };
    }
  })();
  const done = oauthLogin.finally(() => { oauthLogin = null; });
  oauthLogin = done;
  return done;
});

// Phase 2: in-app API-key login (Command Code / OpenCode Go). The key is
// validated against the official endpoint first — only a valid key is ever
// persisted. Returns as soon as the credential is written; the renderer
// kicks the usual sync (refreshNow) so feedback is immediate instead of
// waiting out a ~30-60s CLI sync inside one IPC round-trip.
ipcMain.handle('vibe-quota-key-login', async (_event, productId, key) => {
  try {
    const login = productId === 'commandcode' ? loginCommandcode
      : productId === 'opencode-go' ? loginOpencodeGo : null;
    if (!login) return { ok: false, error: 'unsupported_product' };
    const res = await login(key);
    logEvent('key-login', res.ok ? 'ok (credential written)' : 'failed: ' + res.error, { product: productId });
    return res;
  } catch (err) {
    logEvent('key-login', 'error: ' + ((err && err.message) || err), { product: productId });
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Every quit path (menu role, Cmd+Q, dock) must mark the close as a real quit;
// the window's close handler otherwise hides it and keeps the app in the tray.
app.on('before-quit', () => { app.isQuitting = true; });

app.on('second-instance', () => {
  showDashboard();
});

app.on('activate', () => {
  showDashboard();
});

app.on('window-all-closed', (e) => {
  // Keep running in tray on all platforms; quit via tray menu.
});

if (IS_SMOKE) {
  app.whenReady().then(async () => {
    try {
      await startServer();
      if (portInUse) {
        throw new Error(
          `port ${PORT} is already in use — smoke would test another instance, not this build (set PORT to a free port)`,
        );
      }
      const res = await fetch(DASHBOARD_URL);
      const htmlOk = res.status === 200 && (await res.text()).includes('<html');
      console.log(`[smoke] GET / -> ${res.status}, html=${htmlOk}`);
      const probe = new BrowserWindow({
        show: false,
        webPreferences: {
          preload: join(__dirname, 'preload.cjs'),
          additionalArguments: [`--vibe-app-version=${app.getVersion()}`],
        },
      });
      await probe.loadURL(DASHBOARD_URL);
      const bridgeOk = await probe.webContents.executeJavaScript('typeof window.vibeDesktop?.syncNow === "function"');
      const bridgeVersion = await probe.webContents.executeJavaScript('window.vibeDesktop?.version');
      const badgeOk = await probe.webContents.executeJavaScript('document.getElementById("ver")?.hidden === false');
      const versionOk = bridgeVersion === app.getVersion();
      console.log(`[smoke] sandboxed preload sync bridge=${bridgeOk} version=${bridgeVersion} (${versionOk ? 'ok' : 'mismatch, expected ' + app.getVersion()})`);
      console.log(`[smoke] dashboard version badge=${badgeOk}`);
      app.exit(htmlOk && bridgeOk && versionOk && badgeOk ? 0 : 1);
    } catch (err) {
      console.error('[smoke] failed:', err);
      app.exit(1);
    }
  });
} else {
  app.whenReady().then(async () => {
    await startServer();
    installApplicationMenu();
    createTray();
    createWindow();
    offerDaemonInstall();
  });
}
