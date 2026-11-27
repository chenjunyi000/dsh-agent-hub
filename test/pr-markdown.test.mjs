import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePullMarkdown } from '../src/pr-markdown.js';

const pull = 'https://github.com/fixture-labs/agent-hub/pull/71';
const text = value => ({ type: 'text', value });
const link = (url, label) => ({ type: 'link', url, children: [text(label)] });
const paragraph = (...children) => ({ type: 'paragraph', children });

test('board PR Markdown keeps headings, phrasing, task lists, code and GFM tables', () => {
  const sample = [
    '## Build notes', '',
    '**Important** *test* ~~obsolete~~ and \x60npm test\x60.', '',
    '3. [x] Complete', '4. [ ] Review', '',
    '> Run the suite first.', '',
    '| Left | Right |', '| :--- | ---: |', '| One | Two |', '',
    '~~~js', '<script>literal code</script>', '~~~',
  ].join('\n');
  const cell = label => ({ type: 'tableCell', children: [text(label)] });
  const row = (...labels) => ({ type: 'tableRow', children: labels.map(cell) });
  assert.deepEqual(parsePullMarkdown(sample, pull), [
    { type: 'heading', depth: 2, children: [text('Build notes')] },
    paragraph({ type: 'strong', children: [text('Important')] }, text(' '), { type: 'emphasis', children: [text('test')] },
      text(' '), { type: 'delete', children: [text('obsolete')] }, text(' and '), { type: 'inlineCode', value: 'npm test' }, text('.')),
    { type: 'list', ordered: true, start: 3, children: [
      { type: 'listItem', checked: true, children: [paragraph(text('Complete'))] },
      { type: 'listItem', checked: false, children: [paragraph(text('Review'))] },
    ] },
    { type: 'blockquote', children: [paragraph(text('Run the suite first.'))] },
    { type: 'table', align: ['left', 'right'], children: [row('Left', 'Right'), row('One', 'Two')] },
    { type: 'code', lang: 'js', value: '<script>literal code</script>' },
  ]);
});

test('board PR Markdown resolves references, makes images links and keeps HTML inert', () => {
  const sample = [
    '[thread](#issuecomment-71) [issue](../issues/41) [reference][link-id]', '',
    '![direct](https://images.example.test/a.png) ![diagram][attachment] [![badge][attachment]](https://example.test/outer)', '',
    '[blocked](javascript:alert%281%29) [encoded](jav&#x61;script:alert%281%29) [local](file:///C:/token) [private](https://user:secret@example.test/) ![embedded](data:image/png;base64,AAAA)', '',
    '<img src="https://images.example.test/beacon.png" onerror="alert(1)">', '',
    '[attachment]: https://images.example.test/b.png', '[LINK-ID]: https://example.test/source',
  ].join('\n');
  assert.deepEqual(parsePullMarkdown(sample, pull), [
    paragraph(link(pull + '#issuecomment-71', 'thread'), text(' '), link('https://github.com/fixture-labs/agent-hub/issues/41', 'issue'),
      text(' '), link('https://example.test/source', 'reference')),
    paragraph(link('https://images.example.test/a.png', 'direct'), text(' '), link('https://images.example.test/b.png', 'diagram'),
      text(' '), link('https://example.test/outer', 'badge')),
    paragraph(text('blocked'), text(' '), text('encoded'), text(' '), text('local'), text(' '), text('private'), text(' '), text('embedded')),
    text('<img src="https://images.example.test/beacon.png" onerror="alert(1)">'),
  ]);
});

test('board PR Markdown falls back to inert source for highly fragmented input', () => {
  const source = '*emphasis* '.repeat(2050);
  assert.deepEqual(parsePullMarkdown(source, pull), [text(source)]);
  assert.deepEqual(parsePullMarkdown(' \n ', pull), []);
});
