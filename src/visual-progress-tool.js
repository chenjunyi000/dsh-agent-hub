export const progressSnapshotTool = 'pandacode_progress_snapshot';
export const progressMcpServer = 'agent-hub-progress';
export const progressSnapshotInstruction = `For graphical interface work, publish at most one progress snapshot per meaningful visual iteration with ${progressSnapshotTool}. Capture only the app's own page or window, save it under .pandacode/progress-shots/, and give a short title and annotations. The tool copies the screenshot, so you can remove the temporary file after it succeeds. Before the UI exists, you may publish a passive SVG sketch. Skip this for other work or if the app itself cannot be captured.`;

const unit = { type: 'number', minimum: 0, maximum: 1 };

export function registerVisualProgressTool(ctx, registry, service) {
  const definition = {
    name: progressSnapshotTool,
    description: 'Publish one visual progress version to this conversation. Provide a project-relative screenshot (image) or a self-contained SVG sketch (svg), plus concise annotation coordinates from 0 to 1.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['title'],
      properties: {
        title: { type: 'string', maxLength: 120 },
        note: { type: 'string', maxLength: 1000 },
        image: { type: 'string', maxLength: 4096 },
        svg: { type: 'string', description: 'A passive SVG sketch up to 64 KiB, with no external assets.' },
        annotations: {
          type: 'array', maxItems: 24,
          items: {
            type: 'object', additionalProperties: false, required: ['type', 'x', 'y'],
            properties: {
              type: { type: 'string', enum: ['box', 'circle', 'arrow', 'pin', 'highlight'] },
              x: unit, y: unit, w: unit, h: unit, x2: unit, y2: unit,
              label: { type: 'string', maxLength: 160 },
              tone: { type: 'string', enum: ['accent', 'info', 'success', 'warning', 'danger'] },
            },
          },
        },
      },
    },
    async execute(args, exec) {
      const session = (exec?.reviewAgent ?? exec?.agent)?.session;
      const id = session?.id;
      const cwd = session?.header?.cwd;
      if (!id || !cwd || ctx.get?.('remoteAccess')?.allows?.({ kind: 'session', id }) === false) {
        throw new Error('Open a project conversation before publishing a progress snapshot.');
      }
      const mode = ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode;
      if (mode === 'read-only') throw new Error('Publishing a progress snapshot requires a writable conversation.');
      const saved = await service.publish(id, cwd, args, { signal: exec?.signal });
      return JSON.stringify({ iteration: saved.iteration, saved });
    },
  };
  registry.set(definition.name, definition);
  ctx.tools.register({ ...definition,
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
  });
}
