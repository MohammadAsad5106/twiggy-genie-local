import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nebiusKey} from '../src/nebius-config.js';
test('a key added after startup is read without exposing it',()=>{const directory=mkdtempSync(join(tmpdir(),'twiggy-key-test-')),path=join(directory,'.env'),old=process.env.NEBIUS_API_KEY;delete process.env.NEBIUS_API_KEY;try{assert.equal(nebiusKey(path),undefined);writeFileSync(path,'NEBIUS_API_KEY="example-key"\n');assert.equal(nebiusKey(path),'example-key');process.env.NEBIUS_API_KEY='environment-key';assert.equal(nebiusKey(path),'environment-key');}finally{if(old===undefined)delete process.env.NEBIUS_API_KEY;else process.env.NEBIUS_API_KEY=old;unlinkSync(path);rmdirSync(directory);}});
