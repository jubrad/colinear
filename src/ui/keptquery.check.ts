import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { createElement, useEffect } from 'react';
import { useKeptQuery } from './keptquery.js';

/**
 * A view's `/` filter outlives the view: enter on a row leaves for a task, a
 * PR, a project, and esc back should land on the same search. Two halves:
 * the hook keeps a query across an unmount (and clears it on ''), and no view
 * keeps its filter in plain state, where leaving drops it.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(detail ? `${name}\n    ${detail}` : name);
};
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function mount(view: string, set?: string) {
  const out = Object.assign(new PassThrough(), { columns: 80, rows: 5, isTTY: true });
  let seen = '';
  function Probe() {
    const [query, setQuery] = useKeptQuery(view);
    useEffect(() => {
      if (set !== undefined) setQuery(set);
    }, []);
    seen = query;
    return createElement(Text, null, `q=${query}`);
  }
  const app = render(createElement(Probe), { stdout: out as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  await wait();
  app.unmount();
  return seen;
}

check('a fresh view opens unfiltered', (await mount('a')) === '');
await mount('a', 'APP-12');
check('the filter is there when the view comes back', (await mount('a')) === 'APP-12');
check('each view keeps its own', (await mount('b')) === '');
await mount('a', '');
check('clearing it clears it for good', (await mount('a')) === '');

// every view with a `/` filter keeps it with the hook, not in plain state
const dir = join(import.meta.dirname, '..', 'views');
const plain = readdirSync(dir)
  .filter((f) => f.endsWith('.tsx'))
  .filter((f) => /const \[(query|filter|search), set\w+\] = useState(<string>)?\(''\)/.test(readFileSync(join(dir, f), 'utf8')));
check('no view keeps its filter in plain state', plain.length === 0, plain.join(', '));

if (failures.length) {
  console.error(`kept filters: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — a view’s filter is there when you come back to it, until you clear it');
process.exit(0);
