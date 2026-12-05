/**
 * Tests for the postinstall patch scripts (NAT-06, NAT-12, NAT-20).
 * Run: node --test scripts/__tests__/patch-scripts.test.js
 *
 * Every test works on a scratch copy; node_modules is never touched.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPTS_DIR = path.join(__dirname, '..');
const AUDIO_SCRIPT = path.join(SCRIPTS_DIR, 'patch-expo-audio-voice-boost.js');
const JSI_SCRIPT = path.join(SCRIPTS_DIR, 'patch-expo-jsi-swift62.js');
const PRISTINE_TAP = path.join(SCRIPTS_DIR, 'vendor', 'expo-audio-58.0.12', 'AudioTapProcessor.m');
const { MARKER, TAP_PROCESSOR_EDITS } = require('../expo-audio-voice-boost/tapProcessorEdits');
const { VOICE_BOOST_DSP_C } = require('../expo-audio-voice-boost/voiceBoostDsp');
const { PATCH_FROM, PATCH_TO } = require('../patch-expo-jsi-swift62');

const JSI_RELATIVE = path.join('apple', 'Sources', 'ExpoModulesJSI', 'Runtime', 'Values', 'JavaScriptObject.swift');

function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spruce-patch-test-'));
}

function makePackage(version, relativeFile, contents) {
  const dir = scratchDir();
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  if (contents !== null) {
    const file = path.join(dir, relativeFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  return dir;
}

function makeExpoAudio(contents, version = '58.0.12') {
  return makePackage(version, path.join('ios', 'AudioTapProcessor.m'), contents);
}

function tapFile(dir) {
  return path.join(dir, 'ios', 'AudioTapProcessor.m');
}

function run(script, dir) {
  return spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function patchedPristine() {
  const dir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'));
  assert.equal(run(AUDIO_SCRIPT, dir).status, 0);
  return fs.readFileSync(tapFile(dir), 'utf8');
}

function hasTool(command, args) {
  return spawnSync(command, args, { encoding: 'utf8' }).status === 0;
}

describe('patch-expo-audio-voice-boost (NAT-06)', () => {
  it('patches pristine upstream and is idempotent', () => {
    const dir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'));
    const first = run(AUDIO_SCRIPT, dir);
    assert.equal(first.status, 0, first.stderr);
    const patched = fs.readFileSync(tapFile(dir), 'utf8');
    assert.ok(patched.includes(MARKER));
    assert.ok(patched.includes('@implementation PineVoiceBoostTap'));
    const before = sha256(tapFile(dir));
    const second = run(AUDIO_SCRIPT, dir);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already has/);
    assert.equal(sha256(tapFile(dir)), before);
  });

  it('keeps upstream code outside the anchors', () => {
    const patched = patchedPristine();
    for (const line of ['@implementation AudioTapProcessor', '- (void)dealloc', 'MTAudioProcessingTapCreate']) {
      assert.ok(patched.includes(line), line);
    }
  });

  for (const older of ['PINE_VOICE_BOOST_DSP_V4', 'PINE_VOICE_BOOST_DSP_V5']) {
    it(`replaces an older patch (${older}) with upstream plus the current edits`, () => {
      const dir = makeExpoAudio(`// ${older} — older Spruce patch\nint legacy;\n`);
      const result = run(AUDIO_SCRIPT, dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(tapFile(dir), 'utf8'), patchedPristine());
    });
  }

  it('refuses a legacy patch on another expo-audio version', () => {
    const legacy = '// PINE_VOICE_BOOST_DSP_V3\n';
    const dir = makeExpoAudio(legacy, '58.0.13');
    const result = run(AUDIO_SCRIPT, dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rm -rf node_modules\/expo-audio && npm install/);
    assert.equal(fs.readFileSync(tapFile(dir), 'utf8'), legacy);
  });

  it('fails loudly and writes nothing when an anchor no longer matches', () => {
    const pristine = fs.readFileSync(PRISTINE_TAP, 'utf8');
    const anchor = TAP_PROCESSOR_EDITS[TAP_PROCESSOR_EDITS.length - 1].anchor;
    const altered = pristine.replace(anchor, '@end\n// upstream changed the file end\n');
    assert.notEqual(altered, pristine);
    const dir = makeExpoAudio(altered, '58.1.0');
    const result = run(AUDIO_SCRIPT, dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /anchors no longer match/);
    assert.equal(fs.readFileSync(tapFile(dir), 'utf8'), altered);
    assert.equal(fs.existsSync(`${tapFile(dir)}.spruce-patch-tmp`), false);
  });

  it('fails when the tap source is missing', () => {
    const result = run(AUDIO_SCRIPT, makeExpoAudio(null));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is missing/);
  });

  it('every anchor occurs exactly once in the vendored upstream file', () => {
    const pristine = fs.readFileSync(PRISTINE_TAP, 'utf8');
    for (const edit of TAP_PROCESSOR_EDITS) {
      assert.equal(pristine.split(edit.anchor).length - 1, 1, edit.name);
    }
  });

  it('the patched tap compiles for iOS with warnings as errors', { skip: !hasTool('xcrun', ['--sdk', 'iphoneos', '--show-sdk-path']) }, () => {
    const dir = scratchDir();
    // The upstream header is not ours: include it as a system header so only the patch is judged.
    const headerDir = path.join(dir, 'upstream');
    const upstreamDir = path.join(__dirname, '..', '..', 'node_modules', 'expo-audio', 'ios');
    fs.mkdirSync(headerDir);
    fs.copyFileSync(path.join(upstreamDir, 'AudioTapProcessor.h'), path.join(headerDir, 'AudioTapProcessor.h'));
    fs.writeFileSync(path.join(dir, 'AudioTapProcessor.m'), patchedPristine());
    const result = spawnSync(
      'xcrun',
      ['--sdk', 'iphoneos', 'clang', '-arch', 'arm64', '-fobjc-arc', '-fmodules', '-fsyntax-only',
        '-Wall', '-Wextra', '-Wno-unused-parameter', '-Werror', '-isystem', headerDir,
        path.join(dir, 'AudioTapProcessor.m')],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
  });
});

describe('Voice Boost DSP non-finite guard (NAT-12)', () => {
  const HARNESS = `
#include <CoreAudio/CoreAudioTypes.h>
#include <CoreMedia/CMBase.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
${VOICE_BOOST_DSP_C}
#define FRAMES 512
static float left[FRAMES], right[FRAMES];
static Boolean blockIsFinite(void) {
  for (int i = 0; i < FRAMES; i++) if (!isfinite(left[i]) || !isfinite(right[i])) return false;
  return true;
}
static void fillSine(int poisoned) {
  for (int i = 0; i < FRAMES; i++) left[i] = right[i] = 0.05f * sinf((float)i * 0.07f);
  if (poisoned) { left[100] = NAN; right[7] = INFINITY; }
}
int main(void) {
  struct { UInt32 n; AudioBuffer b[2]; } storage = { 2, {
    { 1, sizeof(left), left }, { 1, sizeof(right), right } } };
  AudioBufferList *list = (AudioBufferList *)&storage;
  PineVoiceBoostDSP dsp; pineInitVoiceBoostDSP(&dsp, 44100.0);
  PineChannelLayout layout;
  fillSine(1);
  if (!pineResolveLayout(true, list, FRAMES, &layout)) return 2;
  if (!(pineLoudestChannelRms(&layout) > 0.0f)) return 3;
  pineProcessVoiceBoostInPlace(&dsp, &layout);
  if (!blockIsFinite() || !isfinite(dsp.agcGainDb)) return 4;
  for (int block = 0; block < 20; block++) {
    fillSine(0);
    pineProcessVoiceBoostInPlace(&dsp, &layout);
    if (!blockIsFinite() || !isfinite(dsp.agcGainDb) || !isfinite(dsp.speechRmsDb)) return 5;
  }
  float peak = 0.0f;
  for (int i = 0; i < FRAMES; i++) peak = fmaxf(peak, fabsf(left[i]));
  if (!(peak > 0.0f) || peak > 1.0f) return 6;
  printf("ok\\n");
  return 0;
}
`;

  it('drops a poisoned block and keeps processing finite audio', { skip: !hasTool('xcrun', ['--find', 'clang']) }, () => {
    const dir = scratchDir();
    const source = path.join(dir, 'dsp.c');
    const binary = path.join(dir, 'dsp');
    fs.writeFileSync(source, HARNESS);
    const build = spawnSync('xcrun', ['clang', '-Wall', '-Werror', '-o', binary, source], { encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
    const result = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, `harness exit ${result.status}`);
    assert.equal(result.stdout.trim(), 'ok');
  });
});

describe('patch-expo-jsi-swift62 (NAT-20)', () => {
  const wrap = (body) => `import Foundation\n\nfunc encode() throws {\n${body}\n}\n`;
  const makeJsi = (contents) => makePackage('58.0.24', JSI_RELATIVE, contents);
  const jsiFile = (dir) => path.join(dir, JSI_RELATIVE);

  it('patches the upstream shape and is idempotent', () => {
    const dir = makeJsi(wrap(PATCH_FROM));
    const first = run(JSI_SCRIPT, dir);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(fs.readFileSync(jsiFile(dir), 'utf8'), wrap(PATCH_TO));
    const before = sha256(jsiFile(dir));
    const second = run(JSI_SCRIPT, dir);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already patched/);
    assert.equal(sha256(jsiFile(dir)), before);
  });

  it('passes when upstream no longer has the pattern', () => {
    const result = run(JSI_SCRIPT, makeJsi(wrap('    let slot = buffer.baseAddress!')));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no patch needed/);
  });

  it('fails loudly when the pattern changed shape', () => {
    const changed = wrap(PATCH_FROM.replace('expo.emplaceUndefined(slot)', 'expo.emplaceNull(slot)'));
    const dir = makeJsi(changed);
    const result = run(JSI_SCRIPT, dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not recognize/);
    assert.equal(fs.readFileSync(jsiFile(dir), 'utf8'), changed);
  });

  it('fails when the Swift file is missing', () => {
    const result = run(JSI_SCRIPT, makeJsi(null));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is missing/);
  });
});
