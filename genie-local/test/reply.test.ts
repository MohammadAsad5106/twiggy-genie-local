import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser module has no TypeScript declarations
import {replyBlocks,speechText} from '../public/reply.js';

const reply=`कुछ मीठा मिल गया — गुलाब जामुन के ऑप्शन्स:

- **Gulab Jamun** — Biryani Express 31 · ₹187 · ⭐4.8 · ~40 मिनट
- **Gulab Jamun (Regular)** — Spice Kitchen 79 · ₹148.50 · ⭐4.3 · ~35 मिनट

(इनमें dairy और gluten allergen के रूप में लिस्टेड हैं।)

कौन सा लूँ?`;
test('reply formatting groups options and preserves untrusted text as data',()=>{
  const blocks=replyBlocks(reply);assert.equal(blocks[1].type,'list');assert.equal(blocks[1].items.length,2);assert.match(blocks[1].items[1],/Spice Kitchen 79/);
  assert.equal(replyBlocks('<img src=x onerror=alert(1)>')[0].text,'<img src=x onerror=alert(1)>');
});
test('spoken options retain prices, restaurant names and safety information without visual noise',()=>{
  const result=speechText(reply);assert.match(result,/पहला विकल्प/);assert.match(result,/दूसरा विकल्प/);assert.match(result,/Biryani Express 31/);assert.match(result,/148\.50 रुपये/);assert.match(result,/dairy और gluten/);assert.match(result,/कौन सा लूँ/);assert.doesNotMatch(result,/⭐|\*\*|~35|~40|·/);
});
