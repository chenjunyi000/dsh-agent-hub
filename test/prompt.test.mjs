import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createPrompt, RULES } from '../src/prompt.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-prompt-'));
  const store = createStore({ file: path.join(dir, 'state.json'), now: () => 1000 });
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {
          const index = sections.indexOf(section);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
  };
  return { store, ctx, sections };
}

test('the prompt contains rules, roster and lead guidance', () => {
  const { store, ctx, sections } = fixture();
  const state = store.get();
  store.saveProfiles([{
    ...state.profiles[0],
    leadGuidance: 'Only coordinate; never edit files.',
    workers: [
      { id: 'w1', name: 'Builder', provider: 'claude', model: 'default', enabled: true },
      { id: 'w2', name: 'Reviewer', provider: 'codex', model: 'gpt-5.4', enabled: false },
    ],
  }], 'default');
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  assert.equal(sections.length, 1);
  const section = sections[0];
  assert.equal(section.name, 'agent-hub:team');
  assert.equal(section.order, 3050);
  assert.equal(section.interpolate, false);
  assert.match(section.text, /Agent Hub team/);
  assert.match(section.text, /Builder: claude/);
  assert.match(section.text, /Reviewer: codex \/ gpt-5.4 \(disabled\)/);
  assert.match(section.text, /Only coordinate; never edit files/);
  assert.match(section.text, /agent_hub_run_parallel/);
  assert.match(section.text, /use one agent_hub_worker_dispatch batch/);
  assert.match(section.text, /Maximum parallel workers: unlimited\./, 'the default setup has no limit');
  // The reference's batching rule (`architect.rs:739`), on the agent_hub tools.
  assert.match(section.text, /Keep the returned IDs/);
  assert.match(section.text, /name failed, stopped or unverified items explicitly/);
  assert.ok(!/\[truncated\]/.test(section.text), 'the rules, the setup and the guidance all fit');
  assert.ok(section.text.length <= 4000);
  assert.ok(RULES.length <= 2400, `the rules are ${RULES.length} characters`);
  assert.doesNotMatch(section.text, /team panel only records work started through/, 'the short hint is not added to the full rules');
  assert.doesNotMatch(section.text, /subprocess stand-in/);
});

test('the rules set decidable dispatch triggers, prohibitions and a closed loop', () => {
  // "Must say use a team" was the complaint: dispatch is a default with
  // conditions, not a reply to a keyword. Every condition below is checkable.
  assert.match(RULES, /Dispatch by default, not when asked/);
  assert.match(RULES, /≥ 2 independent subtasks \(different files, checks or sources\) go out in parallel/);
  assert.match(RULES, /multi-round probing \(several files, commands, checks\) is sent out first and is summarized after/);
  assert.match(RULES, /Read-only research \(reading files, searching code, docs\) goes to read_only workers/);
  assert.match(RULES, /run disjoint scopes in parallel/);
  assert.match(RULES, /serialize or escalate overlaps, saying why/);
  assert.match(RULES, /Ask only when the split is unclear/);
  // Anti-patterns: a shell-launched CLI is invisible to the panel, busywork is
  // not dispatch, and dependencies must land before parallel work starts.
  assert.match(RULES, /Never fake a worker by shelling out to a nested CLI \(the panel cannot see it\)/);
  assert.match(RULES, /never dispatch unrelated workers to look busy/);
  assert.match(RULES, /never start dependent work before its dependency lands/);
  // A dispatch is not done until the architect has verified every result and
  // owned the failures, instead of repeating the worker's own claim.
  assert.match(RULES, /Close every loop yourself/);
  assert.match(RULES, /check each result with a test run, typecheck, diff or second read/);
  assert.match(RULES, /never relay a claim as verified/);
  // The whole rule block stays bounded.
  assert.ok(RULES.length <= 2400, `the rules are ${RULES.length} characters`);
});

test('a limited setup states its limit in the reference\'s sentence', () => {
  const { store, ctx, sections } = fixture();
  const state = store.get();
  store.saveProfiles([{
    ...state.profiles[0],
    maxParallel: 3,
    workers: [{ id: 'w1', name: 'Builder', provider: 'claude', model: 'default', enabled: true }],
  }], 'default');
  createPrompt({ store }).register(ctx);
  assert.match(sections[0].text, /Maximum parallel workers: 3\./);
});

test('refresh disposes the previous section and applies a changed setup', () => {
  const { store, ctx, sections } = fixture();
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  const state = store.get();
  store.saveProfiles([{ ...state.profiles[0], leadGuidance: 'First guidance' }], 'default');
  prompt.refresh(ctx);
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /First guidance/);
  store.saveProfiles([{ ...state.profiles[0], leadGuidance: 'Second guidance' }], 'default');
  prompt.refresh(ctx);
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /Second guidance/);
  prompt.dispose();
  assert.equal(sections.length, 0);
});

test('a CLI architect is named and points at agent_hub_plan', () => {
  const { store, ctx, sections } = fixture();
  const state = store.get();
  store.saveProfiles([{
    ...state.profiles[0],
    architect: { mode: 'cli', agent: 'claude', model: 'claude-opus-4-1', effort: null },
  }], 'default');
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  assert.match(sections[0].text, /CLI planner/);
  assert.match(sections[0].text, /agent_hub_plan/);
});

test('a disabled team still gets the short tool hint, not the full rules', () => {
  const { store, ctx, sections } = fixture();
  const state = store.get();
  // "Use a single agent" keeps the saved setup and roster but stops the rules.
  store.saveProfiles([state.profiles[0]], 'default', false);
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  assert.equal(sections.length, 1);
  const section = sections[0];
  assert.equal(section.name, 'agent-hub:team');
  assert.equal(section.order, 3050);
  assert.equal(section.interpolate, false);
  assert.match(section.text, /agent_hub_run/);
  assert.match(section.text, /agent_hub_worker_start/);
  assert.match(section.text, /agent_hub_run_parallel/);
  assert.match(section.text, /agent_hub_worker_dispatch/);
  assert.match(section.text, /team panel only records work started through/);
  assert.match(section.text, /nested CLI subprocesses you start via a shell are not recorded and do not appear in the panel/);
  assert.match(section.text, /Use those tools instead of a subprocess stand-in/);
  assert.doesNotMatch(section.text, /You are the architect for this session/);
  assert.doesNotMatch(section.text, /DSH-native teammates/);
  assert.ok(section.text.length <= 600, `the short hint is ${section.text.length} characters`);
  // refresh() still swaps the section when the team is turned back on.
  store.saveProfiles([store.get().profiles[0]], 'default', true);
  prompt.refresh(ctx);
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /Agent Hub team/);
  assert.doesNotMatch(sections[0].text, /subprocess stand-in/);
  prompt.dispose();
  assert.equal(sections.length, 0);
});

test('an empty roster without guidance registers only the short tool hint', () => {
  const { store, ctx, sections } = fixture();
  const state = store.get();
  // A fresh setup with no workers; the default setup keeps a fallback roster.
  store.saveProfiles([{
    ...state.profiles[0],
    id: 'empty',
    name: 'Empty setup',
    workers: [],
    leadGuidance: '',
  }], 'empty');
  const prompt = createPrompt({ store });
  prompt.register(ctx);
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /team panel only records work started through/);
  assert.match(sections[0].text, /nested CLI subprocesses.*not recorded and do not appear in the panel/);
  assert.match(sections[0].text, /agent_hub_worker_dispatch/);
  assert.doesNotMatch(sections[0].text, /Agent Hub team/);
  assert.ok(sections[0].text.length <= 600);
});
