import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acpPromptCommands,
  claudePromptCommands,
  isAcpPermissionCommand,
  kimiConsoleCommands,
  museSkillCommands,
  parseSlashCommand,
  piPromptCommands,
  slashCommandNames,
} from '../src/slash-catalog.js';

/* ------------------------------------------------------------- the invocation */

test('a slash command is one leading name plus the arguments exactly as typed', () => {
  // The name never changes, and neither does any argument character. The
  // separator between them is normalized to one space (Kimi Code's ACP
  // dispatcher only accepts a literal space), which is the one rewrite the
  // engine performs before handing the line to a CLI.
  assert.deepEqual(parseSlashCommand('/model'), { name: 'model', args: '', line: '/model' });
  assert.deepEqual(parseSlashCommand('/model   opus-5'), { name: 'model', args: 'opus-5', line: '/model opus-5' });
  assert.deepEqual(parseSlashCommand('/local-brief\tARG  with spaces\nand lines'),
    { name: 'local-brief', args: 'ARG  with spaces\nand lines', line: '/local-brief ARG  with spaces\nand lines' });
  assert.deepEqual(parseSlashCommand('  /clear  '), { name: 'clear', args: '', line: '/clear' });
  assert.deepEqual(parseSlashCommand('/skill:name --flag=1'), { name: 'skill:name', args: '--flag=1', line: '/skill:name --flag=1' });
  assert.deepEqual(parseSlashCommand('/技能 参数'), { name: '技能', args: '参数', line: '/技能 参数' });
  assert.deepEqual(parseSlashCommand('/review\n\nuncommitted changes'), { name: 'review', args: 'uncommitted changes', line: '/review uncommitted changes' });
});

test('a slash path or prose that merely contains a slash is not a command', () => {
  assert.equal(parseSlashCommand('/Users/me/src is the project'), null);
  assert.equal(parseSlashCommand('Read /file'), null);
  assert.equal(parseSlashCommand('/'), null);
  assert.equal(parseSlashCommand('//x'), null);
  assert.equal(parseSlashCommand(' / '), null);
  assert.equal(parseSlashCommand(''), null);
  assert.equal(parseSlashCommand(null), null);
  assert.equal(parseSlashCommand(42), null);
});

/* ------------------------------------------------------- catalogue precedence */

test('one spelling wins per command, aliases included, and hidden names are dropped', () => {
  assert.deepEqual(slashCommandNames([
    { name: 'brief', aliases: ['b', 'brief', '/project-brief'] },
    'review',
    { name: 'private', userInvocable: false },
    { name: 'not a name' },
  ], ['/private']), ['/brief', '/b', '/project-brief', '/review']);
});

test('Claude keeps terminal-only commands out of the stream prompt unless asked', () => {
  const data = {
    slash_commands: [
      { name: 'brief', description: 'Write a brief', aliases: ['b'] },
      { name: 'clear', description: 'Clear the terminal' },
      { name: 'status', description: 'Session status' },
    ],
    terminal_slash_commands: ['clear'],
  };
  assert.deepEqual(claudePromptCommands(data).map(row => row.name), ['brief', 'b', 'status']);
  assert.deepEqual(claudePromptCommands(data, { includeTerminal: true }).map(row => [row.name, row.terminalOnly === true]),
    [['brief', false], ['b', false], ['clear', true], ['status', false]]);
});

test('ACP prompt commands drop desktop actions and permission switches', () => {
  const entries = [
    { name: 'brief', description: 'Brief' },
    { name: 'model', description: 'Switch model' },
    { name: 'always-approve', description: 'Permissions' },
    { name: 'hidden', description: 'Hidden' },
  ];
  assert.deepEqual(acpPromptCommands(entries, ['hidden'], 'grok').map(row => row.name), []);
  assert.deepEqual(acpPromptCommands([
    { name: 'always-approve' },
    { name: 'compact' },
    { name: 'session-info' },
  ], [], 'grok').map(row => row.name), ['compact', 'session-info']);
  assert.equal(isAcpPermissionCommand('grok', '/always-approve on'), true);
  assert.equal(isAcpPermissionCommand('github-copilot', '/autopilot'), true);
  assert.equal(isAcpPermissionCommand('opencode', '/autopilot'), false);
});

test('Kimi console fallbacks only fill names the ACP catalogue does not publish', () => {
  const rows = kimiConsoleCommands([{ name: 'status' }, { name: 'model' }]);
  assert.equal(rows.some(row => row.name === 'status'), false);
  assert.equal(rows.some(row => row.name === 'help'), true);
  assert.ok(rows.every(row => row.terminalOnly === true));

  const pi = piPromptCommands([
    { name: 'brief', source: 'prompt', description: 'Brief' },
    { name: 'helper', source: 'skill' },
    { name: 'ext', source: 'extension' },
    { name: 'secret', source: 'file' },
  ], 'pi');
  assert.deepEqual(pi.map(row => [row.name, row.skill]), [['brief', false], ['helper', true], ['ext', false]]);
  assert.deepEqual(piPromptCommands([{ name: 'custom', source: 'custom' }], 'omp').map(row => row.name), ['custom']);
  assert.deepEqual(museSkillCommands([{ selector: '/note', description: 'Note' }, { selector: 'note' }]).map(row => row.name), ['note']);
});

test('omp completion carries its builtin commands and aliases; Pi keeps its own menu', () => {
  // omp's builtins are user commands (`/model`), and its aliases are separate
  // spellings in the same menu. Pi's completion stays on prompt/skill/extension
  // primary names, so the two harnesses' differences remain visible.
  const entries = [
    { name: 'local-brief', source: 'prompt', description: 'Project brief', aliases: ['brief', 'brief', '/lb', 'local-brief'] },
    { name: 'model', source: 'builtin', description: 'Choose a model', aliases: ['m'] },
    { name: 'deploy', source: 'extension', aliases: ['ship'] },
    { name: 'review', source: 'skill', aliases: ['rev'] },
    { name: 'custom-brief', source: 'custom' },
    { name: 'hidden', source: 'builtin', userInvocable: false, aliases: ['h'] },
    { name: 'bad alias', source: 'builtin', aliases: ['good'] },
    { name: 'collision', source: 'builtin', description: 'Later', aliases: ['local-brief'] },
  ];
  const omp = piPromptCommands(entries, 'omp');
  assert.deepEqual(omp.map(row => row.name), [
    'local-brief', 'brief', 'lb', 'model', 'm', 'deploy', 'ship',
    'review', 'rev', 'custom-brief', 'collision',
  ]);
  assert.deepEqual(omp.find(row => row.name === 'model'), { name: 'model', description: 'Choose a model', skill: false });
  assert.deepEqual(omp.find(row => row.name === 'rev'), { name: 'rev', description: '', skill: true });
  assert.equal(omp.find(row => row.name === 'local-brief').description, 'Project brief', 'the first spelling keeps its row');
  assert.equal(omp.some(row => row.name === 'hidden' || row.name === 'h'), false);
  assert.equal(omp.some(row => row.name === 'good'), false, 'an invalid primary hides its entry, aliases included');

  // Pi sees the same catalogue but keeps its old completion surface: no
  // builtin, no file/custom/MCP prompt, and no alias-only rows.
  assert.deepEqual(piPromptCommands(entries, 'pi').map(row => row.name), ['local-brief', 'deploy', 'review']);
  assert.deepEqual(piPromptCommands([{ name: 'model', source: 'builtin', aliases: ['m'] }], 'pi'), []);
});

test('the omp completion cap holds after alias expansion and every row is unique', () => {
  const entries = Array.from({ length: 400 }, (_, index) => ({
    name: `cmd-${index}`, source: 'builtin', aliases: [`a-${index}`, `b-${index}`],
  }));
  const rows = piPromptCommands(entries, 'omp');
  assert.equal(rows.length, 512);
  assert.equal(new Set(rows.map(row => row.name)).size, 512);
  assert.deepEqual(rows.slice(0, 3).map(row => row.name), ['cmd-0', 'a-0', 'b-0']);
  assert.equal(rows[511].name, 'a-170');
});
