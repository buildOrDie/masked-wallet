// The engine patch must keep every MASKED function the wallet calls. 2.32.51's engine rebuild dropped
// recoverWitnessPurchase and Recover by transaction ID failed for everyone ("This version can't recover…").
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const patch = readFileSync(new URL('../engine/masked-b5.patch', import.meta.url), 'utf8');
const need = ['recoverWitnessPurchase', 'completePresignedConsignment', 'reopenPresignedReceive', 'setPresignedReceives', 'witnessSealScript', 'inspectSwapConsignment', 'flush', 'presignGiftCoin', 'cosignClaimAll'];

test('the engine patch exports what the wallet calls', () => {
  for (const n of need) assert.ok(patch.includes(`js_name = "${n}"`), `engine/masked-b5.patch is missing ${n}`);
});
