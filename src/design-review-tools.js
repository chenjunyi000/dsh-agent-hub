import { DESIGN_DIRECTORY } from './design-review.js';

export const designReviewReadTools = Object.freeze(['pandacode_design_list', 'pandacode_design_comments']);
export const designReviewToolNames = Object.freeze([...designReviewReadTools, 'pandacode_design_write', 'pandacode_design_resolve']);

export function registerDesignReviewTools(ctx, registry, service) {
  const [list, comments, write, resolve] = designReviewToolNames;
  const tools = [
    [list, 'List HTML artboards and count open design comments in this project.', {}, [], async cwd => {
      const { artboards, comments } = await service.list(cwd);
      return { folder: DESIGN_DIRECTORY, artboards, openComments: comments.filter(row => row.status === 'open').length };
    }],
    [comments, 'Read project design feedback. The default status is open.',
      { status: { type: 'string', enum: ['open', 'resolved', 'all'] } }, [], async (cwd, args) => {
        const status = args.status ?? 'open';
        if (!['open', 'resolved', 'all'].includes(status)) throw new Error('Invalid comment status.');
        const { comments } = await service.list(cwd);
        return { comments: comments.filter(row => status === 'all' || row.status === status) };
      }],
    [write, 'Create or replace a project artboard with up to 128 KiB of self-contained UTF-8 HTML.',
      { name: { type: 'string' }, html: { type: 'string' } }, ['name', 'html'],
      async (cwd, args) => ({ saved: await service.write(cwd, args.name, args.html) })],
    [resolve, 'Mark a project design comment resolved after addressing it, with an optional note.',
      { id: { type: 'string' }, note: { type: 'string' } }, ['id'],
      async (cwd, args) => ({ resolved: await service.resolve(cwd, args.id, args.note) })],
  ];
  for (const [name, description, properties, required, run] of tools) {
    const definition = {
      name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
      ...(designReviewReadTools.includes(name) ? { annotations: { readOnlyHint: true } } : {}),
      async execute(args, exec) {
        const session = (exec?.reviewAgent ?? exec?.agent)?.session;
        const cwd = session?.header?.cwd;
        if (!session?.id || !cwd || ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id: session.id }) === false) {
          throw new Error('Open a project conversation before using design review tools.');
        }
        if (!designReviewReadTools.includes(name)) {
          const mode = ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode;
          if (mode !== 'workspace-write' && mode !== 'danger-full-access') {
            throw new Error('Updating a design review requires a writable conversation.');
          }
        }
        exec?.signal?.throwIfAborted();
        if (Object.keys(args ?? {}).some(key => !Object.hasOwn(properties, key))
          || required.some(key => typeof args?.[key] !== 'string')) throw new Error('Invalid design tool arguments.');
        return JSON.stringify(await run(cwd, args ?? {}));
      },
    };
    registry.set(name, definition);
    ctx.tools.register({ ...definition,
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    });
  }
}
