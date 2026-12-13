'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const BookingCorrection = require('../booking-correction');
const services = require('../service-catalog');
const ui = fs.readFileSync(require.resolve('../service-prices-ui.js'), 'utf8');

function context(options = {}) {
  const ctx = vm.createContext({BookingCorrection, ...options});
  vm.runInContext(ui, ctx);
  return ctx;
}

test('only a boss sees the price editor, and leaving before initial display skips the fetch', () => {
  const ctx = context({isBossSession: () => false, bossOnlyMessage: () => 'denied'});
  assert.equal(ctx.renderPriceEditor(), 'denied');
  ctx.isBossSession = () => true;
  ctx.queueMicrotask = task => { ctx.task = task; };
  ctx.document = {getElementById: () => null};
  assert.match(ctx.renderPriceEditor(), /id="price-editor"/);
  ctx.task();
});

test('a new 90-minute option requires an explicit amount, sorts by minutes and keeps old prices intact', () => {
  const {priceEditorPrices, priceEditorSummary} = context();
  const service = services[0], before = structuredClone(service.prices);
  const add = p => priceEditorPrices(service, [...service.prices, {l:'90分', p}]);
  for (const bad of [0, -1, 1.5, NaN, 100001]) assert.throws(() => add(bad), /金額/);
  const next = add(800);
  assert.equal(JSON.stringify(next), JSON.stringify([before[0], {l:'90分',p:800}, before[1]]));
  assert.equal(priceEditorSummary(before, next), '新增 90分　NT$800');
  assert.deepEqual(service.prices, before);
  const summary = priceEditorSummary(before, [{l:'60分',p:850}]);
  assert.match(summary, /NT\$800 → NT\$850/);
  assert.match(summary, /移除 120分/);
  assert.equal(priceEditorSummary(before,before), '');
});

test('special and promotional options keep their durations, duplicates and invalid ranges are rejected', () => {
  const {priceEditorPrices} = context();
  for (const service of services) {
    assert.equal(JSON.stringify(priceEditorPrices(service, service.prices)), JSON.stringify(service.prices));
  }
  const service = id => services.find(s => s.id === id);
  const row = l => ({l, p:1200});
  const options = (id, ...labels) => priceEditorPrices(service(id), labels.map(row));
  for (const bad of ['0分','241分','1.5分','自訂','約90分']) assert.throws(() => options(1,bad));
  assert.throws(() => options(1), /1 至 8/);
  assert.throws(() => options(1,...Array.from({length:9},(_,i)=>(i+1)+'分')), /1 至 8/);
  assert.throws(() => options(11,'約90分','90分'), /重複/);
  assert.throws(() => options(8,'60+40分','100分'), /重複/);
  assert.throws(() => options(13,'60分','優惠'), /維持 90分/);
  assert.throws(() => options(12,'優惠'), /維持 60分/);
  assert.equal(options(12,'60分','優惠','90分').length, 3);
});

test('a late network result cannot overwrite a closed editor or a different user session', async () => {
  const ctx = context({getServiceCatalog: async () => ({revision:1, services}), isBossSession:() => true});
  ctx.mountPriceEditor = () => { throw new Error('must not render'); };
  const root = {isConnected:false};
  await ctx.loadPriceEditor(root);
  assert.match(root.innerHTML, /讀取最新/);
  root.isConnected = true;
  ctx.isBossSession = () => false;
  await ctx.loadPriceEditor(root);
  assert.match(root.innerHTML, /讀取最新/);
});

// A minimal in-memory panel drives the rendered editor's event handlers without
// loading any production credentials, external scripts or Firestore data.
function panel(saveServicePrices) {
  let nodes;
  const root = {
    isConnected:true,
    set innerHTML(html) {
      nodes = Object.fromEntries([...html.matchAll(/id="(price-[a-z]+)"/g)].map(([,id]) => ['#'+id,{value:'',focus(){}}]));
      nodes['[role=alert]'] = {};
      nodes['[role=status]'] = {};
      if (nodes['#price-rows']) Object.assign(nodes['#price-rows'], {
        children:[],
        appendChild(row) { this.children.push(row); },
        querySelectorAll(selector) { return this.children.map(row => row.querySelector(selector)); }
      });
    },
    querySelector: selector => nodes[selector]
  };
  const document = {
    createElement() {
      const button = {};
      let inputs;
      return {
        style:{},
        set innerHTML(html) {
          inputs = [...html.matchAll(/<input[^>]*value="([^"]*)"[^>]*>/g)]
            .map(([tag,value]) => ({value, readOnly:tag.includes('readonly'), focus(){}}));
        },
        querySelector: selector => selector === 'button' ? button : inputs[0],
        querySelectorAll: () => inputs
      };
    }
  };
  const ctx = context({document, esc:String, isBossSession:()=>true, requireBoss:()=>true, saveServicePrices});
  ctx.mountPriceEditor(root, {revision:3,services}, 1);
  return suffix => root.querySelector('#price-'+suffix);
}

test('review and submit a 90-minute option once with the loaded revision, then clear the code', async () => {
  const calls = [];
  const find = panel(async body => {
    calls.push(body);
    return {revision:4,services:[{...services[0],prices:body.prices}]};
  });
  find('add').onclick();
  const [minutes, price] = find('rows').children[2].querySelectorAll('input');
  minutes.value = '90';
  price.value = '1200';
  find('review').onclick();
  assert.match(find('summary').textContent, /新增 90分/);
  await find('save').onclick();
  assert.equal(calls.length,0);
  const code = find('code');
  code.value = 'test-only';
  await Promise.all([find('save').onclick(),find('save').onclick()]);
  assert.equal(code.value,'');
  assert.equal(calls.length,1);
  assert.equal(calls[0].revision,3);
  assert.equal(calls[0].serviceId,1);
  assert.equal(calls[0].prices[1].p,1200);
  assert.equal(find('rows').children.length,3);
});

test('stale price editor keeps the reviewed changes visible and requires reload before another save', async () => {
  const find = panel(async () => { throw Object.assign(new Error('stale'),{code:'CATALOG_CHANGED'}); });
  find('rows').children[0].querySelectorAll('input')[1].value = '850';
  find('review').onclick();
  find('code').value = 'test-only';
  await find('save').onclick();
  assert.equal(find('code').value,'');
  assert.equal(find('save').disabled,true);
  assert.match(find('back').textContent, /載入最新/);
  assert.match(find('summary').textContent, /850/);
});
