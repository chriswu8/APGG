'use strict';

/**
 * Catalog parser for APGG.
 *
 * Both AnimalGuessingCatalog.txt and PlantGuessingCatalog.txt share one format:
 *
 *   <title line>
 *   ==========              <- underline
 *   Scope. ...              <- preamble paragraphs (skipped: nothing before the
 *   Entry format. ...          first "### " header is treated as an entry)
 *
 *   ## A.                   <- section marker (organizational; ignored)
 *
 *   ### <Common name>.      <- entry header; trailing period stripped
 *   Phylogeny. A > B > ... . <- " > "-separated taxonomy chain
 *   Profile. <paragraph>.
 *   Game notes. <text>.      <- may contain "Good clue:" / "Good hard clue:"
 *
 *   (entries are blank-line separated)
 *
 * Each entry parses to:
 *   { name, phylogeny:[ranks...], speciesBinomial, profile, gameNotes, goodClue }
 *
 * Fields are single logical lines, but the parser also folds any stray
 * continuation line into the field it most recently started, so a wrapped
 * Profile paragraph can't silently drop text.
 */

const fs = require('fs');

function parseCatalogText(raw) {
  const entries = [];
  let cur = null;
  let lastField = null; // 'profile' | 'gameNotes' | null — for folding wrapped lines

  const commit = () => {
    if (cur && cur.name) entries.push(cur);
    cur = null;
    lastField = null;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.startsWith('### ')) {
      commit();
      const name = line.slice(4).trim().replace(/\.\s*$/, '').trim();
      cur = {
        name,
        phylogeny: [],
        speciesBinomial: '',
        profile: '',
        gameNotes: '',
        goodClue: '',
      };
      lastField = null;
      continue;
    }

    if (!cur) continue; // still in the preamble / between sections
    if (line.startsWith('## ') || line === '') {
      lastField = null;
      continue;
    }

    const mPhylo = line.match(/^Phylogeny\.\s*(.*)$/i);
    if (mPhylo) {
      const chain = mPhylo[1].replace(/\.\s*$/, '').trim();
      cur.phylogeny = chain.split('>').map((s) => s.trim()).filter(Boolean);
      cur.speciesBinomial = cur.phylogeny.length ? cur.phylogeny[cur.phylogeny.length - 1] : '';
      lastField = 'phylogeny';
      continue;
    }

    const mProfile = line.match(/^Profile\.\s*(.*)$/i);
    if (mProfile) {
      cur.profile = mProfile[1].trim();
      lastField = 'profile';
      continue;
    }

    const mNotes = line.match(/^Game notes\.\s*(.*)$/i);
    if (mNotes) {
      cur.gameNotes = mNotes[1].trim();
      const clue = cur.gameNotes.match(/Good(?:\s+hard)?\s+clue:\s*(.+?)\s*$/i);
      if (clue) cur.goodClue = clue[1].replace(/\.\s*$/, '').trim();
      lastField = 'gameNotes';
      continue;
    }

    // Unprefixed continuation line — fold into the field we're currently in.
    if (lastField === 'profile') cur.profile += ' ' + line;
    else if (lastField === 'gameNotes') cur.gameNotes += ' ' + line;
  }
  commit();

  return entries;
}

/**
 * Parse a catalog file into { entries, index } where index is a lowercased
 * name -> entry map for fast exact/alias lookup. Throws if the file is missing.
 */
function loadCatalog(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const entries = parseCatalogText(raw);
  const byName = new Map();
  for (const e of entries) byName.set(e.name.toLowerCase(), e);
  return { entries, byName };
}

module.exports = { parseCatalogText, loadCatalog };

// Run directly (`node lib/catalog.js`) to verify parsing without the server.
if (require.main === module) {
  const path = require('path');
  const ROOT = path.join(__dirname, '..');
  for (const [label, file] of [
    ['Animals', 'AnimalGuessingCatalog.txt'],
    ['Plants', 'PlantGuessingCatalog.txt'],
  ]) {
    const { entries } = loadCatalog(path.join(ROOT, file));
    const missingPhylo = entries.filter((e) => !e.phylogeny.length);
    const missingProfile = entries.filter((e) => !e.profile);
    const missingNotes = entries.filter((e) => !e.gameNotes);
    const withClue = entries.filter((e) => e.goodClue).length;
    const names = new Set(entries.map((e) => e.name.toLowerCase()));

    console.log(`\n=== ${label} (${file}) ===`);
    console.log(`  parsed entries:        ${entries.length}`);
    console.log(`  unique names:          ${names.size}`);
    console.log(`  missing phylogeny:     ${missingPhylo.length}`);
    console.log(`  missing profile:       ${missingProfile.length}`);
    console.log(`  missing game notes:    ${missingNotes.length}`);
    console.log(`  with a "Good clue":    ${withClue}`);
    if (missingPhylo.length) console.log('  !! no phylogeny:', missingPhylo.slice(0, 5).map((e) => e.name));
    if (missingProfile.length) console.log('  !! no profile:', missingProfile.slice(0, 5).map((e) => e.name));

    console.log('  --- sample entries ---');
    for (const e of [entries[0], entries[Math.floor(entries.length / 2)], entries[entries.length - 1]]) {
      console.log(`   • ${e.name}`);
      console.log(`       phylogeny:   ${e.phylogeny.join(' > ')}`);
      console.log(`       species:     ${e.speciesBinomial}`);
      console.log(`       profile:     ${e.profile.slice(0, 90)}...`);
      console.log(`       goodClue:    ${e.goodClue || '(none — ' + e.gameNotes.slice(0, 50) + '...)'}`);
    }
  }
}
