#!/usr/bin/env node
// Local checks for /setup-leads. The Chrome and LinkedIn checks are done by Claude.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, LEADS_DIR, OUT_DIR, listLeadFiles, out } from './lib.mjs';

const writable = (dir) => {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    return true;
  } catch { return false; }
};

const major = Number(process.versions.node.split('.')[0]);
const folders = [DIR, LEADS_DIR, OUT_DIR].filter((d) => !writable(d));
const isWsl = Boolean(process.env.WSL_DISTRO_NAME);

out({
  status: major >= 18 && !folders.length && !isWsl ? 'OK' : 'PROBLEM',
  node: { version: process.versions.node, ok: major >= 18, needed: '18 or newer' },
  unwritableFolders: folders,
  wsl: isWsl, // Claude in Chrome does not work inside WSL
  leadFiles: listLeadFiles().map((f) => `leads/${f}`),
});
