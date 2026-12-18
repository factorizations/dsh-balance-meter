// 校验 lib/client.js 与 lib/index.js 两份 2026 日历表逐条一致。
// 两份表是同一份事实的两个副本（浏览器半 / host 半），漂移 = 两个口径给出矛盾答案。
import { readFileSync } from 'node:fs';

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');

function table(src, name) {
  const re = new RegExp('const ' + name + ' = \\[([^\\]]*)\\]');
  const m = src.match(re);
  if (m === null) throw new Error('找不到 ' + name);
  return m[1].match(/\d{4}-\d{2}-\d{2}/g).sort();
}

let bad = 0;
for (const name of ['HOLIDAYS_2026', 'WORKDAYS_2026']) {
  const a = table(client, name);
  const b = table(index, name);
  const same = a.length === b.length && a.every((d, i) => d === b[i]);
  console.log(name + ': client ' + a.length + ' 条, index ' + b.length + ' 条, ' + (same ? '一致' : '不一致'));
  if (!same) {
    bad++;
    console.log('  client:', a.join(','));
    console.log('  index :', b.join(','));
  }
}
process.exit(bad);
