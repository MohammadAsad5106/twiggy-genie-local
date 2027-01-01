import test from 'node:test';
import assert from 'node:assert/strict';
import { replyBlocks, speechText } from '../../public/reply.js';

const SAMPLE_REPLY = [
  '\u0915\u0941\u091b \u092e\u0940\u0920\u093e \u092e\u093f\u0932 \u0917\u092f\u093e \u2014 \u0917\u0941\u0932\u093e\u092c \u091c\u093e\u092e\u0941\u0928 \u0915\u0947 \u0911\u092a\u094d\u0936\u0928\u094d\u0938:',
  '',
  '- **Gulab Jamun** \u2014 Biryani Express 31 \u00b7 \u20b9187 \u00b7 \u2b504.8 \u00b7 ~40 \u092e\u093f\u0928\u091f',
  '- **Gulab Jamun (Regular)** \u2014 Spice Kitchen 79 \u00b7 \u20b9148.50 \u00b7 \u2b504.3 \u00b7 ~35 \u092e\u093f\u0928\u091f',
  '',
  '(\u0907\u0928\u092e\u0947\u0902 dairy \u0914\u0930 gluten allergen \u0915\u0947 \u0930\u0942\u092a \u092e\u0947\u0902 \u0932\u093f\u0938\u094d\u091f\u0947\u0921 \u0939\u0948\u0902\u0964)',
  '',
  '\u0915\u094c\u0928 \u0938\u093e \u0932\u0942\u0901?',
].join('\n');

test('reply formatting groups options and preserves untrusted text as data', () => {
  const blocks = replyBlocks(SAMPLE_REPLY);
  assert.equal(blocks[1].type, 'list');
  if (blocks[1].type !== 'list') return;
  assert.equal(blocks[1].items.length, 2);
  assert.match(blocks[1].items[1], /Spice Kitchen 79/);

  const rawBlock = replyBlocks('<img src=x onerror=alert(1)>')[0];
  assert.equal(rawBlock.type, 'paragraph');
  if (rawBlock.type === 'paragraph') {
    assert.equal(rawBlock.text, '<img src=x onerror=alert(1)>');
  }
});

test('spoken options retain prices, restaurant names and safety information without visual noise', () => {
  const result = speechText(SAMPLE_REPLY);
  assert.match(result, /\u092a\u0939\u0932\u093e \u0935\u093f\u0915\u0932\u094d\u092a/);
  assert.match(result, /\u0926\u0942\u0938\u0930\u093e \u0935\u093f\u0915\u0932\u094d\u092a/);
  assert.match(result, /Biryani Express 31/);
  assert.match(result, /148\.50 \u0930\u0941\u092a\u092f\u0947/);
  assert.match(result, /dairy \u0914\u0930 gluten/);
  assert.match(result, /\u0915\u094c\u0928 \u0938\u093e \u0932\u0942\u0901/);
  assert.doesNotMatch(result, /\u2b50|\*\*|~35|~40|\u00b7/);
});
