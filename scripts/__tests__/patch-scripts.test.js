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
const {
  AUDIO_PLAYER_SWIFT_MARKER,
  AUDIO_PLAYER_SWIFT_V1_MARKER,
  AUDIO_PLAYER_SWIFT_EDITS,
  AUDIO_PLAYER_SWIFT_UPGRADE_V1_EDITS,
} = require('../expo-audio-voice-boost/audioPlayerSwiftEdits');
const {
  BASE_AUDIO_PLAYER_KT_MARKER,
  BASE_AUDIO_PLAYER_KT_EDITS,
} = require('../expo-audio-voice-boost/baseAudioPlayerKtEdits');
const { VOICE_BOOST_DSP_C } = require('../expo-audio-voice-boost/voiceBoostDsp');
const {
  BASE_AUDIO_PLAYER_KT_RELATIVE,
  patchAudioPlayerSwift,
  patchBaseAudioPlayerKt,
  patchExpoAudio,
} = require('../patch-expo-audio-voice-boost');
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

function pristineFromEdits(edits, wrapperHeader = '', wrapperFooter = '') {
  return [wrapperHeader, ...edits.map((e) => e.anchor), wrapperFooter].filter(Boolean).join('\n');
}

const PRISTINE_AUDIO_PLAYER_SWIFT = pristineFromEdits(
  AUDIO_PLAYER_SWIFT_EDITS,
  '',
  '  public override func sharedObjectWillRelease() {}\n}\n'
);

const PRISTINE_BASE_AUDIO_PLAYER_KT = pristineFromEdits(
  BASE_AUDIO_PLAYER_KT_EDITS,
  '',
  '}\n'
);

function makeExpoAudio(
  tapContents,
  version = '58.0.12',
  {
    swiftContents = PRISTINE_AUDIO_PLAYER_SWIFT,
    ktContents = PRISTINE_BASE_AUDIO_PLAYER_KT,
  } = {}
) {
  const dir = makePackage(version, path.join('ios', 'AudioTapProcessor.m'), tapContents);
  if (swiftContents !== null) {
    const swiftFile = path.join(dir, 'ios', 'AudioPlayer.swift');
    fs.mkdirSync(path.dirname(swiftFile), { recursive: true });
    fs.writeFileSync(swiftFile, swiftContents);
  }
  if (ktContents !== null) {
    const ktFile = path.join(dir, BASE_AUDIO_PLAYER_KT_RELATIVE);
    fs.mkdirSync(path.dirname(ktFile), { recursive: true });
    fs.writeFileSync(ktFile, ktContents);
  }
  return dir;
}

function tapFile(dir) {
  return path.join(dir, 'ios', 'AudioTapProcessor.m');
}

function swiftPlayerFile(dir) {
  return path.join(dir, 'ios', 'AudioPlayer.swift');
}

function ktBasePlayerFile(dir) {
  return path.join(dir, BASE_AUDIO_PLAYER_KT_RELATIVE);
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

  for (const older of ['PINE_VOICE_BOOST_DSP_V4', 'PINE_VOICE_BOOST_DSP_V5', 'PINE_VOICE_BOOST_DSP_V6']) {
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

  it('patches AudioPlayer.swift and BaseAudioPlayer.kt idempotently and fails loudly on anchor drift', () => {
    const dir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'));
    const first = patchExpoAudio(dir);
    assert.match(first, new RegExp(MARKER));
    assert.match(first, new RegExp(AUDIO_PLAYER_SWIFT_MARKER));
    assert.match(first, new RegExp(BASE_AUDIO_PLAYER_KT_MARKER));

    const swiftPatched = fs.readFileSync(swiftPlayerFile(dir), 'utf8');
    assert.ok(swiftPatched.includes('syncNowPlayingIfNeeded'));
    assert.ok(swiftPatched.includes('useFreshTime: true'));
    assert.ok(swiftPatched.includes('self.resetNowPlayingSyncState()'));
    assert.ok(swiftPatched.includes('else if !useFreshTime, let extrapolated = expectedElapsed'));
    assert.ok(swiftPatched.includes('try? AVAudioSession.sharedInstance().setActive(true)'));
    assert.ok(swiftPatched.includes('ref.publisher(for: \\.timeControlStatus)'));
    assert.ok(swiftPatched.includes('AVPlayerItemTimeJumped'));

    // Upgrading an already-V1-patched AudioPlayer.swift must match pristine -> V2 byte-for-byte
    const v1Synthetic = [
      ...AUDIO_PLAYER_SWIFT_UPGRADE_V1_EDITS.map((e) => e.anchor),
    ].join('\n');
    assert.ok(v1Synthetic.includes(AUDIO_PLAYER_SWIFT_V1_MARKER));
    const v1Dir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'), '58.0.12', {
      swiftContents: v1Synthetic,
    });
    const upgraded = patchAudioPlayerSwift(v1Dir);
    assert.match(upgraded, new RegExp(`Applied ${AUDIO_PLAYER_SWIFT_MARKER}`));
    const upgradedSwift = fs.readFileSync(swiftPlayerFile(v1Dir), 'utf8');
    assert.ok(upgradedSwift.includes(AUDIO_PLAYER_SWIFT_MARKER));
    assert.ok(upgradedSwift.includes('self.syncNowPlayingIfNeeded(useFreshTime: true)'));
    assert.ok(upgradedSwift.includes('self.resetNowPlayingSyncState()'));

    const ktPatched = fs.readFileSync(ktBasePlayerFile(dir), 'utf8');
    assert.ok(ktPatched.includes('protected fun stopUpdating()'));
    assert.ok(ktPatched.includes('startUpdateLoop()'));
    assert.equal(ktPatched.includes('import kotlinx.coroutines.flow.onStart'), false);

    const swiftBefore = sha256(swiftPlayerFile(dir));
    const ktBefore = sha256(ktBasePlayerFile(dir));
    const second = patchExpoAudio(dir);
    assert.match(second, /AudioPlayer\.swift already has/);
    assert.match(second, /BaseAudioPlayer\.kt already has/);
    assert.equal(sha256(swiftPlayerFile(dir)), swiftBefore);
    assert.equal(sha256(ktBasePlayerFile(dir)), ktBefore);

    const brokenSwiftDir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'), '58.1.0', {
      swiftContents: 'import ExpoModulesCore\n// upstream changed\n',
    });
    assert.throws(() => patchAudioPlayerSwift(brokenSwiftDir), /anchors no longer match/);

    const brokenKtDir = makeExpoAudio(fs.readFileSync(PRISTINE_TAP, 'utf8'), '58.1.0', {
      ktContents: 'package expo.modules.audio\n// upstream changed\n',
    });
    assert.throws(() => patchBaseAudioPlayerKt(brokenKtDir), /anchors no longer match/);
  });

  it('keeps the real node_modules/expo-audio package patched cleanly and idempotently', () => {
    const realPkg = path.join(__dirname, '..', '..', 'node_modules', 'expo-audio');
    const first = run(AUDIO_SCRIPT, realPkg);
    assert.equal(first.status, 0, first.stderr);
    const second = run(AUDIO_SCRIPT, realPkg);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, new RegExp(`already has ${MARKER}`));
    assert.match(second.stdout, new RegExp(`already has ${AUDIO_PLAYER_SWIFT_MARKER}`));
    assert.match(second.stdout, new RegExp(`already has ${BASE_AUDIO_PLAYER_KT_MARKER}`));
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

  it('uses linear-domain peak follower with zero per-sample log10f/powf and exact 4:1 cut above -6 dBFS', { skip: !hasTool('xcrun', ['--find', 'clang']) }, () => {
    const peakFnMatch = VOICE_BOOST_DSP_C.match(
      /static inline float pinePeakProtectionGain[\s\S]*?\n\}/
    );
    assert.ok(peakFnMatch, 'pinePeakProtectionGain function not found');
    assert.equal(peakFnMatch[0].includes('log10f'), false, 'pinePeakProtectionGain must not call log10f');
    assert.equal(peakFnMatch[0].includes('powf'), false, 'pinePeakProtectionGain must not call powf');

    const peakHarness = `
#include <CoreAudio/CoreAudioTypes.h>
#include <CoreMedia/CMBase.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
${VOICE_BOOST_DSP_C}
int main(void) {
  PineVoiceBoostDSP dsp;
  pineInitVoiceBoostDSP(&dsp, 48000.0);

  // Below -6 dBFS (0.501187f): gain must stay exact unity 1.0f
  for (int i = 0; i < 4800; i++) {
    float g = pinePeakProtectionGain(&dsp, 0.35f);
    if (g != 1.0f) return 2;
  }

  // At 0 dBFS (1.0f): 4:1 compression above -6 dBFS -> -4.5 dB cut = 10^(-4.5/20) ~= 0.595662f
  float g = 1.0f;
  for (int i = 0; i < 4800; i++) {
    g = pinePeakProtectionGain(&dsp, 1.0f);
    if (!isfinite(g) || g <= 0.0f || g > 1.0f) return 3;
  }
  float expected = powf(10.0f, -4.5f / 20.0f);
  if (fabsf(g - expected) > 0.001f) {
    fprintf(stderr, "expected %.6f got %.6f\\n", expected, g);
    return 4;
  }

  // Silence decay must flush denormals cleanly to 0 and restore unity gain
  for (int i = 0; i < 48000 * 5; i++) {
    g = pinePeakProtectionGain(&dsp, 0.0f);
  }
  if (g != 1.0f || dsp.peakEnvLinear != 0.0f) return 5;
  printf("ok\\n");
  return 0;
}
`;
    const dir = scratchDir();
    const source = path.join(dir, 'peak.c');
    const binary = path.join(dir, 'peak');
    fs.writeFileSync(source, peakHarness);
    // This harness calls only the peak follower; the DSP's other static helpers stay unused.
    const build = spawnSync(
      'xcrun',
      ['clang', '-Wall', '-Werror', '-Wno-unused-function', '-o', binary, source],
      { encoding: 'utf8' }
    );
    assert.equal(build.status, 0, build.stderr);
    const result = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, `peak harness exit ${result.status}: ${result.stderr}`);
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

describe('Alternate app icons postinstall', () => {
  it('enables first, verifies a unique alias and confines UIKit to the main actor on repeat installs', (t) => {
    const root = scratchDir();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pkg = path.join(SCRIPTS_DIR, '../node_modules/expo-alternate-app-icons');
    const badge = 'android/src/main/java/expo/modules/notifications/badge/BadgeHelper.kt';
    const notifications = path.join(root, 'notifications');
    const helper = path.join(notifications, badge);
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.copyFileSync(path.join(pkg, '../expo-notifications', badge), helper);
    const kt = 'android/src/main/java/expo/modules/alternateappicons/ExpoAlternateAppIconsModule.kt';
    const swift = 'ios/ExpoAlternateAppIconsModule.swift';
    for (const file of [kt, swift, 'package.json']) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(pkg, file), path.join(root, file));
    }
    const patch = () => spawnSync(process.execPath, [
      path.join(SCRIPTS_DIR, 'patch-expo-alternate-app-icons.js'), root, notifications,
    ], { encoding: 'utf8' });
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    const result = patch();
    assert.equal(result.status, 0, result.stderr);
    const android = read(kt);
    const ios = read(swift);
    assert.match(android, /SDK_INT >= 33[\s\S]*pm\.setComponentEnabledSettings\(/);
    assert.match(android, /filter.*enabled !=.*target/);
    assert.match(android, /sortedBy.*target[\s\S]*asReversed\(\)[\s\S]*\.previous/);
    assert.match(android, /single \{ it\.enabled \}/);
    const badgeSource = fs.readFileSync(helper, 'utf8');
    assert.match(badgeSource, /CATEGORY_LAUNCHER[\s\S]*executeBadge\(context, component, badgeCount\)/);
    assert.match(badgeSource, /Build\.MANUFACTURER\.uppercase\(java\.util\.Locale\.ROOT\)/);
    // Simulate a checkout already patched by the preceding Spruce release.
    fs.writeFileSync(helper, badgeSource.replace('uppercase(java.util.Locale.ROOT)', 'uppercase()'));
    assert.equal(patch().status, 0);
    assert.equal(fs.readFileSync(helper, 'utf8'), badgeSource);
    assert.doesNotMatch(badgeSource, /ShortcutBadger\.applyCount|cancelAll\(/);
    assert.doesNotMatch(android, /printStackTrace|\?: return/);
    assert.match(ios, /onMain \{ UIApplication\.shared\.supportsAlternateIcons \}/);
    assert.match(ios, /onMain \{ UIApplication\.shared\.alternateIconName \}/);
    assert.match(ios, /Thread\.isMainThread[\s\S]*MainActor\.assumeIsolated[\s\S]*DispatchQueue\.main\.sync/);
    assert.match(ios, /Task \{ @MainActor in[\s\S]*UIApplication.shared.setAlternateIconName/);
    assert.equal(patch().status, 0);
    assert.equal(read(kt), android);
    assert.equal(read(swift), ios);
    assert.equal(fs.readFileSync(helper, 'utf8'), badgeSource);
    fs.writeFileSync(path.join(root, kt), android.replace('setComponentEnabledSettings', 'changed'));
    assert.notEqual(patch().status, 0, 'unexpected upstream drift must fail loudly');
  });
});
