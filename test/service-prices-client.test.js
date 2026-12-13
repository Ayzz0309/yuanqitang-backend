'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const catalog=require('../service-catalog');
const client=fs.readFileSync(path.join(__dirname,'../service-prices-client.js'),'utf8');
function screen() {
  const old={...catalog[0],selectedPrice:catalog[0].prices[0]};
  const bookState={step:4,time:'21:00',bed:1,svcs:[old]};
  const messages=[];
  const context=vm.createContext({SVCS:catalog,cur:{type:'cust'},bookState,customSvcs:[],
    showStep:n=>bookState.step=n,filterCat(){},esc:String,alert:message=>messages.push(message),
    selectedSvcDurationMinutes:s=>parseInt(s.selectedPrice.l),setTimeout,clearTimeout,AbortController,
    LINE_CONFIG:{backendUrl:'https://example.invalid'},isBossSession:()=>false});
  vm.runInContext(client,context);
  return {context,bookState,messages};
}
function response(revision,prices=catalog[0].prices) {
  return {ok:true,json:async()=>({ok:true,revision,services:[{...catalog[0],prices}]})};
}
test('price changes require a fresh selection and never substitute a changed rate',async()=>{
  const {context,bookState,messages}=screen();
  context.fetch=async()=>response(1,[{l:'60分',p:900}]);
  assert.equal(await context.verifyBookingPrices(bookState.svcs),false);
  assert.equal(bookState.step,1);assert.equal(bookState.time,null);
  assert.equal(bookState.svcs.length,0);assert.match(messages[0],/尚未送出/);
});
test('fresh prices, old response order, equal-price durations and role gating',async()=>{
  const {context,bookState}=screen();
  context.fetch=async()=>response(2,[{l:'60分',p:800},{l:'90分',p:800}]);
  assert.equal(await context.verifyBookingPrices(bookState.svcs),true);
  context.fetch=async()=>response(1);
  assert.equal((await context.getServiceCatalog()).revision,2);
  const options=context.manualServiceOptions();
  assert.match(options,/1_0_800_60分/);assert.match(options,/1_1_800_90分/);
  await assert.rejects(context.saveServicePrices({}),/店長/);
});
test('a failed price check or lost session never submits a pending order',async()=>{
  const {context,bookState}=screen();
  context.fetch=async()=>({ok:false,json:async()=>({error:'暫時無法核價'})});
  assert.equal(await context.verifyBookingPrices(bookState.svcs),false);
  assert.equal(bookState.time,'21:00');
  context.fetch=async()=>{context.cur={type:null};return response(0);};
  assert.equal(await context.verifyBookingPrices(bookState.svcs),false);
});
