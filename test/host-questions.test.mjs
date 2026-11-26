/**
 * A harness CLI's question on DSH's question card (`src/host-questions.js`):
 * the reference's question form (`providers/host_inputs.rs`) goes in, its
 * answer comes back. What the card takes and answers is
 * `@deepseek-ai/dsh-user-questions` (its service and client).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_LIMIT, cardQuestions, formAnswers, needsLocalQuestionForm } from '../src/host-questions.js';

/** `host_inputs.rs` tests `questions()`: the recorded Codex question. */
const CHOICE = {
  id: 'choice',
  header: 'Approach',
  question: 'Choose an approach',
  isOther: false,
  isSecret: false,
  options: [
    { label: 'Small change', description: 'Keep the change focused' },
    { label: 'Full revision', description: 'Update the whole module' },
  ],
};
/** `muse.rs` tests `questions_use_the_shared_form_and_answer_with_labels_or_free_text`: a Muse question always takes a typed answer. */
const COLOR = { id: 'color_pref', header: 'Color', question: 'Do you prefer red or blue?', isOther: true, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] };
const CANCELLED = { answers: {} };
const pick = (id, selected) => ({ answers: [{ id, selected }] });

test('bounded Muse selections use the local form and each distinct answer counts once', () => {
  const question = { ...COLOR, multiSelect: true, minSelections: 2, maxSelections: 2 };
  assert.equal(needsLocalQuestionForm([COLOR]), false);
  assert.equal(needsLocalQuestionForm([{ ...question, minSelections: 1, maxSelections: 3 }]), false);
  assert.equal(needsLocalQuestionForm([question]), true);
  const [item] = cardQuestions([question], { privateForm: true });
  assert.deepEqual([item.minSelections, item.maxSelections, item.isSecret], [2, 2, false]);
  assert.deepEqual(formAnswers([question], pick(question.id, ['Red'])), CANCELLED);
  assert.deepEqual(formAnswers([question], pick(question.id, ['Red', 'Red'])), CANCELLED);
  assert.deepEqual(formAnswers([question], { answers: [{ id: question.id, selected: ['Red'], custom: 'Red' }] }), CANCELLED);
  assert.deepEqual(formAnswers([question], pick(question.id, ['Red', 'Blue'])), { answers: { [question.id]: ['Red', 'Blue'] } });
});

test('a question of the form is a question of the card: id, text, heading, choices, several-allowed', () => {
  assert.deepEqual(cardQuestions([CHOICE]), [{
    id: 'choice',
    question: 'Choose an approach',
    header: 'Approach',
    options: [
      { label: 'Small change', description: 'Keep the change focused' },
      { label: 'Full revision', description: 'Update the whole module' },
    ],
  }]);
  // The form's own flags are not the card's: `isOther` and `isSecret` are not passed on.
  assert.deepEqual(Object.keys(cardQuestions([CHOICE])[0]), ['id', 'question', 'header', 'options']);
  // An empty description is left out, not sent as an empty text.
  assert.deepEqual(cardQuestions([COLOR]), [{
    id: 'color_pref',
    question: 'Do you prefer red or blue?',
    header: 'Color',
    options: [{ label: 'Red' }, { label: 'Blue' }],
  }]);
  // A question in the user's own words has no choices: no `options` at all, as an empty list reads the same.
  const { options, ...words } = CHOICE;
  assert.deepEqual(cardQuestions([{ ...words, isOther: true }]), [{ id: 'choice', question: 'Choose an approach', header: 'Approach' }]);
  assert.deepEqual(cardQuestions([{ ...words, isOther: true, options: [] }]), [{ id: 'choice', question: 'Choose an approach', header: 'Approach' }]);
  // No heading, none sent.
  assert.deepEqual(cardQuestions([{ ...CHOICE, header: '' }]), [{ id: 'choice', question: 'Choose an approach', options: cardQuestions([CHOICE])[0].options }]);
  // `muse.rs` `multi_select_questions_keep_their_mode`: several answers allowed is said to the card.
  assert.equal(cardQuestions([{ ...COLOR, multiSelect: true, minSelections: 1, maxSelections: 3 }])[0].multiSelect, true);
  // `host_inputs.rs` `questions`: one to three, each with its own id.
  assert.equal(cardQuestions([CHOICE, COLOR]).length, 2);
});

test('a request the card cannot show is null, so that it is cancelled rather than answered in the open', () => {
  // `host_inputs.rs` `questions`: one to three questions.
  for (const none of [undefined, null, 'q', {}, [], [CHOICE, COLOR, { ...COLOR, id: 'c' }, { ...COLOR, id: 'd' }]]) {
    assert.equal(cardQuestions(none), null, JSON.stringify(none)?.slice(0, 40));
  }
  // A private question has no field on the card (`agent-input.ts` draws a password box): the whole request is not shown.
  assert.equal(cardQuestions([{ ...CHOICE, isSecret: true }]), null);
  assert.equal(cardQuestions([{ ...words(), isOther: true }, { ...words(), id: 'second', isSecret: true }]), null);
  assert.notEqual(cardQuestions([{ ...CHOICE, isSecret: false }]), null);
  // Ids: repeated, empty, or one the form refuses (`key`).
  for (const ids of [[CHOICE, CHOICE], [{ ...CHOICE, id: '' }], [{ ...CHOICE, id: '__proto__' }], [{ ...CHOICE, id: 'constructor' }]]) {
    assert.equal(cardQuestions(ids), null, ids.at(-1).id);
  }
  assert.equal(cardQuestions([{ ...CHOICE, question: '' }]), null);
  // A choice is its label (`LABEL_LIMIT`, non-empty).
  assert.equal(cardQuestions([{ ...CHOICE, options: [{ label: 'A' }, { description: 'no label' }] }]), null);
  assert.equal(cardQuestions([{ ...CHOICE, options: [{ label: 'A' }, { label: '' }] }]), null);
  assert.equal(cardQuestions([{ ...CHOICE, options: [{ label: 'A' }, 'B'] }]), null);
  assert.equal(cardQuestions([{ ...CHOICE, options: [{ label: 'A', description: 'First' }, { label: 'B' }] }]).length, 1);

  function words() {
    return { id: 'words', header: '', question: 'In your own words', isOther: true, isSecret: false, options: null };
  }
});

test('an answer of the card is an answer of the form: one text per question', () => {
  // A choice: its label, as `host_inputs.rs` `answer` sends it.
  assert.deepEqual(formAnswers([CHOICE], pick('choice', ['Small change'])), { answers: { choice: ['Small change'] } });
  // Questions are found by id, not by where the card listed them.
  assert.deepEqual(
    formAnswers([CHOICE, COLOR], { answers: [pick('color_pref', ['Blue']).answers[0], pick('choice', ['Full revision']).answers[0]] }),
    { answers: { choice: ['Full revision'], color_pref: ['Blue'] } },
  );
  // A typed answer, for a question that takes one (`isOther`), trimmed as the card sends it trimmed.
  assert.deepEqual(formAnswers([COLOR], { answers: [{ id: 'color_pref', selected: [], custom: '  Green, please  ' }] }), { answers: { color_pref: ['Green, please'] } });
  // A question with no choices is answered in words whatever its `isOther` says.
  const typed = { answers: [{ id: 'choice', selected: [], custom: 'Whatever you think' }] };
  assert.deepEqual(formAnswers([{ ...CHOICE, options: null }], typed), { answers: { choice: ['Whatever you think'] } });
  assert.deepEqual(formAnswers([{ ...CHOICE, options: [] }], typed), { answers: { choice: ['Whatever you think'] } });
  // Up to the form's limit, counted in bytes (`TEXT_LIMIT`).
  assert.equal(ANSWER_LIMIT, 4096);
  const exact = { answers: [{ id: 'color_pref', selected: [], custom: 'a'.repeat(ANSWER_LIMIT) }] };
  assert.deepEqual(formAnswers([COLOR], exact), { answers: { color_pref: ['a'.repeat(ANSWER_LIMIT)] } });
  const bytes = { answers: [{ id: 'color_pref', selected: [], custom: 'é'.repeat(ANSWER_LIMIT / 2) }] };
  assert.deepEqual(formAnswers([COLOR], bytes), { answers: { color_pref: ['é'.repeat(ANSWER_LIMIT / 2)] } });
});

test('an answer of the card that is not an answer of the form cancels the whole request', () => {
  const over = { answers: [{ id: 'color_pref', selected: [], custom: 'é'.repeat(ANSWER_LIMIT / 2 + 1) }] };
  const cases = [
    // Not an answer.
    undefined, null, 'Red', {}, { answers: 'Red' }, { answers: null }, { answers: [{ selected: ['Red'] }] },
    // `answer`: every question or none ("Answer every question or cancel the request"; "unknown question ID").
    { answers: [] },
    { answers: [pick('color_pref', ['Red']).answers[0]] },
    { answers: [pick('choice', ['Small change']).answers[0], pick('nope', ['x']).answers[0]] },
    { answers: [pick('choice', ['Small change']).answers[0], pick('choice', ['Full revision']).answers[0]] },
    // The card skipped one: nothing chosen, nothing typed.
    pick('choice', []),
    { answers: [pick('choice', []).answers[0], pick('color_pref', ['Red']).answers[0]] },
    // A skipped answer with only whitespace typed is still no answer.
    { answers: [pick('color_pref', []).answers[0], { id: 'color_pref', selected: [], custom: '   ' }] },
    // `answer`: "Each question requires exactly one answer".
    pick('color_pref', ['Red', 'Blue']),
    { answers: [{ id: 'color_pref', selected: ['Red'], custom: 'and green' }] },
    // `answer`: "Response contains an option that was not offered": a choice question takes no typed answer.
    pick('color_pref', ['Purple']),
    pick('color', ['Red']),
    { answers: [{ id: 'color', selected: [], custom: 'Purple' }] },
    // Over the form's limit, in bytes.
    over,
  ];
  for (const [index, answer] of cases.entries()) {
    assert.deepEqual(formAnswers([CHOICE, COLOR], answer), CANCELLED, `${index}: ${JSON.stringify(answer)?.slice(0, 70)}`);
  }
  // The same one at a time, so a bad case cannot hide behind a missing question.
  assert.deepEqual(formAnswers([COLOR], pick('color', ['Purple'])), CANCELLED, 'a choice nobody offered');
  assert.deepEqual(formAnswers([COLOR], { answers: [{ id: 'color_pref', selected: [], custom: 'Purple' }] }), { answers: { color_pref: ['Purple'] } }, 'typed is allowed by isOther');
  assert.deepEqual(formAnswers([CHOICE], { answers: [{ id: 'choice', selected: [], custom: 'Whatever' }] }), CANCELLED, 'typed where none is taken');
  // A request the form may not hold is never answered, even if the card somehow named it.
  assert.deepEqual(formAnswers([{ ...CHOICE, id: '__proto__' }], pick('__proto__', ['Small change'])), CANCELLED);
  assert.deepEqual(formAnswers([CHOICE], pick('choice', ['Full revision'])), { answers: { choice: ['Full revision'] } }, 'still a good answer');
});

test('a question that takes several answers keeps its mode: every label offered, then at most one text', () => {
  // `muse.rs` `multi_select_questions_keep_their_mode_and_answer_with_every_label`.
  const fruits = { id: 'which-fruits', header: 'Fruit', question: 'Which fruits?', isOther: true, isSecret: false, multiSelect: true, minSelections: 1, maxSelections: 3,
    options: [{ label: 'Apple', description: '' }, { label: 'Cherry', description: '' }] };
  const several = (selected, custom) => ({ answers: [{ id: 'which-fruits', selected, ...(custom === undefined ? {} : { custom }) }] });
  assert.deepEqual(formAnswers([fruits], several(['Apple', 'Cherry'], 'Kiwi')), { answers: { 'which-fruits': ['Apple', 'Cherry', 'Kiwi'] } });
  assert.deepEqual(formAnswers([fruits], several(['Cherry', 'Apple'])), { answers: { 'which-fruits': ['Cherry', 'Apple'] } }, 'the card\'s order is kept');
  assert.deepEqual(formAnswers([fruits], several([], 'Kiwi')), { answers: { 'which-fruits': ['Kiwi'] } });
  // `muse_user_input`: at least one, as many as allowed ("Choose the requested number of answers"), one typed answer at most.
  assert.deepEqual(formAnswers([fruits], several([])), CANCELLED);
  assert.deepEqual(formAnswers([{ ...fruits, maxSelections: 2 }], several(['Apple', 'Cherry'], 'Kiwi')), CANCELLED);
  assert.deepEqual(formAnswers([{ ...fruits, minSelections: 2 }], several(['Apple'])), CANCELLED);
  assert.deepEqual(formAnswers([{ ...fruits, minSelections: 2 }], several(['Apple'], 'Kiwi')), { answers: { 'which-fruits': ['Apple', 'Kiwi'] } });
  assert.deepEqual(formAnswers([fruits], several(['Apple', 'Pear'])), CANCELLED, 'a label that was not offered is not a choice');
  assert.deepEqual(formAnswers([{ ...fruits, isOther: false }], several(['Apple'], 'Kiwi')), CANCELLED, 'no typed answer where none is taken');
  // Without bounds, any number fits (`as_u64(..) ?? MAX`).
  const { minSelections, maxSelections, ...unbounded } = fruits;
  assert.deepEqual(formAnswers([unbounded], several(['Apple', 'Cherry'], 'Kiwi')), { answers: { 'which-fruits': ['Apple', 'Cherry', 'Kiwi'] } });
});
