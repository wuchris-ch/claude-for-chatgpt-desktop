import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {keep, memo, memoRun, listBytes, listDigest} from '../src/history-memo.mjs';
import {historyStamp, historyMarks, extendsHistory, historyItems, newNotes, digest} from '../src/protocol.mjs';
import {boundToolImages} from '../src/image-history.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
function random(seed) {
  const next = () => (seed = (seed*1103515245+12345) % 2147483648) / 2147483648;
  return {next, below: n => Math.floor(next()*n), pick: list => list[Math.floor(next()*list.length)]};
}
const image = r => ({type: 'input_image', image_url: 'data:image/png;base64,'+'QUJD'.repeat(1+r.below(40))});
function item(r, n) {
  const id = 'item_'+n, call_id = 'call_'+n;
  return r.pick([
    () => ({type: 'message', id, role: 'user', content: [{type: 'input_text', text: 'é "quoted" \\ '+n}, ...(r.next() < 0.3 ? [image(r)] : [])]}),
    () => ({type: 'message', id, role: 'assistant', phase: r.pick(['commentary', 'final_answer']), content: [{type: 'output_text', text: 'answer '+n}]}),
    () => ({type: 'message', id, role: 'developer', content: [{type: 'input_text', text: 'note '+n}]}),
    () => ({type: 'reasoning', id, encrypted_content: 'x'.repeat(r.below(30))}),
    () => ({type: 'function_call', id, call_id, name: 'exec', arguments: JSON.stringify({b: n, a: ['line\n']})}),
    () => ({type: 'function_call_output', call_id, output: r.next() < 0.5 ? 'done '+n : [{type: 'input_text', text: 'out '+n}, image(r)]}),
  ])();
}
const copy = value => JSON.parse(JSON.stringify(value));

test('what is remembered for a growing history equals working it out again', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const r = random(seed); let n = 0, input = [], stamp = null;
    for (let step = 0; step < 14; step++) {
      const added = Array.from({length: 1+r.below(5)}, () => item(r, n++));
      const change = r.next();
      if (change < 0.08) input = input.slice(0, r.below(input.length+1));
      else if (change < 0.16) input = input.filter(() => r.next() < 0.8);
      else if (change < 0.24) input = input.map(x => r.next() < 0.1 ? {...copy(x), type: 'message', role: 'user', content: [{type: 'input_text', text: 'edited'}]} : x);
      else if (change < 0.3) input = copy(input);
      else if (change < 0.34) input = [...input].reverse();
      else if (change < 0.38 && input.length) input = [...input, input[r.below(input.length)]];
      input = [...input, ...added];
      if (r.next() < 0.9) keep(input);
      const plain = copy(input), text = JSON.stringify(plain);
      assert.equal(listDigest(input), sha(text));
      assert.equal(listBytes(input), Buffer.byteLength(text));
      const items = historyItems(plain);
      assert.deepEqual(historyItems(input), items);
      assert.deepEqual(historyStamp(input), {length: items.length, fingerprint: sha(JSON.stringify(items))});
      assert.deepEqual(historyMarks(input), historyMarks(plain));
      if (stamp) {
        const same = items.length >= stamp.length && digest(items.slice(0, stamp.length)) === stamp.fingerprint;
        assert.equal(extendsHistory(input, stamp), same);
        assert.deepEqual(newNotes(input, stamp), newNotes(plain, stamp));
      }
      const cutoff = r.below(3);
      assert.deepEqual(boundToolImages(input, cutoff, 0, 100), boundToolImages(plain, cutoff, 0, 100));
      if (r.next() < 0.6) stamp = historyStamp(input);
    }
  }
});

test('an item that did not come with a request is worked out each time', () => {
  const answer = {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'part'}]};
  const input = [{type: 'message', role: 'user', content: [{type: 'input_text', text: 'question'}]}];
  keep(input);
  const before = historyStamp([...input, answer]), bytes = listBytes([...input, answer]), raw = listDigest([...input, answer]);
  answer.content[0].text = 'part and the rest';
  assert.notEqual(historyStamp([...input, answer]).fingerprint, before.fingerprint);
  assert.notEqual(listBytes([...input, answer]), bytes);
  assert.notEqual(listDigest([...input, answer]), raw);
  assert.equal(historyStamp([...input, answer]).fingerprint, digest(historyItems(copy([...input, answer]))));
});

test('a request that adds a few items reads only those', () => {
  let reads = 0;
  const counted = n => ({type: 'message', role: 'user', id: 'm'+n, content: [{type: 'input_text', get text() {reads++; return 'message '+n;}}]});
  const input = Array.from({length: 50}, (_, n) => counted(n));
  const work = list => {keep(list); listDigest(list); listBytes(list); const stamp = historyStamp(list); extendsHistory(list, stamp); historyMarks(list);};
  work(input); reads = 0;
  work([...input, counted(50)]);
  assert.ok(reads > 0 && reads <= 5, reads+' reads');
});

test('lists with empty, missing and plain values', () => {
  for (const list of [[], [undefined], [null, 1, 'é', true], [undefined, {a: 1}, null]]) {
    keep(list);
    for (let i = 0; i < 2; i++) {
      assert.equal(listDigest(list), sha(JSON.stringify(list)));
      assert.equal(listBytes(list), Buffer.byteLength(JSON.stringify(list)));
    }
  }
  const double = memoRun(run => run.length*2), shout = memo(x => x);
  assert.equal(double([]), 0); assert.equal(shout('a'), 'a');
});
