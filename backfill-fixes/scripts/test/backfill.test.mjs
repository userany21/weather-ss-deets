// node --test scripts/test/backfill.test.mjs   (no database, browser or network needed)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildModels, cleanPoints, findModelValue, interpolate, pickObsTime, prepareDatasets,
} from '../lib/chart-math.mjs';
import { parsePriceHistory } from '../lib/price-fetch.mjs';
import {
  computeLinear, computeReciprocal, matchBracketLinear, matchBracketReciprocal, parsePaceSafe,
} from '../lib/formulas.mjs';
import { localMinToUTC } from '../lib/slots.mjs';

const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const T = h => Date.parse(`2026-12-28T${h}:00Z`);
const line = (label, ...points) => ({ label, data: points.map(([h, y]) => ({ x: T(h), y })) });
const flat = ref => ({ high: ref.high, unconfirmed: false });

test('pace is actual minus model (LA table: HRRR 62.4, actual 64-65)', () => {
  const sets = prepareDatasets([
    line('HRRR (9 AM)', ['10:00', 62.4], ['11:00', 64]),
    line('Obs Min', ['10:00', 64]), line('Obs Max', ['10:00', 65]),
  ]);
  const out = buildModels({ sets, t: T('10:00'), highFor: flat, refModels: [{ model: 'HRRR', rank: 1, high: 73.2, pace: '+0.0' }] });
  assert.equal(out.models[0].pace, '+1.6 to +2.6');
});

test('pace is actual minus model (Hong Kong 10:10: ECMWF-HRES 13.8, actual 15)', () => {
  const sets = prepareDatasets([
    line('ECMWF-HRES (8 PM)', ['10:00', 13.5], ['11:00', 15.3]),
    line('Obs Min', ['10:10', 15]), line('Obs Max', ['10:10', 15]),
  ]);
  const out = buildModels({ sets, t: T('10:10'), highFor: flat, refModels: [{ model: 'ECMWF-HRES', rank: 2, high: 17.3, pace: '+0.0' }] });
  assert.equal(out.models[0].pace, '+1.2');
});

test('interpolates to the minute and never extrapolates', () => {
  const pts = [{ x: 0, y: 10 }, { x: 60, y: 16 }];
  assert.equal(interpolate(pts, 10), 11);
  assert.equal(interpolate(pts, 40), 14);
  assert.equal(interpolate(pts, -1), null);
  assert.equal(interpolate(pts, 61), null);
});

test('null y is dropped (not turned into 0) and ISO x is accepted', () => {
  assert.deepEqual(cleanPoints([{ x: '2026-12-28T08:00:00.000Z', y: null }, { x: '2026-12-28T09:00:00.000Z', y: 5 }]),
    [{ x: T('09:00'), y: 5 }]);
});

test('falls back to _PREV when the new run starts after the slot', () => {
  const sets = prepareDatasets([line('HRRR (9 AM)', ['10:00', 60], ['11:00', 61]), line('HRRR_PREV (8 AM)', ['09:00', 50], ['10:00', 56])]);
  assert.deepEqual(findModelValue(sets, 'HRRR', T('09:30')), { value: 53, label: 'HRRR_PREV (8 AM)' });
  assert.equal(findModelValue(sets, 'HRRR', T('10:30')).value, 60.5);
});

test('table names with cycle tags match chart labels; WETHR-D is not "missing"', () => {
  const sets = prepareDatasets([line('AIFS (4 AM)', ['09:00', 1], ['11:00', 3]), line('Obs Min', ['10:00', 5]), line('Obs Max', ['10:00', 5])]);
  const out = buildModels({ sets, t: T('10:00'), highFor: flat, refModels: [
    { model: 'WETHR-D', rank: 1, high: 3, pace: '—' },
    { model: 'AIFS (12Z)6h', rank: 2, high: 3, pace: '+1.0' },
    { model: 'NWS', rank: 3, high: 3, pace: '+1.0' },
  ] });
  assert.deepEqual(out.missing_models, ['NWS']);
  assert.equal(out.models.find(m => m.model === 'AIFS (12Z)6h').pace, '+3.0');
});

test('earliest observation inside the slot', () => {
  assert.equal(pickObsTime([T('09:59'), T('10:05'), T('10:00')], T('10:00'), T('10:15')), T('10:00'));
  assert.equal(pickObsTime([T('09:59')], T('10:00'), T('10:15')), null);
});

test('price parser reads the real v2 body and never returns a later price', () => {
  const body = { data: [{ timestamp: 1798480740, price: 0.59, resolution_seconds: 0 }], pagination: {} };
  assert.deepEqual(parsePriceHistory(body, 1798480800), { yes_price: 0.59, yes_price_cents: 59 });
  assert.equal(parsePriceHistory(body, 1798480700).yes_price, null); // point is in the future
  assert.equal(parsePriceHistory(body, 1798480740 + 3600).yes_price, null); // stale
  assert.equal(parsePriceHistory({ data: [] }, 1798480800).yes_price, null);
});

test('an unknown price never bumps the bracket', async () => {
  const [event] = [JSON.parse(read('./fixtures/gamma-seoul.json'))].flat();
  const unknown = async () => null;
  assert.equal((await matchBracketLinear(event.markets, -0.2, unknown)).market.groupItemTitle, '0°C');
  assert.equal((await matchBracketReciprocal(event.markets, -0.2, 'C', unknown)).bracket, '0°C');
});

test('a dead bracket walks up on the historical price it is given', async () => {
  const [event] = [JSON.parse(read('./fixtures/gamma-seoul.json'))].flat();
  const then = { '0°C': 0.0005, '1°C': 0.3 };
  const res = await matchBracketLinear(event.markets, -0.2, async m => then[m.groupItemTitle] ?? 0.0005);
  assert.equal(res.market.groupItemTitle, '1°C'); // the live book would have said 2°C or higher
  assert.equal(res.yesPrice, 0.3);
});

// ── parity with the live n8n nodes ───────────────────────────────────────────
const workflow = JSON.parse(read('../../n8n_workflow.json'));
const js = name => workflow.nodes.find(n => n.name === name).parameters.jsCode;

test('averages equal the n8n formula nodes on 2,000 random payloads', () => {
  const run = name => new Function('$input', js(name));
  const linear = run('Code in JavaScript'), recip = run('Code in JavaScript (Reciprocal)');
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const signed = v => (v >= 0 ? '+' : '') + v.toFixed(1);
  for (let i = 0; i < 2000; i++) {
    const models = Array.from({ length: 3 + Math.floor(rnd() * 20) }, (_, k) => {
      const p = rnd() * 16 - 8, r = rnd();
      return { model: `M${k}`, rank: k + 1 + Math.floor(rnd() * 3) / 10, high: Math.round((40 + rnd() * 40) * 10) / 10,
        pace: r < 0.1 && k > 2 ? '—' : r < 0.6 ? `${signed(p)} to ${signed(p + 1)}` : signed(p) };
    });
    const input = { first: () => ({ json: { content: JSON.stringify({ city: 'seoul', unit: 'C', pacing_time: '1:00 PM', models }) } }) };
    assert.equal(computeLinear(models), linear(input)[0].json.weighted_avg);
    assert.equal(computeReciprocal(models), recip(input)[0].json.weighted_avg);
  }
  assert.equal(parsePaceSafe('-1.0 to -0.0'), -0.5);
});

test('brackets equal the n8n bracket nodes across both ladders (live prices)', async () => {
  const node2 = new Function('$input', '$', js('Code in JavaScript2'));
  const node6 = new Function('$input', '$', js('Code in JavaScript6'));
  for (const [file, unit, from, to] of [['gamma-la', 'F', 58, 88], ['gamma-seoul', 'C', -5, 9]]) {
    const [event] = [JSON.parse(read(`./fixtures/${file}.json`))].flat();
    const input = { first: () => ({ json: event }) };
    for (let avg = from; avg <= to; avg += 0.5) {
      const calc = { city: 'x', date: '2026-12-28', pacing_time: '1:00 PM', unit, weighted_avg: avg };
      const $ = () => ({ item: { json: { ...calc, history: '' } } });
      const a = node2(input, $)[0].json;
      const ours = await matchBracketLinear(event.markets, avg);
      assert.equal(ours.market.groupItemTitle, a.bracket, `${file} linear ${avg}`);
      assert.equal(ours.yesPrice, a.yes_price);
      const b = node6(input, $)[0].json;
      const oursR = await matchBracketReciprocal(event.markets, avg, unit);
      assert.equal(oursR.bracket, b.bracket, `${file} reciprocal ${avg}`);
      assert.equal(oursR.yesPrice, b.yes_price);
      assert.equal(oursR.yesTokenId, b.yes_token_id);
    }
  }
});

test('Asia afternoon slots stay on the same calendar day', () => {
  assert.equal(new Date(localMinToUTC('2026-12-28', 15 * 60, 'Asia/Tokyo')).toISOString(), '2026-12-28T06:00:00.000Z');
  assert.equal(new Date(localMinToUTC('2026-12-28', 16 * 60 + 9, 'Asia/Hong_Kong')).toISOString(), '2026-12-28T08:09:00.000Z');
});
