// Run with: node --test tests/assets.test.mjs
// Exercise production parsing, URL resolution, preloading and asset lookup.
// Only browser UI and network dependencies are stubbed; no MIDI hardware needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

async function loadModule(path) {
  const source = readFileSync(new URL(path, import.meta.url));
  return import(`data:text/javascript;base64,${source.toString('base64')}`);
}
const { parseScript } = await loadModule('../dsl.js');
const { resolveRulesetAssetUrl } = await loadModule('../ruleset-loader.js');
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = app.indexOf('function guessType(');
const end = app.indexOf('async function playSound(', start);
assert.ok(start >= 0 && end > start, 'Production asset loader must be found');
const source = app.slice(start, end);
const appUrl = 'https://muk-labs.github.io/PianoRules/';
const rulesBaseUrl = `${appUrl}Library/JazzLab/`;
const midiRule = 'when note C4:\n  play midi "Chopin.mid"';

function parse(rules) {
  const parsed = parseScript(rules);
  assert.deepEqual(parsed.errors, []);
  return parsed;
}

function loader({ status = 404 } = {}) {
  const state = { assets: new Map(), remoteAssets: new Map() };
  const requests = [], logs = [], drop = {};
  const remoteData = Uint8Array.from([1, 2, 3]).buffer;
  const context = {
    state, URL, location: { href: appUrl }, resolveRulesetAssetUrl,
    outputLog: {}, log: (_, text) => logs.push(text),
    $: selector => {
      assert.equal(selector, '#assetDrop');
      return drop;
    },
    fetch: async (url, options) => {
      requests.push({ url, cache: options?.cache });
      return {
        ok: status === 200, status, statusText: status === 200 ? 'OK' : 'Not Found',
        headers: { get: () => 'audio/midi' },
        arrayBuffer: async () => remoteData
      };
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'app.js asset loader' });
  return {
    state, requests, logs, drop, remoteData,
    preload: (parsed, base = rulesBaseUrl) => context.preloadReferencedAssets(parsed, base),
    get: name => context.getAsset(name),
    store(name) {
      const asset = { name, type: 'audio/midi', data: Uint8Array.from([4, 5, 6]).buffer };
      state.assets.set(name, asset);
      return asset;
    }
  };
}

for (const [label, declaration] of [
  ['default JazzLab assets directory', ''],
  ['declared assets folder', 'assets from "./assets/"\n'],
  ['explicit remote declaration', 'asset "Chopin.mid" from "./other/Chopin.mid"\n']
]) {
  test(`uploaded file wins over ${label} without a network request`, async () => {
    const l = loader();
    const local = l.store('Chopin.mid');
    const errors = await l.preload(parse(declaration + midiRule));
    assert.equal(errors.length, 0);
    assert.equal(l.requests.length, 0);
    assert.equal(l.state.remoteAssets.size, 0);
    assert.equal(await l.get('Chopin.mid'), local);
    assert.match(l.drop.textContent, /^1\/1 referenced assets ready/);
  });
}

for (const [label, rules, assetName, expectedUrl] of [
  ['default folder', midiRule, 'Chopin.mid', `${rulesBaseUrl}assets/Chopin.mid`],
  ['declared folder', `assets from "./samples/"\n${midiRule}`, 'Chopin.mid', `${rulesBaseUrl}samples/Chopin.mid`],
  ['explicit alias', `asset "Chopin.mid" from "./other/performance.mid"\n${midiRule}`, 'Chopin.mid', `${rulesBaseUrl}other/performance.mid`],
  ['absolute URL', 'when note C4:\n  play midi "https://example.org/Chopin.mid"', 'https://example.org/Chopin.mid', 'https://example.org/Chopin.mid']
]) {
  test(`missing local file still preloads remotely using ${label}`, async () => {
    const l = loader({ status: 200 });
    assert.equal((await l.preload(parse(rules))).length, 0);
    assert.deepEqual(l.requests, [{ url: expectedUrl, cache: 'no-cache' }]);
    const asset = await l.get(assetName);
    assert.equal(asset.url, expectedUrl);
    assert.equal(asset.data, l.remoteData);
    assert.equal(l.requests.length, 1, 'Playback reuses the preloaded asset');
  });
}

test('a remote 404 can be retried successfully after supplying the local file', async () => {
  const l = loader();
  const parsed = parse(midiRule);
  const errors = await l.preload(parsed);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(`${rulesBaseUrl}assets/Chopin.mid`));
  assert.match(errors[0], /404 Not Found/);
  assert.equal(l.state.remoteAssets.size, 0);
  assert.match(l.drop.textContent, /^0\/1 referenced assets ready/);

  const local = l.store('Chopin.mid');
  assert.equal((await l.preload(parsed)).length, 0);
  assert.equal(l.requests.length, 1, 'Retry must not fetch the missing remote file again');
  assert.equal(await l.get('Chopin.mid'), local);
  assert.match(l.drop.textContent, /^1\/1 referenced assets ready/);
});

test('uploading a replacement takes precedence over an already cached remote asset', async () => {
  const l = loader({ status: 200 });
  assert.equal((await l.preload(parse(midiRule))).length, 0);
  const remote = await l.get('Chopin.mid');
  const local = l.store('Chopin.mid');
  assert.notEqual(remote, local);
  assert.equal(await l.get('Chopin.mid'), local);
  assert.equal(l.requests.length, 1);
});

test('local filenames must match capitalization exactly', async () => {
  const l = loader();
  l.store('chopin.mid');
  const errors = await l.preload(parse(midiRule));
  assert.equal(errors.length, 1);
  assert.equal(l.requests[0].url, `${rulesBaseUrl}assets/Chopin.mid`);
  await assert.rejects(l.get('Chopin.mid'), /was not preloaded/);
});

test('local files work without a shared ruleset and missing files remain errors', async () => {
  const l = loader();
  const parsed = parse(midiRule);
  const errors = await l.preload(parsed, '');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /neither stored locally nor resolvable/);
  l.store('Chopin.mid');
  assert.equal((await l.preload(parsed, '')).length, 0);
  assert.equal(l.requests.length, 0);
});

test('preloading finds MIDI and audio in all sections and named sequences once each', async () => {
  const l = loader();
  l.store('Chopin.mid');
  l.store('resonance.wav');
  const parsed = parse(`section First:
  when note C4:
    play midi "Chopin.mid"

section Later:
  sequence answer:
    play sound "resonance.wav"
    play midi "Chopin.mid"
  when note D4:
    play sequence answer
`);
  assert.equal((await l.preload(parsed)).length, 0);
  assert.equal(l.requests.length, 0);
  assert.match(l.drop.textContent, /^2\/2 referenced assets ready/);
});
