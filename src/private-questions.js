import { randomUUID } from 'node:crypto';
import { cardQuestions, formAnswers } from './host-questions.js';

/** A private form belongs to the process that is awaiting its answer. */
export function createPrivateQuestions() {
  const pending = new Map();
  const cancel = () => ({ answers: {} });

  return {
    ask(sessionId, questions, signal) {
      const items = cardQuestions(questions, { privateForm: true });
      if (!items || signal?.aborted) return Promise.resolve(cancel());
      const id = randomUUID();
      return new Promise((resolve) => {
        function settle(answer) {
          pending.delete(id);
          signal?.removeEventListener('abort', abort);
          resolve(answer);
        }
        const abort = () => settle(cancel());
        pending.set(id, { id, sessionId, items, questions, settle });
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
    next(sessionId) {
      const entry = [...pending.values()].find((request) => request.sessionId === sessionId);
      return entry ? { id: entry.id, items: entry.items } : null;
    },
    reply(sessionId, id, response, cancelled) {
      const entry = pending.get(id);
      if (!entry || entry.sessionId !== sessionId) return { ok: false, expired: true };
      const answer = cancelled === true ? cancel() : formAnswers(entry.questions, { answers: response });
      if (cancelled !== true && Object.keys(answer.answers).length === 0) return { ok: false, expired: false };
      entry.settle(answer);
      return { ok: true };
    },
    clear(sessionId) {
      for (const entry of pending.values()) {
        if (sessionId === undefined || entry.sessionId === sessionId) entry.settle(cancel());
      }
    },
  };
}
