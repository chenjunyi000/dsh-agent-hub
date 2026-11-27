/** Walk local TOML key paths. Values are included only when the caller opts in. */
const TOML_SCALAR = /^(?:true|false|[+-]?(?:inf|nan)|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9]+)?|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

export function visitTomlKeys(text, visit, { includeValues = false } = {}) {
  let index = 0;
  const end = text.length;
  const broken = () => { throw new Error('config.toml'); };
  const skip = (newlines) => {
    while (index < end) {
      const ch = text[index];
      if (ch === ' ' || ch === '\t' || ch === '\r' || (newlines && ch === '\n')) index += 1;
      else if (ch === '#') {
        while (index < end && text[index] !== '\n') index += 1;
      } else break;
    }
  };
  const bare = () => {
    const match = /^[A-Za-z0-9_-]+/.exec(text.slice(index, index + 512));
    if (!match) broken();
    index += match[0].length;
    return match[0];
  };
  const string = (quote) => {
    const long = text.startsWith(quote.repeat(3), index);
    index += long ? 3 : 1;
    for (;;) {
      if (index >= end) broken();
      if (long && text.startsWith(quote.repeat(3), index)) {
        index += 3;
        return;
      }
      const ch = text[index];
      if (quote === '"' && ch === '\\') index += 2;
      else if (long) index += 1;
      else if (ch === quote) {
        index += 1;
        return;
      } else if (ch === '\n') broken();
      else index += 1;
    }
  };
  const keyPart = () => {
    const quote = text[index];
    if (quote !== '"' && quote !== "'") return bare();
    const start = index;
    string(quote);
    return text.slice(start + 1, index - 1);
  };
  const keyPath = () => {
    const parts = [keyPart()];
    for (;;) {
      const mark = index;
      skip(false);
      if (text[index] !== '.') {
        index = mark;
        return parts;
      }
      index += 1;
      skip(false);
      parts.push(keyPart());
    }
  };
  const endOfLine = () => {
    if (index >= end) return;
    if (text[index] === '#') {
      while (index < end && text[index] !== '\n') index += 1;
    } else if (text[index] === '\n') {
      index += 1;
    } else broken();
  };
  const value = (owner, depth = 0) => {
    if (depth > 64) broken();
    const ch = text[index];
    if (ch === '"' || ch === "'") {
      string(ch);
    } else if (ch === '[') {
      index += 1;
      for (;;) {
        skip(true);
        if (text[index] === ']') {
          index += 1;
          return;
        }
        value([null], depth + 1);
        skip(true);
        if (text[index] === ',') index += 1;
        else if (text[index] === ']') {
          index += 1;
          return;
        } else broken();
      }
    } else if (ch === '{') {
      index += 1;
      skip(false);
      if (text[index] === '}') {
        index += 1;
        return;
      }
      for (;;) {
        const parts = owner.concat(keyPath());
        skip(false);
        if (text[index] !== '=') broken();
        index += 1;
        skip(false);
        assignment(parts, depth + 1);
        skip(false);
        if (text[index] === ',') {
          index += 1;
          skip(false);
        } else if (text[index] === '}') {
          index += 1;
          return;
        } else broken();
      }
    } else {
      const line = /^[^\n\r]*/.exec(text.slice(index, index + 4096))[0];
      // Inside an inline table or an array, a value ends at the next comma or closing bracket.
      const ends = ['#', ',', '}', ']'].map((mark) => line.indexOf(mark)).filter((at) => at >= 0);
      const end = ends.length > 0 ? Math.min(...ends) : line.length;
      const scalar = line.slice(0, end).trim();
      if (!TOML_SCALAR.test(scalar)) broken();
      index += end;
    }
  };
  const assignment = (keys, depth) => {
    const start = index;
    const tableValue = text[index] === '{';
    if (!includeValues || tableValue) visit(keys, 'value', tableValue);
    value(keys, depth);
    if (includeValues && !tableValue) visit(keys, 'value', false, text.slice(start, index));
  };
  let table = [];
  for (;;) {
    skip(true);
    if (index >= end) return;
    if (text[index] === '[') {
      const array = text.startsWith('[[', index);
      index += array ? 2 : 1;
      skip(false);
      const parts = keyPath();
      table = array ? [null] : parts;
      visit(parts, array ? 'array-table' : 'table');
      skip(false);
      if (!text.startsWith(array ? ']]' : ']', index)) broken();
      index += array ? 2 : 1;
    } else {
      const keys = table.concat(keyPath());
      skip(false);
      if (text[index] !== '=') broken();
      index += 1;
      skip(false);
      assignment(keys, 0);
    }
    skip(false);
    endOfLine();
  }
}
