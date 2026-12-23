import test from 'node:test';
import assert from 'node:assert/strict';
import {AllergenTextStream,qualifyAllergenClaims} from '../src/safe-text.js';
test('qualifies unsupported allergen-free claims across stream chunks',()=>{let text='';const stream=new AllergenTextStream(chunk=>{text+=chunk;});stream.push('A'.repeat(150)+' allergen-');stream.push('free and gluten-');stream.push('free; no dairy.');stream.flush();assert.doesNotMatch(text,/allergen-free|gluten-free|no dairy\.(?! listed)/i);assert.match(text,/labels are not a safety guarantee/);assert.match(text,/no gluten listed in the dataset/);assert.match(text,/no dairy listed in the dataset/);assert.equal(qualifyAllergenClaims('No dairy listed in the dataset'),'No dairy listed in the dataset');});

test('does not repeat suggestions to remove dietary or allergy filters',()=>{const text=qualifyAllergenClaims('Try another cuisine or search without the vegetarian filter, or search with fewer constraints.');assert.doesNotMatch(text,/without the vegetarian filter|fewer constraints/);assert.match(text,/suitable dish/);});
test('preserves already qualified allergen wording without duplicating it',()=>{assert.equal(qualifyAllergenClaims('No allergens are listed in the dataset.'),'No allergens are listed in the dataset.');assert.equal(qualifyAllergenClaims('No dairy is listed in the dataset.'),'No dairy is listed in the dataset.');});
