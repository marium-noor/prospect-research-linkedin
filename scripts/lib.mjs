// Shared by leads.mjs and enrich.mjs. Owns everything that must be deterministic:
// loading the lead list, column mapping, the 25-per-run cap, the 30-90s pacing,
// the timestamped log used for resuming, and CSV reading/writing.
// The browsing itself is done by Claude. A Google Sheet is never written to.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DIR = path.join(ROOT, '.research-leads'); // private run state, never committed
export const LEADS_DIR = path.join(ROOT, 'leads');     // where users drop their CSV files
export const OUT_DIR = path.join(ROOT, 'output');
const IMPORTS = path.join(DIR, 'imports');
const CONFIG = path.join(DIR, 'config.json'); // LinkedIn account + confirmed column mappings
const TEMPLATE = 'template.csv';
const MAX_PER_RUN = 25;
const GAP_MIN_S = 30;
const GAP_MAX_S = 90;

// ---------- small utilities ----------
export const readJson = (p, fallback) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);
export const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };
export const out = (v) => console.log(JSON.stringify(v, null, 2));
export const die = (msg) => { out({ status: 'ERROR', error: msg }); process.exit(1); };
export const norm = (s) => String(s ?? '').trim().toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (a, b) => a + crypto.randomInt(b - a + 1);

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true; else { flags[key] = next; i++; }
    } else pos.push(argv[i]);
  }
  return { pos, flags };
}

export function normalizeLinkedin(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
  const m = /^\/in\/([^/?#]+)/.exec(url.pathname);
  return m ? `https://www.linkedin.com/in/${m[1].toLowerCase()}/` : null;
}

// ---------- CSV ----------
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const csvCell = (v) => { v = String(v ?? ''); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const toCsv = (rows) => '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
// Stops spreadsheet apps from running page text as a formula.
export const safeText = (v) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return /^[=+\-@]/.test(s) ? "'" + s : s; };

export function readTable(csvPath) {
  const all = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const headers = all[0] ?? [];
  const rows = all.slice(1).map((r) => { const c = r.slice(); while (c.length < headers.length) c.push(''); return c; });
  return { headers, rows };
}

// Writes output/<fileName>. Falls back to a timestamped name if the file is open elsewhere (e.g. Excel).
export function writeCsvOutput(fileName, rows) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let file = path.join(OUT_DIR, fileName);
  const body = toCsv(rows);
  try { fs.writeFileSync(file, body); } catch {
    file = file.replace(/\.csv$/, `-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
    fs.writeFileSync(file, body);
  }
  return file;
}

// ---------- loading the lead list ----------
export function listLeadFiles() {
  if (!fs.existsSync(LEADS_DIR)) return [];
  return fs.readdirSync(LEADS_DIR).filter((f) => /\.csv$/i.test(f) && f.toLowerCase() !== TEMPLATE).sort();
}

// source = a .csv path, a file name inside leads/, nothing (use the only file in leads/),
// or a Google Sheets URL that is viewable by anyone with the link.
async function loadSource(arg, flags, logEvent) {
  if (!arg) {
    const files = listLeadFiles();
    if (files.length !== 1) {
      out(files.length
        ? { status: 'PICK_FILE', files: files.map((f) => `leads/${f}`) }
        : { status: 'NO_LEADS_FILE', folder: LEADS_DIR, template: path.join(LEADS_DIR, TEMPLATE) });
      process.exit(0);
    }
    arg = path.join(LEADS_DIR, files[0]);
  }

  const m = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/.exec(arg);
  if (!m) {
    if (/\.(xlsx|xls|numbers)$/i.test(arg)) die('That is not a CSV file. Open it and save or download it as CSV, then try again.');
    const p = [path.resolve(arg), path.join(LEADS_DIR, arg)].find((c) => fs.existsSync(c));
    if (!p) die(`No such file: ${arg}. Put your CSV in the leads folder: ${LEADS_DIR}`);
    return { key: p, slug: path.basename(p).replace(/\.csv$/i, ''), csvPath: p };
  }

  const sheetId = m[1];
  const g = /[#?&]gid=(\d+)/.exec(arg);
  const gid = g ? g[1] : null;
  const tab = typeof flags.tab === 'string' ? flags.tab.trim() : null; // sheet (tab) name inside the spreadsheet
  const key = `${sheetId}:${tab ? 'tab=' + tab.toLowerCase() : gid ?? 'first'}`;
  const slug = `sheet-${sheetId.slice(0, 8)}${tab ? '-' + tab.replace(/[^\w-]+/g, '_') : gid ? '-' + gid : ''}`;
  const csvPath = path.join(IMPORTS, `${slug}.csv`);
  fs.mkdirSync(IMPORTS, { recursive: true });

  if (typeof flags.csv === 'string') {
    const file = [path.resolve(flags.csv), path.join(LEADS_DIR, flags.csv)].find((c) => fs.existsSync(c));
    if (!file) die(`No such file: ${flags.csv}`);
    fs.copyFileSync(file, csvPath);
    logEvent('import', { key, tab, csvPath });
    return { key, slug, csvPath };
  }

  const exportUrl = tab
    ? `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(tab)}`
    : `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv${gid ? `&gid=${gid}` : ''}`;
  let ok = false;
  try {
    const res = await fetch(exportUrl, { redirect: 'follow' });
    const type = res.headers.get('content-type') || '';
    if (res.ok && type.includes('text/csv')) { fs.writeFileSync(csvPath, await res.text()); ok = true; }
  } catch { /* fall through */ }
  if (!ok) {
    out({
      status: 'SHEET_NOT_READABLE',
      reason: 'The Google Sheet is private (or could not be reached).',
      howTo: [
        'Either: in Google Sheets choose Share > General access > "Anyone with the link" (Viewer), then try again.',
        `Or keep it private: open ${tab ? `the tab "${tab}"` : 'the tab you want'}, choose File > Download > Comma-separated values (.csv), and give the path of the downloaded file.`,
      ],
    });
    process.exit(0);
  }
  logEvent('import', { key, tab, csvPath });
  return { key, slug, csvPath };
}

// ---------- column detection ----------
function detectColumns(headers, rows) {
  const h = headers.map(norm);
  const find = (re) => h.findIndex((x) => re.test(x));
  const liShare = (idx) => {
    const vals = rows.map((r) => r[idx]).filter((v) => String(v ?? '').trim());
    return vals.length ? vals.filter((v) => normalizeLinkedin(v)).length / vals.length : 0;
  };
  let name = [];
  const full = find(/^(full[\s_]*name|name|lead[\s_]*name|contact[\s_]*name|lead|contact|prospect)$/);
  const first = find(/^first[\s_]*name$/); const last = find(/^last[\s_]*name$/);
  if (full !== -1) name = [full];
  else if (first !== -1) name = last !== -1 ? [first, last] : [first];
  else { const any = h.findIndex((x) => x.includes('name') && !/company|firm|org|account/.test(x)); if (any !== -1) name = [any]; }
  const company = find(/company|firm|organi[sz]ation|employer|account/);
  let linkedin = -1; let best = 0;
  h.forEach((x, i) => { const share = liShare(i) + (x.includes('linkedin') ? 0.5 : 0); if (share > best) { best = share; linkedin = i; } });
  return { name, company: company === -1 ? null : company, linkedin: linkedin === -1 ? null : linkedin };
}
const describeMapping = (m, headers) => ({
  name: m.name.map((i) => headers[i]),
  company: m.company === null ? null : headers[m.company],
  linkedin: m.linkedin === null ? null : headers[m.linkedin],
});
function savedMappingStillValid(saved, headers) {
  if (!saved) return false;
  const idxs = [...saved.name, saved.company, saved.linkedin].filter((i) => i !== null);
  return idxs.every((i) => norm(headers[i]) === norm(saved.headerSnapshot[i]));
}
const leadName = (row, m) => m.name.map((i) => row[i] ?? '').join(' ').replace(/\s+/g, ' ').trim();

// ---------- the command runner ----------
// opts: runFile, logFile      where this command keeps its state
//       doneType              log event type that means "this lead is finished"
//       alreadyFilled(headers) optional: returns (row) => true when the sheet itself shows the lead is done
//       writeOutput(run, done) writes the result CSV, returns its path
//       commands(ctx)          command-specific commands (record a result, summary)
export async function runCli(opts) {
  const RUN = path.join(DIR, opts.runFile);
  const LOG = path.join(DIR, opts.logFile); // one timestamped line per event; source of truth for "already done"

  const logEvent = (type, data = {}) => {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), type, ...data }) + '\n');
  };
  const readLog = () => (!fs.existsSync(LOG) ? [] : fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  // Results keyed by normalized LinkedIn URL (rows can move; URLs do not).
  const doneFor = (key) => new Map(readLog().filter((e) => e.type === opts.doneType && e.key === key).map((e) => [e.url, e]));
  const writeOutput = (run) => opts.writeOutput(run, doneFor(run.key));
  const loadRun = () => readJson(RUN, null) ?? die('No run in progress. Run start first.');
  const saveRun = (run) => writeJson(RUN, run);
  const recordFailure = (run, lead, reason) => {
    run.failed.push({ ...lead, reason });
    logEvent('fail', { key: run.key, url: lead.url, row: lead.row, reason });
  };

  const common = {
    async check() {
      const cfg = readJson(CONFIG, {});
      out({ status: 'OK', browser: cfg.browser ?? null, linkedinAccount: cfg.linkedinAccount ?? null, lastSheet: cfg.lastSheet?.[opts.runFile] ?? null });
    },

    // Remember which browser to drive (chosen during setup).
    async 'set-browser'({ flags }) {
      if (!flags.id || flags.id === true) die('Usage: set-browser --id <deviceId> [--name "Browser name"]');
      const cfg = readJson(CONFIG, {});
      cfg.browser = { id: String(flags.id), name: flags.name === true ? '' : String(flags.name ?? '') };
      writeJson(CONFIG, cfg);
      out({ status: 'OK', browser: cfg.browser });
    },

    // Remember which LinkedIn account the browser must be logged in to.
    async 'set-account'({ flags }) {
      if (!flags.slug || flags.slug === true) die('Usage: set-account --slug <linkedin-profile-slug> [--name "Display Name"]');
      const cfg = readJson(CONFIG, {});
      cfg.linkedinAccount = { slug: String(flags.slug), name: flags.name === true ? '' : String(flags.name ?? '') };
      writeJson(CONFIG, cfg);
      out({ status: 'OK', linkedinAccount: cfg.linkedinAccount });
    },

    async 'confirm-columns'({ pos, flags }) {
      const src = await loadSource(pos[0], flags, logEvent);
      const { headers, rows } = readTable(src.csvPath);
      const m = detectColumns(headers, rows);
      const byHeader = (label) => {
        const i = headers.map(norm).indexOf(norm(label));
        if (i === -1) die(`No column called "${label}". Columns are: ${headers.join(' | ')}`);
        return i;
      };
      if (typeof flags.name === 'string') m.name = flags.name.split(',').map(byHeader);
      if (typeof flags.company === 'string') m.company = byHeader(flags.company);
      if (typeof flags.linkedin === 'string') m.linkedin = byHeader(flags.linkedin);
      if (m.linkedin === null) die('Need a column with LinkedIn profile URLs.');
      const cfg = readJson(CONFIG, {});
      cfg.sheets ??= {};
      cfg.sheets[src.key] = { ...m, headerSnapshot: headers, confirmedAt: new Date().toISOString() };
      writeJson(CONFIG, cfg);
      out({ status: 'OK', confirmed: describeMapping(m, headers) });
    },

    async start({ pos, flags }) {
      let limit = MAX_PER_RUN;
      if (flags.limit !== undefined) {
        limit = Number(flags.limit);
        if (!Number.isInteger(limit) || limit < 1) die('--limit must be a whole number of 1 or more.');
        limit = Math.min(limit, MAX_PER_RUN);
      }
      const src = await loadSource(pos[0], flags, logEvent);
      const { headers, rows } = readTable(src.csvPath);
      if (!headers.length) die('The file has no header row.');

      const cfg = readJson(CONFIG, {});
      const saved = cfg.sheets?.[src.key];
      if (!savedMappingStillValid(saved, headers)) {
        const m = detectColumns(headers, rows);
        return out({
          status: 'NEEDS_COLUMN_CONFIRMATION',
          file: src.csvPath, detected: describeMapping(m, headers), allColumns: headers,
          leadCount: rows.filter((r) => r.some((v) => String(v ?? '').trim())).length,
          sampleLeads: rows.filter((r) => r.some((v) => String(v ?? '').trim())).slice(0, 3).map((r) => ({
            name: m.name.length ? leadName(r, m) : null,
            company: m.company === null ? null : r[m.company],
            linkedin: m.linkedin === null ? null : r[m.linkedin],
          })),
        });
      }

      const done = doneFor(src.key);
      const filled = opts.alreadyFilled?.(headers);
      const queue = []; const seen = new Set(); let alreadyDone = 0; let totalLeads = 0;
      rows.forEach((r, i) => {
        const name = leadName(r, saved); const urlRaw = String(r[saved.linkedin] ?? '').trim();
        if (!name && !urlRaw) return; // blank row
        totalLeads++;
        const url = normalizeLinkedin(urlRaw);
        if (filled?.(r) || (url && done.has(url))) { alreadyDone++; return; }
        if (url && seen.has(url)) return; // duplicate of a lead already queued
        if (url) seen.add(url);
        queue.push({ row: i + 2, name, company: saved.company === null ? '' : String(r[saved.company] ?? '').trim(), urlRaw, url });
      });

      const run = {
        runId: new Date().toISOString(), key: src.key, slug: src.slug, csvPath: src.csvPath, mapping: saved,
        limit, queue, visited: 0, current: null, done: [], failed: [], alreadyDone, halted: null,
      };
      saveRun(run);
      if (/\/spreadsheets\/d\//.test(pos[0] ?? '')) { // offered again next time
        cfg.lastSheet ??= {};
        cfg.lastSheet[opts.runFile] = { url: pos[0], tab: typeof flags.tab === 'string' ? flags.tab : null };
        writeJson(CONFIG, cfg);
      }
      const outputFile = writeOutput(run);
      logEvent('run_start', { key: src.key, limit, pending: queue.length, alreadyDone });
      out({
        status: 'READY', columns: describeMapping(saved, headers),
        totalLeads, alreadyDone, pending: queue.length, willVisitAtMost: Math.min(limit, queue.length), outputFile,
      });
    },

    // Hands out the next lead. Enforces the per-run cap and the random gap between profiles.
    async next() {
      const run = loadRun();
      if (run.halted) return out({ status: 'HALTED', reason: run.halted });
      if (run.current) {
        recordFailure(run, run.current, 'no result was recorded for this lead');
        run.current = null;
      }
      let lead = null;
      while (run.queue.length && run.visited < run.limit) {
        const candidate = run.queue.shift();
        if (!candidate.url) {
          recordFailure(run, candidate, 'no valid LinkedIn profile URL in the file (needs linkedin.com/in/...)');
          continue;
        }
        lead = candidate; break;
      }
      if (!lead) {
        saveRun(run);
        return out({ status: 'DONE', reason: run.queue.length ? `reached the limit of ${run.limit} profiles for this run` : 'no more pending leads' });
      }
      let waitedSeconds = 0;
      if (run.visited > 0) {
        waitedSeconds = randInt(GAP_MIN_S, GAP_MAX_S);
        await sleep(waitedSeconds * 1000);
      }
      run.visited++; run.current = lead; saveRun(run);
      logEvent('visit', { key: run.key, url: lead.url, row: lead.row, waitedSeconds });
      out({ status: 'LEAD', number: run.visited, of: Math.min(run.limit, run.visited + run.queue.length), waitedSeconds, row: lead.row, name: lead.name, company: lead.company, url: lead.url });
    },

    // Short pause between two page loads for the same lead.
    async pause() {
      const s = randInt(4, 9);
      await sleep(s * 1000);
      out({ status: 'OK', pausedSeconds: s });
    },

    // Lead could not be processed; nothing is recorded, so it is retried on the next run.
    async fail({ flags }) {
      const run = loadRun();
      if (!run.current) die('No lead is in progress.');
      recordFailure(run, run.current, typeof flags.reason === 'string' ? flags.reason : 'unspecified');
      run.current = null; saveRun(run);
      out({ status: 'OK' });
    },

    // Stop the whole run (captcha, login wall, unusual-activity warning, logged out). next refuses afterwards.
    async halt({ flags }) {
      const run = loadRun();
      run.halted = typeof flags.reason === 'string' ? flags.reason : 'unspecified';
      if (run.current) { run.queue.unshift(run.current); run.current = null; }
      saveRun(run);
      logEvent('halt', { key: run.key, reason: run.halted });
      out({ status: 'HALTED', reason: run.halted });
    },
  };

  const ctx = { logEvent, loadRun, saveRun, writeOutput, logPath: LOG };
  const commands = { ...common, ...opts.commands(ctx) };
  const [cmd, ...rest] = process.argv.slice(2);
  if (!commands[cmd]) die(`Unknown command "${cmd ?? ''}". Commands: ${Object.keys(commands).join(', ')}`);
  await commands[cmd](parseArgs(rest));
}

// Lines shared by both end-of-run summaries.
export function summaryTail(run, outputFile, logPath) {
  const lines = [
    `Failed: ${run.failed.length}`,
    ...run.failed.map((f) => `  - row ${f.row}, ${f.name || f.urlRaw || '(no name)'}: ${f.reason}`),
    `Still pending for a later run: ${run.queue.length + (run.current ? 1 : 0)}`,
  ];
  if (run.halted) lines.push(`RUN STOPPED EARLY: ${run.halted}`);
  lines.push(`Output file: ${outputFile}`, `Time log: ${logPath}`);
  return lines;
}
