import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';

const precisionPage = new URL('../docs/PRECISION.md', import.meta.url);
const readme = new URL('../README.md', import.meta.url);

function readPrecisionPage() {
  return readFileSync(precisionPage, 'utf8');
}

test('reports the measured precision and repository count', () => {
  const page = readPrecisionPage();
  const values = page.match(/\b\d+(?:\/\d+|%)?/g) ?? [];
  const requiredValues = ['45', '36/45', '80%', '40', '90%', '38', '95%'];

  assert.deepEqual(requiredValues.filter(value => !values.includes(value)), []);
  assert.equal(/\b12 open-source repositories\b/.test(page), true);
});

test('states all four limits under What this does not show', () => {
  const lines = readPrecisionPage().split(/\r?\n/);
  const heading = '## What this does not show';
  const start = lines.findIndex(line => line.trimEnd() === heading);
  assert.equal(lines[start]?.trimEnd(), heading);

  const end = lines.findIndex((line, index) => index > start && /^#{1,2}(?:\s|$)/.test(line));
  const section = lines.slice(start + 1, end === -1 ? lines.length : end).join('\n');
  const limits = section.match(/\b(?:tuned|intentional|small sample|volume)\b/gi) ?? [];
  const mentioned = limits.map(limit => limit.toLowerCase());

  assert.deepEqual(
    ['tuned', 'intentional', 'small sample', 'volume'].filter(limit => !mentioned.includes(limit)),
    [],
  );
});

test('omits repository names and commit hashes', () => {
  const page = readPrecisionPage();
  const names = /cal\.com|\bdub\b|umami|formbricks|hoppscotch|rallly|papermark|openstatus|trigger\.dev|documenso|inbox-zero|infisical/gi;

  assert.deepEqual(page.match(names) ?? [], []);
  assert.deepEqual(page.match(/\b[0-9a-f]{7,40}\b/gi) ?? [], []);
});

test('puts the audit command and commit limit on the same line', () => {
  const lines = readPrecisionPage().split(/\r?\n/);
  const method = lines.find(line =>
    /\barchtour audit-history\b/.test(line) && /--max-commits 399(?![\w.-])/.test(line),
  );

  assert.equal(typeof method, 'string', 'Expected one line with archtour audit-history and --max-commits 399');
});

test('links once from the README to the precision page', () => {
  const content = readFileSync(readme, 'utf8');
  const links = content.match(/(?<!!)\[[^\]\r\n]+\]\((?:\.\/|https:\/\/github\.com\/Zune2004\/archtour\/blob\/main\/)?docs\/PRECISION\.md\)/g) ?? [];
  const target = statSync(precisionPage, { throwIfNoEntry: false });

  assert.deepEqual(
    { linkCount: links.length, targetIsFile: target?.isFile() ?? false },
    { linkCount: 1, targetIsFile: true },
  );
});

test('avoids absolute precision and guarantee claims', () => {
  const page = readPrecisionPage();

  assert.deepEqual(page.match(/100%|\bguarantee(?:d)?\b/gi) ?? [], []);
});
