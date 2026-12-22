// Copy the shared guard into every skill so each folder installs on its own.
import { copyFileSync } from 'node:fs';

export const SKILLS = ['biq-market-gate', 'biq-stablecoin-watch', 'biq-oracle-check'];
for (const skill of SKILLS)
  copyFileSync(new URL('../shared/biq-guard.mjs', import.meta.url), new URL(`../${skill}/scripts/biq-guard.mjs`, import.meta.url));
