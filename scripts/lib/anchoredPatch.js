/**
 * Anchored text edits for postinstall patch scripts.
 *
 * Every edit names an exact upstream snippet that must occur exactly once. Nothing is written
 * unless every anchor matches, so an upstream change fails the install loudly instead of
 * shipping a half-patched file or silently reverting an upstream fix.
 */
const fs = require('fs');
const path = require('path');

function countOccurrences(text, snippet) {
  let count = 0;
  let index = text.indexOf(snippet);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(snippet, index + snippet.length);
  }
  return count;
}

/**
 * Applies all edits in order, or none.
 * @param {string} source
 * @param {Array<{ name: string, anchor: string, replacement: string }>} edits
 * @returns {{ ok: true, output: string } | { ok: false, unmatched: string[] }}
 */
function applyAnchoredEdits(source, edits) {
  let output = source;
  const unmatched = [];
  for (const edit of edits) {
    if (countOccurrences(output, edit.anchor) !== 1) {
      unmatched.push(edit.name);
      continue;
    }
    // A replacer function keeps `$` sequences in C source literal.
    output = output.replace(edit.anchor, () => edit.replacement);
  }
  return unmatched.length > 0 ? { ok: false, unmatched } : { ok: true, output };
}

/** A crash mid-write must never leave a truncated source file behind. */
function writeFileAtomically(file, text) {
  const temporary = `${file}.spruce-patch-tmp`;
  fs.writeFileSync(temporary, text, 'utf8');
  fs.renameSync(temporary, file);
}

function readPackageVersion(packageDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Runs a patch step and turns any thrown error into a clear message and a failing exit code. */
function runPatchCli(scriptName, patchStep) {
  try {
    console.log(`[${scriptName}] ${patchStep()}`);
  } catch (error) {
    console.error(`[${scriptName}] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

module.exports = {
  applyAnchoredEdits,
  countOccurrences,
  readPackageVersion,
  runPatchCli,
  writeFileAtomically,
};
