import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MAX_NODES = 4096;
const MAX_DEPTH = 48;
const CONTAINERS = new Set([
  'paragraph', 'blockquote', 'strong', 'emphasis', 'delete', 'tableRow', 'tableCell',
]);
let parse;

function parser() {
  if (parse) return parse;
  try {
    const { fromMarkdown } = require('mdast-util-from-markdown');
    const { gfmFromMarkdown } = require('mdast-util-gfm');
    const { gfm } = require('micromark-extension-gfm');
    const options = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
    parse = text => fromMarkdown(text, options);
    return parse;
  } catch (error) {
    // Older linked profiles can still show the original plain text.
    if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_REQUIRE_ESM') throw error;
    return null;
  }
}

function webLink(value, pullUrl) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f\\]/.test(value)) return '';
  try {
    const url = new URL(value, pullUrl);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

/** Project the parser's tree into a closed set of display nodes for the injected client. */
export function parsePullMarkdown(text, pullUrl) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const parseText = parser();
  if (!parseText) return null;
  const plain = [{ type: 'text', value: text }];
  let tree;
  try { tree = parseText(text); }
  catch { return plain; }

  const definitions = new Map();
  const stack = [...tree.children].reverse();
  let count = 0;
  while (stack.length) {
    const node = stack.pop();
    if (++count > MAX_NODES) return plain;
    // CommonMark uses the first definition when an identifier is repeated.
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if (node.children) for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]);
  }

  function project(node, depth = 0, insideLink = false) {
    const { type, value } = node;
    const source = () => [{ type: 'text', value: text.slice(node.position?.start.offset, node.position?.end.offset) }];
    if (depth >= MAX_DEPTH) return source();
    const children = (linked = insideLink) => node.children?.flatMap(child => project(child, depth + 1, linked)) ?? [];
    if (CONTAINERS.has(type)) return [{ type, children: children() }];
    switch (type) {
      case 'definition': return [];
      case 'html': return [{ type: 'text', value }];
      case 'text':
      case 'inlineCode': return [{ type, value }];
      case 'code': return [{ type, value, ...(node.lang ? { lang: node.lang } : {}) }];
      case 'break':
      case 'thematicBreak': return [{ type }];
      case 'heading': return [{ type, depth: node.depth, children: children() }];
      case 'list': return [{ type, ordered: node.ordered, start: node.start, children: children() }];
      case 'listItem': return [{ type, checked: node.checked ?? null, children: children() }];
      case 'table': return [{ type, align: node.align, children: children() }];
      case 'link':
      case 'linkReference':
      case 'image':
      case 'imageReference': {
        const destination = type.endsWith('Reference') ? definitions.get(node.identifier) : node;
        const url = insideLink ? '' : webLink(destination?.url, pullUrl);
        const label = type.startsWith('image') ? [{ type: 'text', value: node.alt || destination?.title || '图片' }] : children(Boolean(url) || insideLink);
        return url ? [{ type: 'link', url, children: label }] : label;
      }
      default: return source();
    }
  }
  return tree.children.flatMap(node => project(node));
}
