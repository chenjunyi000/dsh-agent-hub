import path from 'node:path';

export const trackFiles = 'pandacode_track_files';
export const trackingInstruction = 'Before editing files with a tool, command, or script, call pandacode_track_files with action begin and the exact project-relative paths (both paths for a rename). Wait for its captureId before writing. Then call complete with that ID and only the paths you changed. Do not attribute other tasks’ edits or infer ownership from Git status.';

export function trackingTool(report) {
  return {
    name: trackFiles,
    description: trackingInstruction,
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['begin', 'complete'] },
      paths: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 4096 } },
      captureId: { type: 'string', maxLength: 256 },
    }, required: ['action', 'paths'], additionalProperties: false },
    execute: report,
  };
}

export async function reportFiles(service, context, { action, paths, captureId }) {
  if (!service || !context?.sessionId || !Number.isSafeInteger(context.turn) || !context.cwd) {
    throw new Error('No file tracking is active for this turn.');
  }
  if (!Array.isArray(paths) || paths.length > 200 || paths.some(file => typeof file !== 'string' || !file || file.length > 4096)) {
    throw new Error('Provide up to 200 exact project-relative paths.');
  }
  if (action === 'begin' && paths.length) {
    const result = await service.begin({ ...context, paths });
    return { captureId: result?.captureId ?? result, status: 'started' };
  }
  if (action !== 'complete' || typeof captureId !== 'string' || !captureId) throw new Error('Choose begin or complete and provide its captureId.');
  await service.complete({ ...context, paths, captureId });
  return { captureId, status: 'completed' };
}

export function createTurnTracking(service, context) {
  if (!service || !context.sessionId || !Number.isSafeInteger(context.turn) || !context.cwd) return null;
  const explicit = new Map();
  const native = new Map();
  let closed = false;
  const relative = file => path.relative(context.cwd, path.resolve(context.cwd, file));
  return {
    async report(args) {
      if (closed) throw new Error('This turn has ended.');
      const result = await reportFiles(service, context, args);
      if (args.action === 'begin') explicit.set(result.captureId, new Set(args.paths.map(relative)));
      else explicit.delete(result.captureId);
      return result;
    },
    async observe(event) {
      if (closed || !event?.callId) return;
      if (event.type === 'tool-start') {
        if (native.has(event.callId) || !/^(?:write|edit|write_file|edit_file|writefile|editfile|multiedit)$/i.test(event.name)) return;
        let args;
        try { args = typeof event.input === 'string' ? JSON.parse(event.input) : event.input; } catch { return; }
        const files = ['fileChange', 'file_change'].includes(args?.type) && Array.isArray(args.changes)
          ? args.changes.slice(0, 200).flatMap(change => [change?.path, change?.kind?.move_path ?? change?.kind?.movePath])
          : [args?.file_path ?? args?.filePath ?? args?.path ?? args?.target_file];
        const paths = [...new Set(files.filter(file => typeof file === 'string' && file && !file.includes('\0')).map(relative))]
          .filter(file => file && file !== '..' && !file.startsWith('..' + path.sep) && !path.isAbsolute(file))
          .filter(file => ![...explicit.values()].some(batch => batch.has(file)));
        if (!paths.length || paths.length > 200) return;
        const { captureId } = await reportFiles(service, context, { action: 'begin', paths });
        native.set(event.callId, { captureId, paths });
      } else if (event.type === 'tool-end') {
        const batch = native.get(event.callId);
        if (!batch) return;
        native.delete(event.callId);
        await reportFiles(service, context, { ...batch, action: 'complete', paths: event.isError ? [] : batch.paths });
      }
    },
    close() { closed = true; },
  };
}
