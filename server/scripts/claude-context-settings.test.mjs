import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {saveClaudeContext,readClaudeContext} from '../../components/local-console/src/claude-context-settings.mjs';

test('updates only the selected model context and preserves existing settings',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'claude-context-'));
  try{
    const dir=path.join(home,'.claude');fs.mkdirSync(dir);const file=path.join(dir,'settings.json');
    const initial={env:{ANTHROPIC_AUTH_TOKEN:'example'},modelSettings:{'claude-opus-5-5':{effortLevel:'high'},other:{autoCompactWindow:200000}}};
    fs.writeFileSync(file,JSON.stringify(initial));
    saveClaudeContext({model:'claude-opus-5-5',window:450000},{home});
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(saved.env.ANTHROPIC_AUTH_TOKEN,'example');assert.equal(saved.modelSettings['claude-opus-5-5'].effortLevel,'high');assert.equal(saved.modelSettings.other.autoCompactWindow,200000);assert.equal(readClaudeContext({home}).models['claude-opus-5-5'],450000);
    assert.throws(()=>saveClaudeContext({model:'claude-opus-5-5',window:50000},{home}));
    saveClaudeContext({model:'claude-opus-5-5',window:null},{home});assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),initial);
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});
