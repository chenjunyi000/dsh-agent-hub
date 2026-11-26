// The agent-hub permission gate for Pi and Oh My Pi.
//
// Pi and omp run with their own approval prompting switched off (omp is
// started `--approval-mode yolo`); this extension is the only gate. It is the
// plugin's port of PandaCode's `providers/pi-extension.mjs`.
//
// The mode arrives in DSH_AGENT_HUB_PI_BRIDGE as JSON. The variable is deleted
// at once: the commands Pi runs inherit this environment.
const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const EDIT_TOOLS = new Set(['edit', 'write']);

export default async function (pi) {
  let config = {};
  try {
    config = JSON.parse(process.env.DSH_AGENT_HUB_PI_BRIDGE ?? '{}');
  } catch {
    config = {};
  }
  delete process.env.DSH_AGENT_HUB_PI_BRIDGE;
  const mode = typeof config.mode === 'string' ? config.mode : 'default';
  const names = new Set();
  async function request(method, params, signal = AbortSignal.timeout(360_000)) {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: config.authorization },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal,
    });
    if (!response.ok) throw new Error('Agent Hub tools connection failed.');
    const reply = await response.json();
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }

  if (config.url) {
    let tools = [];
    try {
      ({ tools } = await request('tools/list', {}, AbortSignal.timeout(15_000)));
    } catch (error) {
      if (config.required) throw error;
    }
    for (const tool of tools) {
      names.add(tool.name);
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        loadMode: 'essential',
        description: tool.description,
        parameters: tool.inputSchema,
        async execute(_id, args, signal) {
          const result = await request('tools/call', { name: tool.name, arguments: args }, signal);
          if (result.isError) {
            throw new Error(result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n'));
          }
          return result;
        },
      });
    }
  }

  pi.on('session_start', (_event, ctx) => ctx.ui.setStatus('agent-hub-bridge', 'ready'));
  pi.on('tool_call', async (event, ctx) => {
    if (READ_ONLY_TOOLS.has(event.toolName)) return;
    // The per-turn host itself filters the catalog and checks every call.
    if (names.has(event.toolName)) return;
    if (mode === 'plan') return { block: true, reason: 'This tool is unavailable in Plan mode.' };
    if (mode === 'full') return;
    if (mode === 'auto' && EDIT_TOOLS.has(event.toolName)) return;
    try {
      if (await ctx.ui.confirm(`Allow ${event.toolName}?`, JSON.stringify(event.input).slice(0, 4000))) return;
    } catch {
      // No dialog could be shown: the call is declined, as below.
    }
    return { block: true, reason: 'Declined by the user.' };
  });
}
