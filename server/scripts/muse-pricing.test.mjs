// The gateway re-prices harness rows it cannot read a native cost for, using
// its own reference table. Muse rows previously matched nothing there, so they
// were reported as 未计价 even though Meta publishes list prices.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerMobileStatistics} from '../src/services/mobileStatistics.ts';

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

test('gateway reference pricing covers every Muse family',async()=>{
  const body=await tokenRows([row('meta/muse-spark-1.3'),row('meta/muse-ember-1.0'),row('meta/muse-wonder-1.0')]);
  const usd=Object.fromEntries(body.models.map(model=>[model.id,model.usd]));
  assert.deepEqual(usd,{'meta/muse-spark-1.3':1.455,'meta/muse-ember-1.0':.1308,'meta/muse-wonder-1.0':5.24});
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
