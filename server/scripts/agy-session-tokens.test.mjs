import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {agyContextWindow,readAgySessionTokens,readAgyThreadTokens} from '../src/services/agySessionTokens.ts';
import {AgyUsage,indexAgy} from '../../components/local-console/src/agy-usage.mjs';

test('AGY analytics decode only changed generations and invalidate cached totals after append, correction and deletion',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-index-increment-')),root=path.join(home,'native'),dir=path.join(home,'index');
  mkdirSync(root);mkdirSync(dir);
  const file=path.join(dir,'agy-usage.sqlite'),db=new DatabaseSync(path.join(root,'s.db'));
  const integer=value=>{const out=[];do{const digit=value%128;value=Math.floor(value/128);out.push(digit+(value?128:0));}while(value);return Buffer.from(out);};
  const number=(id,value)=>Buffer.concat([integer(id*8),integer(value)]);
  const bytes=(id,value)=>{const data=typeof value==='string'?Buffer.from(value):value;return Buffer.concat([integer(id*8+2),integer(data.length),data]);};
  const time=Math.floor(Date.now()/1000)-10;
  const generation=(id,input)=>bytes(1,Buffer.concat([bytes(19,'gemini-3.8-flash'),bytes(9,bytes(4,number(1,time))),bytes(4,Buffer.concat([number(2,input),number(3,7),number(5,50),bytes(7,id)]))]));
  let usage;
  try{
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
    const put=db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES(?,?)');put.run(0,generation('first',100));
    assert.equal(indexAgy(file,[root]).decoded,1);
    usage=new AgyUsage(dir,{roots:[root]});
    const first=usage.readSummary();assert.equal(first.totals.input,100);
    assert.equal(usage.readSummary().groups,first.groups,'warm reads reuse aggregation');
    assert.equal(indexAgy(file,[root]).decoded,0);
    put.run(1,generation('second',30));
    let result=indexAgy(file,[root]);assert.equal(result.decoded,1);assert.equal(result.unchanged,1);assert.equal(result.changed,1);
    assert.equal(usage.readSummary().totals.input,130,'external index commits invalidate summaries');
    put.run(0,generation('first',101));result=indexAgy(file,[root]);assert.equal(result.decoded,1);assert.equal(result.unchanged,1);
    assert.equal(usage.readSummary().totals.input,131,'same-size old-row corrections are counted');
    put.run(2,generation('second',30));indexAgy(file,[root]);assert.equal(usage.readSummary().totals.input,131,'native mirror messages deduplicate');
    db.prepare('DELETE FROM gen_metadata WHERE idx IN (0,2)').run();indexAgy(file,[root]);assert.equal(usage.readSummary().totals.input,30);
    put.run(3,Buffer.from([0]));assert.equal(indexAgy(file,[root]).skipped,1);
    assert.equal(indexAgy(file,[root]).decoded,1,'bad records remain retryable without decoding valid rows');
    put.run(3,generation('repaired',20));indexAgy(file,[root]);assert.equal(usage.readSummary().totals.input,50);
    assert.equal(usage.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='usage_time'").get().name,'usage_time');
  }finally{usage?.close();db.close();rmSync(home,{recursive:true,force:true});}
});

test('AGY session tokens use Web generation rows and deduplicate matching messages',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-session-tokens-'));
  const previous=process.env.USERPROFILE;
  const previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.USERPROFILE=home;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const directory=path.join(home,'analytics');
  mkdirSync(directory);
  const session='session-1';
  const conversation=path.join(home,'.gemini','antigravity-cli','conversations',session+'.db');
  const db=new DatabaseSync(path.join(directory,'agy-usage.sqlite'));
  try{
    db.exec('CREATE TABLE usage(file TEXT,idx INTEGER,time REAL,data TEXT,PRIMARY KEY(file,idx))');
    const insert=db.prepare('INSERT INTO usage VALUES(?,?,?,?)');
    insert.run(conversation,1,1,JSON.stringify({model:'gemini-3.8-flash',messageId:'m1',input:100,cached:40,output:20,reasoning:5}));
    insert.run(conversation,2,2,JSON.stringify({model:'gemini-3.8-flash',messageId:'m1',input:100,cached:40,output:20,reasoning:5}));
    insert.run(conversation,3,3,JSON.stringify({model:'gemini-3.8-flash',messageId:'m2',input:30,cached:10,output:7,reasoning:2}));
    db.close();
    assert.deepEqual(readAgySessionTokens(session,directory),{
      input:180,cached:50,output:27,reasoning:7,total:207,last:47,contextWindow:300000,context:47,contextState:'estimated'
    });
    const state=new DatabaseSync(path.join(home,'state.sqlite'));
    state.exec('CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    state.prepare('INSERT INTO agent_sessions VALUES(?,?)').run('antigravity-12345678-1234-1234-1234-123456789abc',JSON.stringify({session}));
    state.close();
    assert.deepEqual(readAgyThreadTokens('antigravity-12345678-1234-1234-1234-123456789abc',directory),readAgySessionTokens(session,directory));
    assert.equal(readAgySessionTokens('../other',directory),null);
  }finally{
    try{db.close();}catch{}
    if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    rmSync(home,{recursive:true,force:true});
  }
});

test('AGY native generations stay current without the Web index and separate context from cumulative usage',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-native-tokens-')),previous=process.env.USERPROFILE;
  process.env.USERPROFILE=home;
  const directory=path.join(home,'.gemini','antigravity-cli','conversations');mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(path.join(directory,'session-2.db'));
  const integer=value=>{const bytes=[];do{const digit=value%128;value=Math.floor(value/128);bytes.push(digit+(value?128:0));}while(value);return Buffer.from(bytes);};
  const number=(id,value)=>Buffer.concat([integer(id*8),integer(value)]);
  const bytes=(id,value)=>{const data=typeof value==='string'?Buffer.from(value):value;return Buffer.concat([integer(id*8+2),integer(data.length),data]);};
  const generation=(id,input,cached,output)=>bytes(1,Buffer.concat([bytes(19,'gemini-3.8-flash'),bytes(4,Buffer.concat([number(2,input),number(3,output),number(5,cached),number(9,2),bytes(7,id)]))]));
  try{
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
    const insert=db.prepare('INSERT INTO gen_metadata VALUES(?,?)');
    insert.run(0,generation('first',100,900,20));
    assert.equal(readAgySessionTokens('session-2',home).context,1020);
    insert.run(1,generation('second',30,1200,7));
    const tokens=readAgySessionTokens('session-2',home);
    assert.deepEqual(tokens,{input:2230,cached:2100,output:27,reasoning:4,total:2257,last:1237,context:1237,contextWindow:300000,contextState:'estimated'});
    assert.equal(readAgySessionTokens('session-2',home).total,2257,'repeated reads never accumulate again');
  }finally{
    db.close();if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    rmSync(home,{recursive:true,force:true});
  }
});

test('AGY native token caches resume from appended rows and fall back when history is rewritten',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-native-increment-')),previous=process.env.USERPROFILE;
  process.env.USERPROFILE=home;
  const directory=path.join(home,'.gemini','antigravity-cli','conversations');mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(path.join(directory,'session-3.db'));
  const integer=value=>{const bytes=[];do{const digit=value%128;value=Math.floor(value/128);bytes.push(digit+(value?128:0));}while(value);return Buffer.from(bytes);};
  const number=(id,value)=>Buffer.concat([integer(id*8),integer(value)]);
  const bytes=(id,value)=>{const data=typeof value==='string'?Buffer.from(value):value;return Buffer.concat([integer(id*8+2),integer(data.length),data]);};
  const generation=(id,input,cached,output)=>bytes(1,Buffer.concat([bytes(19,'gemini-3.8-flash'),bytes(4,Buffer.concat([number(2,input),number(3,output),number(5,cached),number(9,2),bytes(7,id)]))]));
  try{
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
    const insert=db.prepare('INSERT INTO gen_metadata VALUES(?,?)');
    insert.run(0,generation('first',100,900,20));
    insert.run(1,generation('second',30,1200,7));
    assert.equal(readAgySessionTokens('session-3',home).total,2257);
    // A turn appends a generation: the cached accumulator resumes and adds only the new row.
    insert.run(2,generation('third',5,10,3));
    assert.equal(readAgySessionTokens('session-3',home).total,2275);
    // Rewriting an already-counted row invalidates the resume point; totals restart from the full history.
    db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(generation('second',30,99999,7));
    assert.equal(readAgySessionTokens('session-3',home).total,1020+100036+18);
    db.prepare('UPDATE gen_metadata SET data=? WHERE idx=0').run(generation('first',101,900,20));
    assert.equal(readAgySessionTokens('session-3',home).total,1021+100036+18,'same-size correction before the tail invalidates the accumulator');
    // Removing rows is also a rewrite: the full pass reflects the deletion.
    db.prepare('DELETE FROM gen_metadata WHERE idx=0').run();
    assert.equal(readAgySessionTokens('session-3',home).total,100036+18);
  }finally{
    db.close();if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    rmSync(home,{recursive:true,force:true});
  }
});

test('AGY native token caches retry a failed row even when its repair keeps length and prefix identical',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-native-failedrow-')),previous=process.env.USERPROFILE;
  process.env.USERPROFILE=home;
  const directory=path.join(home,'.gemini','antigravity-cli','conversations');mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(path.join(directory,'session-4.db'));
  const integer=value=>{const bytes=[];do{const digit=value%128;value=Math.floor(value/128);bytes.push(digit+(value?128:0));}while(value);return Buffer.from(bytes);};
  const number=(id,value)=>Buffer.concat([integer(id*8),integer(value)]);
  const bytes=(id,value)=>{const data=typeof value==='string'?Buffer.from(value):value;return Buffer.concat([integer(id*8+2),integer(data.length),data]);};
  // The usage field (field 2) sits past the first 32 bytes, so swapping it to
  // field 0 (rejected by the wire reader) corrupts parsing without changing the
  // row's length or cached prefix: only the missing resume point forces a retry.
  const rowWithUsageTag=(tag,input,id)=>bytes(1,Buffer.concat([bytes(19,'gemini-3.8-flash'),bytes(4,Buffer.concat([number(3,7),number(5,50),number(9,2),bytes(7,id),number(tag,input)]))]));
  try{
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0,rowWithUsageTag(2,30,'first'));
    db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(1,rowWithUsageTag(0,30,'second'));
    // The corrupt row is skipped this pass; without the fix its repair below
    // would never be re-read because length and prefix stay identical.
    assert.equal(readAgySessionTokens('session-4',home).total,87);
    db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(rowWithUsageTag(2,30,'second'));
    assert.equal(readAgySessionTokens('session-4',home).total,174);
  }finally{
    db.close();if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    rmSync(home,{recursive:true,force:true});
  }
});

test('AGY dynamically estimates context window from compaction peaks, observed context, and reads desktop/native threads directly',()=>{
  const home=mkdtempSync(path.join(os.tmpdir(),'agy-dynamic-window-'));
  const previous=process.env.USERPROFILE;
  const previousAppHome=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.USERPROFILE=home;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const directory=path.join(home,'analytics');
  mkdirSync(directory,{recursive:true});
  const desktopDir=path.join(home,'.gemini','antigravity','conversations');
  mkdirSync(desktopDir,{recursive:true});
  const integer=value=>{const bytes=[];do{const digit=value%128;value=Math.floor(value/128);bytes.push(digit+(value?128:0));}while(value);return Buffer.from(bytes);};
  const number=(id,value)=>Buffer.concat([integer(id*8),integer(value)]);
  const bytes=(id,value)=>{const data=typeof value==='string'?Buffer.from(value):value;return Buffer.concat([integer(id*8+2),integer(data.length),data]);};
  const generation=(id,model,input,cached,output)=>bytes(1,Buffer.concat([bytes(19,model),bytes(4,Buffer.concat([number(2,input),number(3,output),number(5,cached),bytes(7,id)]))]));
  const db=new DatabaseSync(path.join(directory,'agy-usage.sqlite'));
  const uuid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const dtDb=new DatabaseSync(path.join(desktopDir,uuid+'.db'));
  try{
    db.exec('CREATE TABLE usage(file TEXT,idx INTEGER,time REAL,data TEXT,PRIMARY KEY(file,idx))');
    const insert=db.prepare('INSERT INTO usage VALUES(?,?,?,?)');
    insert.run('conv-a',1,1,JSON.stringify({model:'gemini-4-hydrogen',input:10000,cached:500000,output:1864}));
    insert.run('conv-a',2,2,JSON.stringify({model:'gemini-4-hydrogen',input:2000,cached:28000,output:715}));
    insert.run('conv-b',1,3,JSON.stringify({model:'gemini-4-hydrogen-tiered',input:5000,cached:145000,output:3180}));
    insert.run('conv-b',2,4,JSON.stringify({model:'gemini-4-hydrogen-tiered',input:1500,cached:20000,output:500}));
    db.close();

    assert.equal(agyContextWindow('antigravity::desktop/gemini-4-hydrogen',{directory}),520_000);
    assert.equal(agyContextWindow('Gemini 4 Hydrogen Tiered (High)',{directory}),160_000);
    assert.equal(agyContextWindow('antigravity::gemini-3.8-flash',{observedContext:486_926,directory}),512_000);
    assert.equal(agyContextWindow('antigravity::claude-opus-5-5',{observedContext:334_569,directory}),512_000);

    // Desktop thread without meta.session in state.sqlite resolves its native DB directly.
    dtDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)');
    dtDb.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0,generation('g1','gemini-4-hydrogen',2660,140143,1637));
    dtDb.close();
    const state=new DatabaseSync(path.join(home,'state.sqlite'));
    state.exec('CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    state.prepare('INSERT INTO agent_sessions VALUES(?,?)').run('antigravity-'+uuid,JSON.stringify({model:'antigravity::desktop/gemini-4-hydrogen',effort:''}));
    state.close();

    const desktopTokens=readAgyThreadTokens('antigravity-'+uuid,directory);
    assert.equal(desktopTokens?.context,144440);
    assert.equal(desktopTokens?.contextWindow,520000);
    assert.equal(desktopTokens?.contextState,'estimated');

    // Trailing zero-usage generations must not erase the last non-empty context.
    const emptyDb=new DatabaseSync(path.join(desktopDir,uuid+'.db'));
    emptyDb.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(1,generation('g2-empty','gemini-4-hydrogen',0,0,0));
    emptyDb.close();
    assert.equal(readAgyThreadTokens('antigravity-'+uuid,directory)?.context,144440);
  }finally{
    try{db.close();}catch{}
    try{dtDb.close();}catch{}
    if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;
    if(previousAppHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousAppHome;
    rmSync(home,{recursive:true,force:true});
  }
});
