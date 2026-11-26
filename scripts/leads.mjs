#!/usr/bin/env node
// Helper for /research-leads. Output = the imported file plus research_note and source_link.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, die, norm, normalizeLinkedin, out, readJson, readTable, runCli, safeText, summaryTail, writeCsvOutput } from './lib.mjs';

const NOTE = path.join(DIR, 'note.json');

function writeOutput(run, notes) {
  const { headers, rows } = readTable(run.csvPath);
  const outHeaders = headers.slice();
  const ensure = (label) => {
    let i = outHeaders.map(norm).indexOf(label);
    if (i === -1) { i = outHeaders.length; outHeaders.push(label); }
    return i;
  };
  const noteIdx = ensure('research_note');
  const srcIdx = ensure('source_link');
  const outRows = rows.map((r) => {
    const c = r.slice(); while (c.length < outHeaders.length) c.push('');
    const e = notes.get(normalizeLinkedin(r[run.mapping.linkedin]));
    if (e && !String(c[noteIdx]).trim()) { c[noteIdx] = safeText(e.note); c[srcIdx] = e.source ?? ''; }
    return c;
  });
  return writeCsvOutput(`${run.slug}-researched.csv`, [outHeaders, ...outRows]);
}

await runCli({
  runFile: 'run.json',
  logFile: 'log.jsonl',
  doneType: 'note',
  alreadyFilled: (headers) => {
    const i = headers.map(norm).indexOf('research_note');
    return (row) => i !== -1 && Boolean(String(row[i] ?? '').trim());
  },
  writeOutput,
  commands: ({ logEvent, loadRun, saveRun, writeOutput: write, logPath }) => ({
    // Reads .research-leads/note.json: { "row": 5, "note": "...", "source": "https://..." }
    async note() {
      const run = loadRun();
      if (!run.current) die('No lead is in progress.');
      let n;
      try { n = readJson(NOTE, null); } catch { die(`${NOTE} is not valid JSON. Rewrite it as {"row": N, "note": "...", "source": "..."} and run note again.`); }
      if (!n) die(`Write the note to ${NOTE} first.`);
      if (Number(n.row) !== run.current.row) die(`note.json is for row ${n.row} but the lead in progress is row ${run.current.row}.`);
      const note = String(n.note ?? '').replace(/\s+/g, ' ').trim();
      const source = String(n.source ?? '').trim();
      if (!note) die('The note is empty.');
      if (note.length > 700) die('The note is too long. Keep it to 1-3 short sentences.');
      if (source && !/^https:\/\/([\w-]+\.)?linkedin\.com\//.test(source)) die('source must be a linkedin.com URL (or empty).');
      logEvent('note', { key: run.key, url: run.current.url, row: run.current.row, note, source });
      run.done.push({ ...run.current, note, source }); run.current = null; saveRun(run);
      const outputFile = write(run);
      fs.rmSync(NOTE, { force: true });
      out({ status: 'WRITTEN', row: n.row, outputFile });
    },

    async summary() {
      const run = loadRun();
      const lines = [
        `Processed (note written): ${run.done.length}`,
        `Skipped (already researched): ${run.alreadyDone}`,
        ...summaryTail(run, write(run), logPath),
      ];
      logEvent('run_end', { key: run.key, processed: run.done.length, failed: run.failed.length, halted: run.halted });
      console.log(lines.join('\n'));
    },
  }),
});
