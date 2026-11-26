#!/usr/bin/env node
// Helper for /enrich-leads. For each lead: LinkedIn profile -> current company page -> name, company, domain.
// Fills (only when blank): the name column, the company column, a "Domain" column.
// Adds: company_linkedin, enrich_note.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, die, norm, normalizeLinkedin, out, readJson, readTable, runCli, safeText, summaryTail, writeCsvOutput } from './lib.mjs';

const ITEM = path.join(DIR, 'enrich.json');

// Only real company pages: https://www.linkedin.com/company/<slug>/
function normalizeCompanyPage(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
  const m = /^\/company\/([^/?#]+)/.exec(url.pathname);
  return m ? `https://www.linkedin.com/company/${m[1]}/` : null;
}

// "https://www.acme.com/about?x=1" -> "acme.com". Unwraps linkedin.com/redirect links. Never invents a domain.
function toDomain(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { return ''; }
  if (/(^|\.)linkedin\.com$/i.test(url.hostname)) {
    const inner = url.searchParams.get('url') || url.searchParams.get('q');
    return inner ? toDomain(inner) : '';
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : '';
}

// Blanks only: nothing already in the file is overwritten. Disagreements go to enrich_note.
function writeOutput(run, done) {
  const { headers, rows } = readTable(run.csvPath);
  const outHeaders = headers.slice();
  const ensure = (label) => {
    let i = outHeaders.map(norm).indexOf(norm(label));
    if (i === -1) { i = outHeaders.length; outHeaders.push(label); }
    return i;
  };
  const m = run.mapping;
  const nameIdx = m.name.length === 1 ? m.name[0] : m.name.length ? null : ensure('Name'); // split first/last: noted instead
  const companyIdx = m.company === null ? ensure('Company') : m.company;
  const domainIdx = ensure('Domain');
  const liCompanyIdx = ensure('company_linkedin');
  const noteIdx = ensure('enrich_note');
  const outRows = rows.map((r) => {
    const c = r.slice(); while (c.length < outHeaders.length) c.push('');
    const e = done.get(normalizeLinkedin(r[m.linkedin]));
    if (!e) return c;
    const notes = [];
    const fill = (idx, value, label) => {
      value = safeText(value);
      if (!value) return;
      if (!String(c[idx]).trim()) c[idx] = value;
      else if (norm(c[idx]) !== norm(value)) notes.push(`${label}: sheet has "${String(c[idx]).trim()}", LinkedIn shows "${value}"`);
    };
    if (nameIdx !== null) fill(nameIdx, e.name, 'name');
    else if (e.name) notes.push(`LinkedIn name: ${safeText(e.name)}`);
    fill(companyIdx, e.company, 'company');
    fill(domainIdx, e.domain, 'domain');
    if (e.companyUrl) c[liCompanyIdx] = e.companyUrl;
    if (e.note) notes.push(e.note);
    c[noteIdx] = safeText(notes.join('; '));
    return c;
  });
  return writeCsvOutput(`${run.slug}-enriched.csv`, [outHeaders, ...outRows]);
}

await runCli({
  runFile: 'enrich-run.json',
  logFile: 'enrich-log.jsonl',
  doneType: 'enriched',
  writeOutput,
  commands: ({ logEvent, loadRun, saveRun, writeOutput: write, logPath }) => ({
    // Reads .research-leads/enrich.json:
    // { "row": 5, "name": "Full Name", "company": "Company Name", "companyUrl": "https://www.linkedin.com/company/x/",
    //   "website": "https://www.example.com/", "note": "optional, only when something is missing or unclear" }
    async record() {
      const run = loadRun();
      if (!run.current) die('No lead is in progress.');
      let n;
      try { n = readJson(ITEM, null); } catch { die(`${ITEM} is not valid JSON. Rewrite it and run record again.`); }
      if (!n) die(`Write the result to ${ITEM} first.`);
      if (Number(n.row) !== run.current.row) die(`enrich.json is for row ${n.row} but the lead in progress is row ${run.current.row}.`);
      const name = String(n.name ?? '').replace(/\s+/g, ' ').trim();
      const company = String(n.company ?? '').replace(/\s+/g, ' ').trim();
      const note = String(n.note ?? '').replace(/\s+/g, ' ').trim();
      if (!name && !company) die('Neither a name nor a company was given. If the page could not be read, use fail instead.');
      if (name.length > 120 || company.length > 200 || note.length > 300) die('A value is too long. Give only the name, the company name and a short note.');
      let companyUrl = '';
      if (n.companyUrl) {
        companyUrl = normalizeCompanyPage(n.companyUrl) ?? '';
        if (!companyUrl) die('companyUrl must look like https://www.linkedin.com/company/<slug>/ (or be empty).');
      }
      const website = String(n.website ?? '').trim();
      const domain = toDomain(website);
      if (website && !domain) die(`Could not read a domain from website "${website}". Give the website exactly as the company page shows it, or leave it empty.`);
      logEvent('enriched', { key: run.key, url: run.current.url, row: run.current.row, name, company, companyUrl, website, domain, note });
      run.done.push({ ...run.current, foundName: name, foundCompany: company, domain }); run.current = null; saveRun(run);
      const outputFile = write(run);
      fs.rmSync(ITEM, { force: true });
      out({ status: 'WRITTEN', row: n.row, domain, outputFile });
    },

    async summary() {
      const run = loadRun();
      const lines = [
        `Enriched: ${run.done.length}`,
        `  with a domain: ${run.done.filter((d) => d.domain).length}`,
        `  without a domain: ${run.done.filter((d) => !d.domain).length}`,
        `Skipped (already enriched): ${run.alreadyDone}`,
        ...summaryTail(run, write(run), logPath),
      ];
      logEvent('run_end', { key: run.key, enriched: run.done.length, failed: run.failed.length, halted: run.halted });
      console.log(lines.join('\n'));
    },
  }),
});
