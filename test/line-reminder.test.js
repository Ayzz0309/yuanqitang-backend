'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../line-ui.js'), 'utf8');
function setup() {
  const nodes = {};
  const nav = {insertAdjacentElement(where, node) { assert.equal(where, 'afterend'); nodes[node.id] = node; }};
  const context = vm.createContext({
    cur: {type: 'cust', user: {id: 'test-customer'}, sessionToken: 'test-session'},
    document: {getElementById: id => nodes[id] || null, querySelector: () => nav, createElement: () => ({style: {}, innerHTML: ''})}
  });
  vm.runInContext(source, context);
  return {context, nodes, run: code => vm.runInContext(code, context)};
}
test('unknown, already bound, staff and binding-return sessions do not receive a reminder', () => {
  const {context, nodes, run} = setup();
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'], undefined);
  run('customerLineStatusCache = {bound: true}');
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'], undefined);
  run('customerLineStatusCache = {bound: false}; cur.type = "emp"');
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'], undefined);
  run('cur.type = "cust"; pendingLineBindHandoff = "handoff"');
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'], undefined);
});
test('unbound customer can dismiss for this login and receives the choice on next login', () => {
  const {context, nodes, run} = setup();
  run('customerLineStatusCache = {bound: false}');
  context.renderCustomerLineReminder();
  assert.match(nodes['cust-line-reminder'].innerHTML, /前往綁定 LINE/);
  assert.match(nodes['cust-line-reminder'].innerHTML, /稍後再說/);
  context.dismissCustomerLineReminder();
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'].innerHTML, '');
  context.clearLineUiCaches();
  run('customerLineStatusCache = {bound: false}');
  context.renderCustomerLineReminder();
  assert.match(nodes['cust-line-reminder'].innerHTML, /前往綁定 LINE/);
  run('customerLineStatusCache = {bound: true}');
  context.renderCustomerLineReminder();
  assert.equal(nodes['cust-line-reminder'].innerHTML, '');
});
test('binding option opens existing verified binding instructions', () => {
  const {context, nodes} = setup();
  nodes['cn-history'] = {};
  let selected, scrolled = false;
  context.custNav = tab => {selected = tab;};
  nodes['cust-line-card'] = {scrollIntoView() {scrolled = true;}};
  context.showCustomerLineBindingOptions();
  assert.equal(selected, 'history');
  assert.equal(scrolled, true);
});
