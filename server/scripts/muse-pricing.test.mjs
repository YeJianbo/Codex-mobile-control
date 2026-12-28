// The gateway re-prices harness rows it cannot read a native cost for, using
// its own reference table. Muse rows previously matched nothing there, so they
// were reported as 未计价 even though Meta publishes list prices.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerMobileStatistics} from '../src/services/mobileStatistics.ts';
import {gatewayPolicy} from '../src/services/gatewayPolicy.ts';

test('reference cost preserves folded writes, missing prices and cache saturation',()=>{
  for(const folded of [false,true])for(const price of [null,0,1.25])
    for(const cached of [0,80,110])for(const writes of [0,30]){
      const fresh=Math.max(0,100-cached-(folded?writes:0));
      const expected=price===null&&writes>0?NaN:(fresh*2+cached*.2+writes*(price??0)+7*5)/1e6;
      assert.equal(gatewayPolicy.reference_token_cost(100,cached,writes,7,+folded,2,.2,price??NaN,5),expected);
    }
});

function harnessClient(groups){
  return {managementRequest:async route=>{
    assert.match(route,/^\/api\/external\/usage\?/);
    return {totals:{},cost:{},groups,modelSeries:[]};
  }};
}
async function tokenRows(groups){
  const app=Fastify();
  registerMobileStatistics(app,harnessClient(groups));
  try{
    const response=await app.inject({url:'/api/mobile-management/statistics/tokens?source=zcode&range=week'});
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  }finally{await app.close();}
}
const row=(model,cost={usd:null})=>({model,provider:'meta',input:1e6,cacheRead:2e5,output:1e5,requests:1,cost});

test('mixed currency totals preserve free and unpriced rows across WASM pages',async()=>{
  const prices=[{}, {usd:0}, {cny:.02}, {usd:.001,cny:.03}, {usd:null,cny:null}];
  const groups=Array.from({length:gatewayPolicy.cost_page_len()*2+5},(_,i)=>row('custom-'+i,prices[i%prices.length]));
  const {cost,models}=await tokenRows(groups);
  assert.equal(models.length,groups.length);
  for(const unit of ['usd','cny']){
    assert.equal(cost[unit],models.reduce((sum,m)=>sum+(m[unit]??0),0));
  }
  assert.equal(cost.unpricedRecords,groups.filter(g=>g.cost.usd==null&&g.cost.cny==null).length);
  const empty=await tokenRows([row('unknown',{})]);
  assert.equal(empty.cost.usd,null);
  assert.equal(empty.cost.cny,null);
  assert.equal(empty.cost.unpricedRecords,1);
});

test('gateway reference pricing covers every Muse family',async()=>{
  const body=await tokenRows([row('meta/muse-spark-1.3'),row('meta/muse-ember-1.0'),row('meta/muse-wonder-1.0')]);
  const usd=Object.fromEntries(body.models.map(model=>[model.id,model.usd]));
  assert.deepEqual(usd,{'muse-spark-1.3':1.455,'muse-ember-1.0':.1308,'muse-wonder-1.0':5.24});
  assert.equal(body.cost.usd,1.455+.1308+5.24);
});

test('gateway keeps free Muse contributor mirrors at zero instead of unpriced',async()=>{
  const body=await tokenRows([row('opencode/muse-spark-1.3-contributor-free')]);
  assert.equal(body.models[0].usd,0);
  assert.equal(body.cost.unpricedRecords,0);
  // A paid contributor tier must not inherit the free price.
  const paid=await tokenRows([row('meta/muse-spark-1.2-contributor')]);
  assert.equal(paid.models[0].usd,.1004);
});
