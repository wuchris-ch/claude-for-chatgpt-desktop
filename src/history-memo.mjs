import {createHash} from 'node:crypto';
import {jsonBuffer, jsonBytes} from './large-json.mjs';

// Each request holds the whole thread, screenshots included, and one step of a
// turn used to write all of it as JSON and hash it several times over: about
// three seconds of computing per step in a chat with 135 MB of screenshots,
// while every other chat waited. Over the app's WebSocket a request adds a few
// items to the ones the bridge already holds, so what was worked out for an
// item is kept with it. Every function gives the same result as the plain JSON
// version, since the results are compared with ones saved on disk.

// Only items that came with a request are kept. They never change after they
// are read. Items of a response still being written do, and are worked out
// each time.
const kept = new WeakSet();
const isObject = value => value !== null && typeof value === 'object';
export function keep(items) { for (const item of items) if (isObject(item)) kept.add(item); }

// fn(item), worked out once for a kept item. What it returns is kept too, so
// it must never be changed.
export function memo(fn) {
  const known = new WeakMap();
  return item => {
    if (!isObject(item) || !kept.has(item)) return fn(item);
    if (!known.has(item)) {
      const value = fn(item);
      if (isObject(value)) kept.add(value);
      known.set(item, value);
    }
    return known.get(item);
  };
}

const sizes = new WeakMap();
const itemJson = item => {
  // An array writes null for a value JSON leaves out.
  const json = item === undefined ? Buffer.from('null') : jsonBuffer(item);
  if (isObject(item) && kept.has(item)) sizes.set(item, json.length);
  return json;
};

// jsonBytes(list), for a list from a request.
export function listBytes(list) {
  let total = 2+Math.max(0, list.length-1);
  for (const item of list) {
    let size = isObject(item) ? sizes.get(item) : undefined;
    if (size === undefined) {
      size = item === undefined ? 4 : jsonBytes(item);
      if (isObject(item) && kept.has(item)) sizes.set(item, size);
    }
    total += size;
  }
  return total;
}

// fn(run), worked out once for a run of kept items.
export function memoRun(fn) {
  const known = new WeakMap();
  return run => {
    if (!run.length || !run.every(item => isObject(item) && kept.has(item))) return fn(run);
    const last = known.get(run[0]);
    if (last && last.run.length === run.length && last.run.every((item, i) => item === run[i])) return last.value;
    const value = fn(run);
    known.set(run[0], {run, value});
    return value;
  };
}

// The state of the hash after an item, together with the items before it. A
// state is used again only behind the same items in the same order.
const states = new WeakMap();
const START = {hash: createHash('sha256').update('[')};
// digest(list): the SHA-256 of JSON.stringify(list).
export function listDigest(list) {
  let state = START, i = 0;
  for (; i < list.length; i++) {
    const next = isObject(list[i]) ? states.get(list[i]) : undefined;
    if (next?.before !== state) break;
    state = next;
  }
  let hash = state.hash.copy(), keeping = true;
  for (; i < list.length; i++) {
    if (i) hash.update(',');
    hash.update(itemJson(list[i]));
    keeping &&= isObject(list[i]) && kept.has(list[i]);
    if (keeping) { state = {before: state, hash: hash.copy()}; states.set(list[i], state); }
  }
  return hash.update(']').digest('hex');
}
