/**
 * A harness CLI's question on DSH's question card.
 *
 * The question form is the reference's (`providers/host_inputs.rs` `questions`):
 * one to three of `{ id, header, question, isOther, isSecret, options }`,
 * answered all together (`{ answers: { <id>: [<one text>] } }`) or cancelled
 * (`{ answers: {} }`). Codex's `item/tool/requestUserInput` and Muse's
 * `userInput/request` both arrive in it, each driver having checked its own
 * protocol (`codex-appserver-driver.js`, `muse-driver.js`). A Muse question
 * may pick several answers: it carries `multiSelect` with `minSelections` and
 * `maxSelections`, and takes `[<labels>, <one typed answer>]` (`muse.rs`
 * `muse_user_input`).
 *
 * The card DSH shows is `ctx.userQuestions.ask({ questions, agent, signal })`
 * (`@deepseek-ai/dsh-user-questions`): a question there is
 * `{ id, question, detail?, header?, options?, multiSelect? }`, the answer is
 * `{ answers: [{ id, selected: string[], custom? }] }`, and a card the user
 * dismisses throws (`ASK_CANCELLED`), as does a host nobody can answer on
 * (`NO_PROVIDER`) or a turn that is already gone (`ASK_ABORTED`).
 *
 * The native card differs from the form in several ways:
 *
 *  - private fields (`isSecret`) use a separate ephemeral form, as the card
 *    has no masked input or private answer transport;
 *  - questions with explicit selection counts the card cannot enforce use
 *    the same separate form, with the allowed counts shown before submission;
 *  - it offers a free-text answer beside the choices: a text for a question
 *    that takes none (`isOther` false) cannot be sent, and cancels;
 *  - a question may be skipped there: the form takes every answer or none
 *    (`answer`: "Answer every question or cancel the request"), so a skipped
 *    question cancels the request too.
 *
 * Cancelling is what the reference sends when its window dismisses a question
 * (`host_tools.rs` `user_input` with `{ answers: {} }`): the CLI goes on
 * without an answer, which is what a cancelled request means to it.
 */

/** `host_inputs.rs` `TEXT_LIMIT`: the bytes one answer may take. */
export const ANSWER_LIMIT = 4096;
/** `host_inputs.rs` `questions`: one to three questions in one request. */
const QUESTION_LIMIT = 3;
/** `host_inputs.rs` `key`: the ids a request may not use. */
const UNSAFE_IDS = new Set(['__proto__', 'prototype', 'constructor']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const choicesOf = (question) => (Array.isArray(question.options) ? question.options : []);

/** A whole number the form takes for a bound: the default for anything else. */
const countOf = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback);

/** DSH's native card has no way to enforce CLI-defined selection counts. */
export function needsLocalQuestionForm(questions) {
  return Array.isArray(questions) && questions.some((question) => {
    if (question?.isSecret === true) return true;
    if (question?.multiSelect !== true) return false;
    const choices = choicesOf(question);
    const available = choices.length + Number(question.isOther === true || choices.length === 0);
    return countOf(question.minSelections, 1) > 1 || countOf(question.maxSelections, available) < available;
  });
}

/**
 * The texts the form takes for one question the card answered, or null when it
 * does not fit the question.
 *
 * One question, one answer: a choice that was offered, or a text the question
 * takes (`isOther`, or no choices at all). Several for a `multiSelect` one:
 * every choice offered, then at most one text, as many as it asks for.
 */
function answerOf(question, item) {
  const selected = Array.isArray(item.selected) ? item.selected : [];
  const custom = typeof item.custom === 'string' ? item.custom.trim() : '';
  const choices = question.isSecret === true ? [] : choicesOf(question);
  const offered = (label) => choices.some((option) => option?.label === label);
  const takesText = question.isOther === true || choices.length === 0;
  let values;
  if (question.multiSelect === true) {
    if (!selected.every(offered) || (custom.length > 0 && !takesText)) return null;
    values = [...selected, ...(custom.length > 0 ? [custom] : [])];
    if (new Set(values).size !== values.length) return null;
    // `muse.rs` `muse_user_input`: at least one, and as many as the question allows.
    if (values.length < countOf(question.minSelections, 1) || values.length > countOf(question.maxSelections, Number.MAX_SAFE_INTEGER)) return null;
  } else {
    // The card sends a typed answer with nothing selected, and never both.
    if (selected.length === 1 && custom.length === 0 && offered(selected[0])) values = [selected[0]];
    else if (selected.length === 0 && custom.length > 0 && takesText) values = [custom];
    else return null;
  }
  return values.every((value) => value.length > 0 && Buffer.byteLength(value, 'utf8') <= ANSWER_LIMIT) ? values : null;
}

/**
 * cardQuestions(questions) -> the card's questions, or null
 *
 * The form's questions as the card takes them. Null when the card cannot show
 * them: no request, too many, a repeated or unusable id, a choice without a
 * label, or a private question.
 */
export function cardQuestions(questions, { privateForm = false } = {}) {
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > QUESTION_LIMIT) return null;
  const ids = new Set();
  const items = [];
  for (const question of questions) {
    if (!isRecord(question) || typeof question.id !== 'string' || typeof question.question !== 'string') return null;
    const { id } = question;
    if (id.length === 0 || question.question.length === 0 || ids.has(id) || UNSAFE_IDS.has(id)) return null;
    // The card has no masked input. The private form suppresses choices on that field.
    if (question.isSecret === true && !privateForm) return null;
    const choices = question.isSecret === true ? [] : choicesOf(question);
    if (choices.some((option) => !isRecord(option) || typeof option.label !== 'string' || option.label.length === 0)) return null;
    ids.add(id);
    items.push({
      id,
      question: question.question,
      ...(typeof question.header === 'string' && question.header.length > 0 ? { header: question.header } : {}),
      // No choices is a question answered in the user's own words.
      ...(choices.length > 0
        ? {
          options: choices.map((option) => ({
            label: option.label,
            ...(typeof option.description === 'string' && option.description.length > 0 ? { description: option.description } : {}),
          })),
        }
        : {}),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
      ...(privateForm ? { isOther: question.isOther === true, isSecret: question.isSecret === true,
        ...(question.multiSelect === true ? {
          minSelections: countOf(question.minSelections, 1),
          maxSelections: countOf(question.maxSelections, choices.length + Number(question.isOther === true || choices.length === 0)),
        } : {}),
      } : {}),
    });
  }
  return items;
}

/**
 * formAnswers(questions, answer) -> the form's response
 *
 * `{ answers: { <id>: [<text>, …] } }` for an answer the card gave in full;
 * `{ answers: {} }`, the cancel, for anything else: a question left unanswered
 * or missing, a choice that was not offered, a text where none is taken, a
 * number of answers the question does not take, or one over the form's limit.
 */
export function formAnswers(questions, answer) {
  const cancelled = { answers: {} };
  if (!Array.isArray(questions) || !isRecord(answer) || !Array.isArray(answer.answers)) return cancelled;
  const given = new Map();
  for (const item of answer.answers) {
    if (!isRecord(item) || typeof item.id !== 'string' || given.has(item.id)) return cancelled;
    given.set(item.id, item);
  }
  if (given.size !== questions.length) return cancelled;
  const output = {};
  for (const question of questions) {
    if (!isRecord(question) || typeof question.id !== 'string' || UNSAFE_IDS.has(question.id)) return cancelled;
    // Skipped on the card: nothing chosen and nothing typed.
    const item = given.get(question.id);
    const values = item ? answerOf(question, item) : null;
    if (!values) return cancelled;
    output[question.id] = values;
  }
  return { answers: output };
}

export default { ANSWER_LIMIT, cardQuestions, formAnswers };
