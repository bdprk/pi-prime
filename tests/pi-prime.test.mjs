import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { Type } from 'typebox';

import { piRoot } from './pi-sdk.mjs';
const { discoverAndLoadExtensions } = await import(pathToFileURL(join(piRoot, 'dist/core/extensions/loader.js')));
const { createAgentSession, createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(pathToFileURL(join(piRoot, 'dist/index.js')));
const packageRoot = process.env.PI_PRIME_TEST_PACKAGE || fileURLToPath(new URL('../', import.meta.url));
const { pi } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const entryFile = join(packageRoot, pi.extensions[0]);
const testsDir = fileURLToPath(new URL('.', import.meta.url));

test('Pi shows only the package name in the compact startup extension list', async () => {
  const { InteractiveMode } = await import(pathToFileURL(join(piRoot, 'dist/modes/interactive/interactive-mode.js')));
  const source = { source: 'npm:pi-prime', scope: 'user', baseDir: packageRoot };
  assert.equal(InteractiveMode.prototype.getCompactExtensionLabel(entryFile, source), 'pi-prime');
});

test('fresh Pi sessions use the model-specific tool surface and honor explicit selections', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-prime-fresh-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const gpt = modelRuntime.getModel('openai', 'gpt-4.1'), claude = modelRuntime.getModel('anthropic', 'claude-haiku-4-5');
  for (const model of [gpt, claude]) await modelRuntime.setRuntimeApiKey(model.provider, 'offline');

  async function checkSession(t, model, tools) {
    const settingsManager = SettingsManager.inMemory({});
    const retries = [];
    const loader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, additionalExtensionPaths: [packageRoot],
      extensionFactories: [
        { name: 'codemode', factory: createCodemodeExtension(), builtin: true, replaceable: true },
        { name: 'tool-search', factory: createToolSearchExtension(), builtin: true, replaceable: true },
        pi => {
          pi.on('tool_call', event => {
            if (event.toolName !== 'edit' || !event.input.retry) return;
            retries.push(event.input);
            if (retries.length === 1) return { block: true, reason: 'Rejected for testing' };
          });
        },
        pi => pi.registerTool({ name: 'lookup', label: 'Lookup', description: 'Look up an item.', exposure: 'deferred',
          parameters: Type.Object({}), execute: async () => ({ content: [], details: undefined }) }),
      ],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, tools,
      resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd) });
    t.after(async () => {
      // SDK dispose() invalidates the runner without asking extensions to close their processes.
      try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
      finally { session.dispose(); }
    });
    await session.bindExtensions({});
    const requests = [];
    const codemodeSections = [];
    const script = `
      const cmd = await tools.exec_command({cmd:"echo loaded-helper", yield_time_ms: 10000});
      if (cmd.exit_code !== 0 || cmd.output.trim() !== "loaded-helper") throw Error(JSON.stringify(cmd));
      await tools.write({ path: "probe.txt", content: "before\\nbefore\\ntail" });
      const block = await tools.read({ path: "probe.txt", offset: 2, limit: 1, forEdit: true });
      await tools.edit({ path: "probe.txt", edits: [{ ...block, newText: block.oldText.replace("before", "after") }] });
      text(await tools.read({ path: "probe.txt" }));
      await tools.edit({ path: "probe.txt", edits: [{ oldText: "before", through: "tail", newText: "verified" }] });

      const path = "sections.ini";
      await tools.write({ path, content: "[download]\\ntimeout = 30\\n[login]\\ntimeout = 30\\n" });
      try {
        await tools.edit({ path, edits: [{ oldText: "timeout = 30", newText: "timeout = 60" }] });
      } catch (error) {
        const blocks = error.message.split("\\n").filter(line => line.startsWith('{"atLine":')).map(JSON.parse);
        const login = blocks.find(block => block.oldText.startsWith("[login]\\n"));
        if (!login) throw error;
        await tools.edit({ path, edits: [{ ...login, newText: login.oldText.replace("30", "60") }] });
      }
      const batch = "batch.ini";
      await tools.write({ path: batch, content: "start\\nrepeat\\nrepeat\\n" });
      let id;
      try {
        await tools.edit({ path: batch, edits: [{ oldText: "start", newText: "first" }, { oldText: "repeat", newText: "last" }] });
      } catch (error) {
        id = /"id":"([a-f0-9]+)"/.exec(error.message)?.[1];
        if (!id) throw error;
      }
      try {
        await tools.edit({ path: batch, retry: { id, atLine: 3 } });
        throw Error("Expected the hook to block this retry");
      } catch (error) {
        if (!error.message.includes("Rejected for testing")) throw error;
      }
      if ((await tools.read({ path: batch })) !== "start\\nrepeat\\nrepeat\\n") throw Error("Blocked retry changed the file");
      text(await tools.edit({ path: batch, retry: { id, atLine: 3 } }));`;
    session.agent.streamFunction = (_model, context) => {
      requests.push(getCurrentTools(context.messages));
      codemodeSections.push(context.messages
        .filter(message => message.role === 'system')
        .reduce((acc, message) => (message.sections && 'codemode' in message.sections ? (message.sections.codemode ?? '') : acc), ''));
      const call = model === gpt && !tools && requests.length === 1;
      const stream = createAssistantMessageEventStream();
      const stopReason = call ? 'toolUse' : 'stop';
      stream.push({ type: 'done', reason: stopReason, message: {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 0, stopReason,
        content: call ? [{ type: 'toolCall', id: 'probe', name: 'codemode', arguments: { code: script } }] : [{ type: 'text', text: 'done' }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } });
      return stream;
    };
    await session.prompt('Check the file tools.');
    const declared = new Map(requests[0].map(tool => [tool.name, tool.description]));
    const rules = session.messages.find(m => m.role === 'system')?.sections?.rules ?? '';
    const reviewRules = rules.split('\n').filter(line => line.includes('spawn_agent'));
    assert.equal(reviewRules.length, declared.has('spawn_agent') ? 1 : 0);
    if (reviewRules.length) {
      assert.match(reviewRules[0], /broad code review.*release-readiness.*second opinion/);
      assert.match(reviewRules[0], /prefer spawn_agent.*scope is clear.*before reviewing individual changes/);
    }
    const codemodeSurface = `${codemodeSections[0] ?? ''}\n${declared.get('codemode') ?? ''}`;
    if (tools?.includes('read')) { assert.deepEqual([...declared.keys()], ['read']); return; }
    const codemode = !tools?.includes('-codemode'), only = codemode && model === gpt;
    assert.equal(declared.has('review'), false);
    assert.equal(declared.has('spawn_agent'), !tools?.includes('-spawn_agent'));
    assert.doesNotMatch(codemodeSurface, /\bspawn_agent\b/);
    assert.equal(declared.has('codemode'), codemode);
    assert.equal(session.getActiveToolNames().includes('tool_search'), !tools?.includes('-tool_search'));
    assert.equal(declared.has('tool_search'), !tools?.includes('-tool_search'));
    for (const name of ['read', 'edit', 'write', 'exec_command', 'terminal_io', 'terminal_sessions']) {
      assert.equal(declared.has(name), !only, name);
      if (codemode) assert.equal(new RegExp(`### \`${name}\``).test(codemodeSurface), only, name);
    }
    const editGuidance = only ? codemodeSurface : rules;
    assert.match(editGuidance, /omit atLine[^\n]*unique oldText[^\n]*null if required/);
    if (only) {
      assert.match(codemodeSurface, /atLine/);
      assert.match(codemodeSurface, /forEdit/);
      assert.match(codemodeSurface, /through/);
    } else {
      assert.ok(requests[0].find(tool => tool.name === 'edit').parameters.properties.edits.items.properties.atLine);
      assert.ok(requests[0].find(tool => tool.name === 'edit').parameters.properties.edits.items.properties.through);
      assert.ok(requests[0].find(tool => tool.name === 'edit').parameters.properties.retry.properties.id);
      assert.ok(requests[0].find(tool => tool.name === 'read').parameters.properties.forEdit);
    }
    if (codemode && !only && declared.has('exec_command')) {
      assert.match(declared.get('exec_command'), /Codemode: `tools\.exec_command\(args\)` resolves to/);
    }
    if (only && !tools) {
      assert.equal(requests.length, 2);
      const result = session.messages.find(message => message.role === 'toolResult');
      assert.equal(result.isError, false);
      assert.match(JSON.stringify(result.content), /after/);
      assert.equal(await readFile(join(cwd, 'probe.txt'), 'utf8'), 'verified');
      assert.equal(await readFile(join(cwd, 'sections.ini'), 'utf8'), '[download]\ntimeout = 30\n[login]\ntimeout = 60\n');
      assert.equal(await readFile(join(cwd, 'batch.ini'), 'utf8'), 'first\nrepeat\nlast\n');
      assert.equal(retries.length, 2);
      assert.deepEqual(retries[0].edits, [{ oldText: "start", newText: "first" }, { oldText: "repeat", newText: "last", atLine: 3 }]);
      assert.deepEqual(retries[1], retries[0]);
    }
  }
  for (const [model, tools] of [
    [gpt], [claude], [gpt, ['-codemode']], [gpt, ['-tool_search']],
    [gpt, ['-spawn_agent']], [claude, ['-spawn_agent']], [gpt, ['read']],
  ]) {
    await t.test([model.id, ...(tools ?? ['defaults'])].join(' '), t => checkSession(t, model, tools));
  }
});

async function fileSession(t, configure, tools = ['read', 'edit']) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-prime-delivery-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = 'source.txt', original = 'first\nmiddle\nlast\n';
  await writeFile(join(cwd, path), original);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModel('openai', 'gpt-4.1');
  await modelRuntime.setRuntimeApiKey(model.provider, 'offline');
  const settingsManager = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, additionalExtensionPaths: [packageRoot],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [configure],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, tools,
    resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(cwd) });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  let nextCall;
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream(), call = nextCall;
    nextCall = undefined;
    const reason = call ? 'toolUse' : 'stop';
    stream.push({ type: 'done', reason, message: {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 0, stopReason: reason,
      content: call ? [call] : [{ type: 'text', text: 'done' }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
    return stream;
  };
  const prompt = async (id, name, args) => {
    nextCall = { type: 'toolCall', id, name, arguments: args };
    await session.prompt('Run ' + name);
    return session.messages.find(m => m.role === 'toolResult' && m.toolCallId === id);
  };
  await prompt('direct-read', 'read', { path });
  return { session, ctx: session.extensionRunner.createToolContext('nested', undefined), cwd, path, original, prompt };
}

test('background Code Mode does not mix reads or retry approvals when Pi reuses nested ids', { timeout: 20000 }, async t => {
  const pairs = [['copy.txt', 'hidden.txt'], ['previous1', 'stale.txt'], ['previous2', 'valid.txt'],
    ['left.txt', 'right.txt'], ['held.txt', 'plain.txt']];
  const detached = Promise.withResolvers(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  let pending = 0;
  const holdSecond = () => {
    if (++pending === pairs.length) entered.resolve();
    return release.promise;
  };
  const ids = new Map();
  const { session, ctx, cwd, prompt, original } = await fileSession(t, pi => {
    pi.registerTool({
      name: 'relay', label: 'Relay', description: 'Forward a call to a file tool.',
      parameters: Type.Object({ path: Type.String(), edit: Type.Optional(Type.Boolean()) }),
      async execute(_id, { path, edit }, signal, _update, ctx) {
        const { result, isError } = edit
          ? await ctx.executeTool('edit', { path, edits: [{ oldText: 'middle', newText: 'updated' }] }, { signal })
          : await ctx.executeTool('read', { path }, { signal });
        return { ...result, isError };
      },
    });
    pi.on('tool_call', async ({ toolName, input, toolCallId }) => {
      if (toolName !== 'read' && toolName !== 'edit') return;
      ids.set(input.path, toolCallId);
      if (input.path === 'gate.txt') await detached.promise;
      if (input.path === 'release.txt') release.resolve();
      if (toolName !== 'edit') return;
      if (input.path === 'plain.txt') await holdSecond();
      if (input.path.startsWith('previous')) {
        await entered.promise;
        return { block: true, reason: 'old request denied' };
      }
      if (input.retry) {
        if (input.path === 'stale.txt') delete input.retry;
        await holdSecond();
      }
    });
    pi.on('tool_result', async ({ toolName, input, content, structuredContent }) => {
      if (toolName !== 'read') return;
      if (input.path === 'right.txt') await holdSecond();
      if (['copy.txt', 'left.txt', 'held.txt'].includes(input.path)) {
        await entered.promise;
        return structuredClone({ content, structuredContent });
      }
      if (input.path === 'hidden.txt') {
        await holdSecond();
        return { isError: true, content: [{ type: 'text', text: 'denied' }] };
      }
    });
  }, ['read', 'edit', 'codemode', 'relay']);
  t.after(async () => {
    for (const gate of [detached, entered, release]) gate.resolve();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  });
  for (const file of [...pairs.flat(), 'gate.txt', 'release.txt']) {
    await writeFile(join(cwd, file), file === 'right.txt' ? original.replace('middle', 'different') : original);
  }
  const retry = async path => {
    const fail = await ctx.executeTool('edit', { path, edits: [
      { oldText: 'first', newText: 'before' }, { oldText: 'missing', newText: 'after' },
    ] });
    return { path, retry: { id: /"id":"([a-f0-9]+)"/.exec(fail.result.content[0].text)[1], oldText: 'last' } };
  };
  const stale = await retry('stale.txt'), valid = await retry('valid.txt');
  const changed = 'first\nchanged\nlast\n';
  await writeFile(join(cwd, 'stale.txt'), changed);

  // Keep the first group in hooks until the parent returns its background handle.
  // Pi restarts numbering at /1, including calls nested inside a plugin (/4/1, /5/1).
  const code = [
    '// @options: {"yield_time_ms": 1200}',
    'const old = path => tools.edit({ path, edits: [{ oldText: "first", newText: "x" }] });',
    'const first = Promise.allSettled([tools.read({path:"copy.txt"}), old("previous1"), old("previous2"),',
    '  tools.relay({path:"left.txt"}), tools.relay({path:"held.txt"})]);',
    'await tools.read({path:"gate.txt"});',
    'const second = Promise.allSettled([tools.read({path:"hidden.txt"}), tools.edit(' + JSON.stringify(stale) + '), tools.edit(' + JSON.stringify(valid) + '),',
    '  tools.relay({path:"right.txt"}), tools.relay({path:"plain.txt",edit:true})]);',
    'await first;',
    'await tools.read({path:"release.txt"});',
    'text((await second).map(item => item.status));',
  ].join('\n');
  const response = await prompt('caller', 'codemode', { code });
  const job = /job_id=(cm_\d+)/.exec(response.content[0].text)?.[1];
  assert.ok(job, response.content[0].text);
  detached.resolve();
  await entered.promise;
  const result = await prompt('collect', 'codemode', { code: '// @options: {"job_id":"' + job + '","yield_time_ms":5000}\n// wait' });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  for (const [first, second] of pairs) {
    assert.ok(ids.has(first), first);
    assert.equal(ids.get(first), ids.get(second), second);
  }
  assert.equal(await readFile(join(cwd, 'stale.txt'), 'utf8'), changed);
  assert.equal(await readFile(join(cwd, 'valid.txt'), 'utf8'), 'before\nmiddle\nafter\n');
  assert.equal(await readFile(join(cwd, 'plain.txt'), 'utf8'), 'first\nupdated\nlast\n');
  const replace = path => ctx.executeTool('edit', { path, edits: [{ oldText: 'first', through: 'last', newText: 'short' }] });
  for (const path of ['copy.txt', 'left.txt', 'right.txt', 'held.txt']) assert.equal((await replace(path)).isError, false, path);
  assert.equal((await replace('hidden.txt')).isError, true);
  assert.equal(await readFile(join(cwd, 'hidden.txt'), 'utf8'), original);
});

test('lossless copies of direct and nested read results retain their coverage', async t => {
  const { ctx, cwd, path, original } = await fileSession(t, pi => {
    pi.on('tool_result', ({ toolName, content, structuredContent }) => {
      if (toolName === 'read') return structuredClone({ content, structuredContent });
    });
    pi.on('message_end', ({ message }) => {
      if (message.role === 'toolResult') return { message: structuredClone(message) };
    });
  });
  await writeFile(join(cwd, 'nested.txt'), original);
  assert.equal((await ctx.executeTool('read', { path: 'nested.txt', forEdit: true })).isError, false);
  for (const file of [path, 'nested.txt']) {
    const result = await ctx.executeTool('edit', { path: file, edits: [{ oldText: 'first', through: 'last', newText: 'short' }] });
    assert.equal(result.isError, false, file);
    assert.equal(await readFile(join(cwd, file), 'utf8'), 'short\n');
  }
});

test('direct reads must survive message_end before authorizing a span', async t => {
  for (const policy of ['redact', 'deny', 'allow']) {
    const { session, ctx, cwd, path, original } = await fileSession(t, pi => {
      pi.on('message_end', ({ message }) => {
        if (message.role !== 'toolResult' || message.toolName !== 'read' || policy === 'allow') return;
        return { message: { ...message, ...(policy === 'deny' ? { isError: true } : { content: [{ type: 'text', text: 'REDACTED' }] }) } };
      });
    });
    const result = session.messages.find(m => m.role === 'toolResult');
    if (policy === 'deny') assert.equal(result.isError, true);
    if (policy === 'redact') assert.equal(result.content[0].text, 'REDACTED');
    const edit = await ctx.executeTool('edit', { path, edits: [{ oldText: 'first', through: 'last', newText: 'short' }] });
    assert.equal(edit.isError, policy !== 'allow', policy);
    assert.equal(await readFile(join(cwd, path), 'utf8'), policy === 'allow' ? 'short\n' : original);
  }
});

test('only reads actually delivered by Pi authorize a span, including nested reads', async t => {
  let policy = 'deny';
  const { session, ctx, cwd, path, original } = await fileSession(t, pi => {
    pi.on('tool_result', event => {
      if (event.toolName !== 'read') return;
      if (policy === 'deny') return { isError: true };
      if (policy === 'redact') return { content: [{ type: 'text', text: 'REDACTED' }] };
      if (policy === 'structured') return { structuredContent: { atLine: 1, oldText: 'REDACTED' } };
    });
  });
  assert.equal(session.messages.find(m => m.role === 'toolResult').isError, true);
  const replace = () => ctx.executeTool('edit', { path, edits: [{ oldText: 'first', through: 'last', newText: 'short' }] });
  for (policy of ['deny', 'redact', 'structured']) {
    if (policy !== 'deny') assert.equal((await ctx.executeTool('read', { path, forEdit: true })).isError, false);
    assert.match((await replace()).result.content[0].text, /not fully read/, policy);
    assert.equal(await readFile(join(cwd, path), 'utf8'), original);
  }
  policy = 'allow';
  assert.equal((await ctx.executeTool('read', { path })).isError, false);
  assert.equal((await replace()).isError, false);
  assert.equal(await readFile(join(cwd, path), 'utf8'), 'short\n');
});

test('retry must reach execution with its original id and the entire approved batch', async t => {
  let omit;
  const { ctx, cwd, path, original } = await fileSession(t, pi => {
    pi.on('tool_call', event => {
      if (event.toolName === 'edit' && event.input.retry && omit) delete event.input[omit];
    });
  });
  const fail = await ctx.executeTool('edit', { path, edits: [
    { oldText: 'first', newText: 'before' }, { oldText: 'missing', newText: 'after' },
  ] });
  const id = /"id":"([a-f0-9]+)"/.exec(fail.result.content[0].text)[1];
  const retry = () => ctx.executeTool('edit', { path, retry: { id, oldText: 'last' } });
  for (omit of ['edits', 'retry']) {
    assert.equal((await retry()).isError, true, omit);
    assert.equal(await readFile(join(cwd, path), 'utf8'), original);
  }
  omit = undefined;
  assert.equal((await retry()).isError, false);
  assert.equal(await readFile(join(cwd, path), 'utf8'), 'before\nmiddle\nafter\n');
});

test('pi-prime registers core tools, replaces built-in codemode/tool-search without extra config, and cleans up on reload', async t => {
  const prevRedact = process.env.PI_PRIME_REDACT_TUI;
  delete process.env.PI_PRIME_REDACT_TUI;
  t.after(() => {
    if (prevRedact === undefined) delete process.env.PI_PRIME_REDACT_TUI;
    else process.env.PI_PRIME_REDACT_TUI = prevRedact;
  });
  const loaded = await discoverAndLoadExtensions([entryFile], testsDir, testsDir);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const extension = loaded.extensions[0];
  const terminalTools = ['bash', 'powershell', 'exec_command', 'terminal_io', 'terminal_sessions'];
  assert.deepEqual(
    new Set(extension.tools.keys()),
    new Set(['spawn_agent', 'session_recall', 'tool_search', 'codemode', 'read', 'edit', 'write', ...terminalTools]),
  );
  assert.equal(extension.toolRenderers.length, 2);
  assert.equal(extension.handlers.get('session_before_compact')?.length, 1);

  const cwd = await mkdtemp(join(tmpdir(), 'pi-prime-loader-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'edit.txt');
  await writeFile(path, 'Ａ it’s  \r\n');
  const edit = extension.tools.get('edit').definition;
  await assert.rejects(edit.execute('near-match', { path, edits: [{ oldText: 'A', newText: 'wrong' }] },
    undefined, undefined, { cwd }), /exact|match/i);
  await edit.execute('edit-loader-test', {
    path, edits: [{ oldText: 'it’s', newText: 'updated' }],
  }, undefined, undefined, { cwd });
  assert.equal(await readFile(path, 'utf8'), 'Ａ updated  \r\n');
  assert.deepEqual([...extension.commands.keys()], ['terminal']);

  // Verify zero-config replacement of Pi's built-in replaceable codemode and tool-search extensions.
  const defaultSettings = SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false } });
  const defaultLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager: defaultSettings,
    additionalExtensionPaths: [packageRoot],
    extensionFactories: [
      { name: 'codemode', factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: 'tool-search', factory: createToolSearchExtension(), builtin: true, replaceable: true },
    ],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await defaultLoader.reload();
  const defaultExt = defaultLoader.getExtensions();
  assert.deepEqual(defaultExt.errors, []);
  assert.equal(defaultExt.extensions.flatMap(ext => [...ext.tools.keys()]).filter(name => name === 'codemode').length, 1);
  assert.equal(defaultExt.extensions.flatMap(ext => [...ext.tools.keys()]).filter(name => name === 'tool_search').length, 1);

  // Disabling the replaced built-ins silences Pi's informational startup notices as well.
  const quietSettings = SettingsManager.inMemory({
    extensions: ['-builtin:codemode', '-builtin:tool-search'],
    cacheWarming: 'off', compaction: { enabled: false },
  });
  const quietLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager: quietSettings,
    additionalExtensionPaths: [packageRoot],
    extensionFactories: [
      { name: 'codemode', factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: 'tool-search', factory: createToolSearchExtension(), builtin: true, replaceable: true },
    ],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await quietLoader.reload();
  const quietExt = quietLoader.getExtensions();
  assert.deepEqual(quietExt.errors, []);
  assert.deepEqual(quietExt.warnings, []);
  assert.equal(quietExt.extensions.flatMap(ext => [...ext.tools.keys()]).filter(name => name === 'codemode').length, 1);
  assert.equal(quietExt.extensions.flatMap(ext => [...ext.tools.keys()]).filter(name => name === 'tool_search').length, 1);

  const receipt = 'Exit 1\n{"ok":true}\nFATAL';
  let payload = { model: 'google/gemini-4-flash', messages: [{ role: 'tool', content: receipt }] };
  for (const handler of extension.handlers.get('before_provider_request') ?? []) {
    payload = (await handler({ payload }, { hasUI: false, model: { provider: 'openrouter', api: 'openai-completions' } })) ?? payload;
  }
  assert.equal(JSON.parse(payload.messages[0].content).output, receipt);

  loaded.runtime.getAllTools = () => [...extension.tools.values()].map(tool => tool.definition);
  loaded.runtime.getSettings = () => ({});
  let activeTools = ['codemode', 'tool_search'];
  loaded.runtime.getActiveTools = () => activeTools;
  loaded.runtime.setActiveTools = names => { activeTools = names; };
  const entries = [], notices = [], statuses = new Map();
  loaded.runtime.appendEntry = (customType, data) => entries.push({ type: 'custom', customType, data });
  const mockSessionManager = {
    getEntries: () => entries,
    getBranch: () => entries,
    getSessionId: () => 'test-session',
    buildSessionProjection: () => ({ messages: [] }),
  };
  const systemPromptOptions = { promptGuidelines: [], sections: {} };
  for (const handler of extension.handlers.get('before_agent_start') ?? []) {
    await handler({ systemPromptOptions }, { sessionManager: mockSessionManager });
  }
  assert.ok(!systemPromptOptions.promptGuidelines.some(rule => rule.includes('session_recall')));
  assert.match(systemPromptOptions.sections.execution_resources, /CPU/i);
  assert.match(systemPromptOptions.sections.execution_resources, /memory/i);
  assert.match(systemPromptOptions.sections.docs, /[/\\]README\.md\b/);

  let now = 0;
  const timers = new Set();
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', callback => {
    const timer = { callback, unref() {} };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
  const originalEditor = () => {};
  let editor = originalEditor;
  const ctx = {
    mode: 'tui', hasUI: true,
    sessionManager: mockSessionManager,
    ui: {
      getEditorComponent: () => editor,
      setEditorComponent: factory => { editor = factory; },
      notify: text => notices.push(text),
      setStatus: (key, text) => statuses.set(key, text),
      theme: { fg: (_color, text) => text, bold: text => text },
    },
  };
  const emit = async (name, event = {}) => {
    for (const handler of extension.handlers.get(name) ?? []) await handler(event, ctx);
  };
  t.after(() => emit('session_shutdown'));
  await emit('session_start');
  assert.notEqual(editor, originalEditor);
  assert.deepEqual(notices, []);
  assert.equal(timers.size, 0);

  const message = {
    role: 'assistant', provider: 'openai', api: 'openai-responses', model: 'gpt-6.1-sol',
    content: [{ type: 'text', text: 'abcdabcd' }], usage: { output: 100, reasoning: 0 }, stopReason: 'stop',
  };
  await emit('agent_start');
  await emit('turn_start');
  now = 1000;
  await emit('before_provider_request');
  assert.equal(timers.size, 1);
  await emit('message_start', { message });
  await emit('message_update', { message, assistantMessageEvent: { type: 'text_delta', delta: 'abcd' } });
  now = 1500;
  for (const timer of timers) timer.callback();
  assert.match(statuses.get('tps'), /≈2\.0 tok\/s/);
  now = 2000;
  await emit('message_update', { message, assistantMessageEvent: { type: 'text_delta', delta: 'abcd' } });
  now = 3000;
  await emit('message_end', { message });
  await emit('agent_end');
  assert.match(statuses.get('tps'), /≈2\.0 tok\/s avg · ≈2 tok · 2\.0s total/);
  assert.equal(timers.size, 0);
  assert.deepEqual(notices, []);
  assert.deepEqual(entries, []);

  await emit('agent_start');
  await emit('turn_start');
  assert.equal(timers.size, 1);
  await emit('session_shutdown');
  assert.equal(editor, originalEditor);
  assert.equal(statuses.get('tps'), undefined);
  assert.equal(timers.size, 0);
  await emit('session_start');
  assert.deepEqual(notices, []);
  assert.equal(entries.length, 0);
});
