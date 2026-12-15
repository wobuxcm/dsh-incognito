#!/usr/bin/env node
/**
 * Idempotent patcher for the AgentMemory DSH integration.
 *
 * The integration (`@agentmemory/agentmemory`, `dist/integrations/dsh.mjs`)
 * always reports a session to the daemon. Incognito mode needs four places
 * where it first consults the shared switch state written by this bundle.
 *
 * Usage:
 *   node scripts/patch-agentmemory.mjs              apply (backs up first)
 *   node scripts/patch-agentmemory.mjs --check      report guard state only
 *   node scripts/patch-agentmemory.mjs --restore    restore the backup
 *   node scripts/patch-agentmemory.mjs --file PATH  target another copy
 *   node scripts/patch-agentmemory.mjs --help       show usage and exit
 */

import { execFileSync } from 'node:child_process'
import { copyFile, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const MARK = '[dsh-incognito]'

const TARGETS = [
  process.env.AGENTMEMORY_HOOK?.trim(),
  ...(process.env.APPDATA?.trim()
    ? [join(process.env.APPDATA.trim(), 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')]
    : []),
  ...(process.env.PNPM_HOME?.trim()
    ? [join(process.env.PNPM_HOME.trim(), 'global', '5', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')]
    : []),
  ...(process.env.NVM_SYMLINK?.trim()
    ? [join(process.env.NVM_SYMLINK.trim(), 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')]
    : []),
  ...(process.env.NVM_BIN?.trim()
    ? [join(process.env.NVM_BIN.trim(), '..', 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')]
    : []),
  ...(process.env.npm_config_prefix?.trim()
    ? [
        join(process.env.npm_config_prefix.trim(), 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
        join(process.env.npm_config_prefix.trim(), 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
      ]
    : []),
  join(homedir(), '.npm-global', 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  '/usr/local/lib/node_modules/@agentmemory/agentmemory/dist/integrations/dsh.mjs',
  '/opt/homebrew/lib/node_modules/@agentmemory/agentmemory/dist/integrations/dsh.mjs',
].filter(Boolean)

const LEGACY_INLINE_AUTO_LINE =
  '\t\t\tif (globalThis.__DSH_INCOGNITO__?.autoEnable === true && session?.id && globalThis.__DSH_INCOGNITO__.map instanceof Map && !globalThis.__DSH_INCOGNITO__.map.has(session.id)) { const dm = globalThis.__DSH_INCOGNITO__.defaultMode; globalThis.__DSH_INCOGNITO__.map.set(session.id, { injectMemory: Boolean(dm?.injectMemory), writeMemory: Boolean(dm?.writeMemory), burnAfterRead: dm?.burnAfterRead !== false, since: Date.now() }); }\n'

const LEGACY_EAGER_SESSION_START = [
  `\t\t\t// ${MARK} A memory-write-off session never registers on the daemon.`,
  '\t\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-start");',
  '\t\t\tif (incognitoOf(session.id)?.writeMemory !== false) enqueue(current, async () => {',
  '\t\t\t\tcurrent.context = safe((await post("/session/start", {',
  '\t\t\t\t\tsessionId: session.id,',
  '\t\t\t\t\tcwd,',
  '\t\t\t\t\tproject: current.project,',
  '\t\t\t\t\tagentId: "dsh"',
  '\t\t\t\t})).body.context);',
  '\t\t\t});',
  '\t\t\tcurrent.ready = current.tail;',
  '',
].join('\n')

const LEGACY_LAZY_SESSION_START = [
  `\t\t\t// ${MARK} Defer /session/start until the first non-incognito observation or step.`,
  '\t\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-start");',
  '\t\t\tcurrent.started = false;',
  '\t\t\tcurrent.ensureStarted = () => {',
  '\t\t\t\tif (current.started || current.closing || incognitoOf(session.id)?.writeMemory === false) return;',
  '\t\t\t\tcurrent.started = true;',
  '\t\t\t\tenqueue(current, async () => {',
  '\t\t\t\t\tcurrent.context = safe((await post("/session/start", {',
  '\t\t\t\t\t\tsessionId: session.id,',
  '\t\t\t\t\t\tcwd,',
  '\t\t\t\t\t\tproject: current.project,',
  '\t\t\t\t\t\tagentId: "dsh"',
  '\t\t\t\t\t})).body.context);',
  '\t\t\t\t});',
  '\t\t\t\tcurrent.ready = current.tail;',
  '\t\t\t};',
  '',
].join('\n')

const LAZY_SESSION_START = [
  `\t\t\t// ${MARK} Defer /session/start until the first non-incognito observation or step (queue-checked).`,
  '\t\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-start");',
  '\t\t\tcurrent.started = false;',
  '\t\t\tcurrent.ensureStarted = () => {',
  '\t\t\t\tif (current.started || current.closing || incognitoOf(session.id)?.writeMemory === false) return;',
  '\t\t\t\tcurrent.started = true;',
  '\t\t\t\tenqueue(current, async () => {',
  '\t\t\t\t\tif (incognitoOf(session.id)?.writeMemory === false) { current.started = false; return; }',
  '\t\t\t\t\tcurrent.context = safe((await post("/session/start", {',
  '\t\t\t\t\t\tsessionId: session.id,',
  '\t\t\t\t\t\tcwd,',
  '\t\t\t\t\t\tproject: current.project,',
  '\t\t\t\t\t\tagentId: "dsh"',
  '\t\t\t\t\t})).body.context);',
  '\t\t\t\t});',
  '\t\t\t\tcurrent.ready = current.tail;',
  '\t\t\t};',
  '',
].join('\n')

const LEGACY_OBSERVES = [
  [
    '\tfunction observe(session, state, event, hookType, data) {',
    `\t\t// ${MARK} Memory-write-off sessions report nothing, before any spool write (lazy start).`,
    '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("observe");',
    '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
    '\t\tstate.ensureStarted?.();',
    '',
  ].join('\n'),
  [
    '\tfunction observe(session, state, event, hookType, data) {',
    `\t\t// ${MARK} Memory-write-off sessions report nothing, before any spool write.`,
    '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("observe");',
    '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
    '',
  ].join('\n'),
  [
    '\tfunction observe(session, state, event, hookType, data) {',
    `\t\t// ${MARK} Memory-write-off sessions report nothing, before any spool write.`,
    '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
    '',
  ].join('\n'),
]

const NEW_OBSERVE = [
  '\tfunction observe(session, state, event, hookType, data) {',
  `\t\t// ${MARK} Memory-write-off sessions report nothing, before any spool write (lazy start, queue-checked).`,
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("observe");',
  '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
  '\t\tstate.ensureStarted?.();',
  '',
].join('\n')

const OBSERVE_ENQUEUE_UNPATCHED = [
  '\t\tenqueue(state, async () => {',
  '\t\t\tif (await deliver(body) === "retry") appendSpool(url, eventId, body, "unreachable");',
  '\t\t});',
  '',
].join('\n')

const OBSERVE_ENQUEUE_PATCHED = [
  '\t\tenqueue(state, async () => {',
  '\t\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
  '\t\t\tconst outcome = await deliver(body);',
  '\t\t\tif (outcome === "retry" && incognitoOf(session.id)?.writeMemory !== false) appendSpool(url, eventId, body, "unreachable");',
  '\t\t});',
  '',
].join('\n')

const LEGACY_SESSION_ENDS = [
  [
    `\t\t// ${MARK} A memory-write-off or never-started session never reports its end.`,
    '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-end");',
    '\t\tif (state.started && incognitoOf(id)?.writeMemory !== false) enqueue(state, () => post("/session/end", { sessionId: id }));',
    '',
  ].join('\n'),
  [
    `\t\t// ${MARK} A memory-write-off session never reports its end.`,
    '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-end");',
    '\t\tif (incognitoOf(id)?.writeMemory !== false) enqueue(state, () => post("/session/end", { sessionId: id }));',
    '',
  ].join('\n'),
  [
    `\t\t// ${MARK} A memory-write-off session never reports its end.`,
    '\t\tif (incognitoOf(id)?.writeMemory !== false) enqueue(state, () => post("/session/end", { sessionId: id }));',
    '',
  ].join('\n'),
]

const LEGACY_EAGER_SESSION_STARTS = [
  LEGACY_LAZY_SESSION_START,
  LEGACY_EAGER_SESSION_START,
  [
    `\t\t\t// ${MARK} A memory-write-off session never registers on the daemon.`,
    '\t\t\tif (incognitoOf(session.id)?.writeMemory !== false) enqueue(current, async () => {',
    '\t\t\t\tcurrent.context = safe((await post("/session/start", {',
    '\t\t\t\t\tsessionId: session.id,',
    '\t\t\t\t\tcwd,',
    '\t\t\t\t\tproject: current.project,',
    '\t\t\t\t\tagentId: "dsh"',
    '\t\t\t\t})).body.context);',
    '\t\t\t});',
    '\t\t\tcurrent.ready = current.tail;',
    '',
  ].join('\n'),
]

const NEW_SESSION_END = [
  `\t\t// ${MARK} Report /session/end whenever this session actually started on the daemon (queue-checked).`,
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-end");',
  '\t\tenqueue(state, () => { if (state.started) return post("/session/end", { sessionId: id }); });',
  '',
].join('\n')

const LEGACY_PRE_STEP_AWAIT = '\t\tawait state.ready;\n'

const NEW_PRE_STEP_AWAIT = [
  `\t\t// ${MARK} Trigger lazy /session/start on first non-incognito agent step.`,
  '\t\tif (incognitoOf(agent?.session?.id)?.writeMemory !== false) state.ensureStarted?.();',
  '\t\tawait state.ready;',
  '',
].join('\n')

const NEW_HELPER_BODY = [
  `\t// ${MARK} Shared per-session switch state (burned-aware), written by the dsh-incognito bundle.`,
  '\tconst incognitoOf = (id) => {',
  '\t\ttry {',
  '\t\t\tconst shared = globalThis.__DSH_INCOGNITO__;',
  '\t\t\tif (!shared || !id) return undefined;',
  '\t\t\tif (shared.burned instanceof Set && shared.burned.has(id)) {',
  '\t\t\t\treturn { injectMemory: false, writeMemory: false, burnAfterRead: true };',
  '\t\t\t}',
  '\t\t\tconst map = shared.map instanceof Map ? shared.map : undefined;',
  '\t\t\tconst entry = map ? map.get(id) : undefined;',
  '\t\t\treturn entry && typeof entry === "object" ? entry : undefined;',
  '\t\t} catch {',
  '\t\t\treturn undefined;',
  '\t\t}',
  '\t};',
  '',
].join('\n')

const LEGACY_HELPER_RE = /\t\/\/ \[dsh-incognito\] Shared per-session switch state,[^\n]*\n\tconst incognitoOf = \(id\) => \{\n[\s\S]*?\n\t\};\n|\t\/\/ \[dsh-incognito\] Shared per-session switch state,[^\n]*\n\tconst incognitoOf = [^\n]*;\n/u

const LEGACY_PRE_STEPS = [
  [
    `\t\t// ${MARK} Memory-in-off sessions receive no saved-memory context.`,
    '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("pre-step");',
    '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return next();',
    '\t\tconst decision = await next();',
    '',
  ].join('\n'),
  [
    `\t\t// ${MARK} Memory-in-off sessions receive no saved-memory context.`,
    '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return next();',
    '\t\tconst decision = await next();',
    '',
  ].join('\n'),
]

const NEW_PRE_STEP = [
  `\t\t// ${MARK} Memory-in-off sessions receive no saved-memory context (post-await checked).`,
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("pre-step");',
  '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return next();',
  '\t\tconst decision = await next();',
  '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return decision;',
  '',
].join('\n')

const SESSION_DISPOSED_BLOCK = [
  '\tctx.on("session/disposed", (session) => {',
  '\t\tdisposed.add(session);',
  '\t\tconst state = states.get(session.id);',
  '\t\tif (state) finish(session.id, state);',
  '\t});',
  '',
].join('\n')

const LEGACY_SESSION_ARCHIVED_BLOCK = [
  `\t// ${MARK} End non-incognito sessions when archived in DSH workspace.`,
  '\tctx.on("workspace/session-archived", (request) => {',
  '\t\tconst id = request?.sessionId;',
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-archived");',
  '\t\tif (!id || incognitoOf(id)?.writeMemory === false) return;',
  '\t\tconst state = states.get(id);',
  '\t\tif (state) finish(id, state);',
  '\t\telse post("/session/end", { sessionId: id });',
  '\t}, { global: true });',
  '',
].join('\n')

const LEGACY_SESSION_DISPOSED_AND_ARCHIVED_V2 = [
  `\t// ${MARK} End non-incognito sessions when archived in DSH workspace (deduped).`,
  '\tconst endedByArchiveOrDispose = new Set();',
  '\tconst markEnded = (id) => {',
  '\t\tif (!id) return;',
  '\t\tendedByArchiveOrDispose.delete(id);',
  '\t\tendedByArchiveOrDispose.add(id);',
  '\t\tif (endedByArchiveOrDispose.size > 2048) endedByArchiveOrDispose.delete(endedByArchiveOrDispose.values().next().value);',
  '\t};',
  '\tctx.on("session/disposed", (session) => {',
  '\t\tdisposed.add(session);',
  '\t\tconst state = states.get(session.id);',
  '\t\tif (state) {',
  '\t\t\tmarkEnded(session.id);',
  '\t\t\tfinish(session.id, state);',
  '\t\t}',
  '\t});',
  '\tctx.on("workspace/session-archived", (request) => {',
  '\t\tconst id = request?.sessionId;',
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-archived");',
  '\t\tif (!id || incognitoOf(id)?.writeMemory === false) return;',
  '\t\tconst state = states.get(id);',
  '\t\tif (state) {',
  '\t\t\tmarkEnded(id);',
  '\t\t\tfinish(id, state);',
  '\t\t} else if (!endedByArchiveOrDispose.has(id)) {',
  '\t\t\tmarkEnded(id);',
  '\t\t\tpost("/session/end", { sessionId: id }).catch(() => {});',
  '\t\t}',
  '\t}, { global: true });',
  '',
].join('\n')

const NEW_SESSION_DISPOSED_AND_ARCHIVED = [
  `\t// ${MARK} End started or non-incognito sessions when archived in DSH workspace (deduped).`,
  '\tconst endedByArchiveOrDispose = new Set();',
  '\tconst markEnded = (id) => {',
  '\t\tif (!id) return;',
  '\t\tendedByArchiveOrDispose.delete(id);',
  '\t\tendedByArchiveOrDispose.add(id);',
  '\t\tif (endedByArchiveOrDispose.size > 2048) endedByArchiveOrDispose.delete(endedByArchiveOrDispose.values().next().value);',
  '\t};',
  '\tctx.on("session/disposed", (session) => {',
  '\t\tdisposed.add(session);',
  '\t\tconst state = states.get(session.id);',
  '\t\tif (state) {',
  '\t\t\tmarkEnded(session.id);',
  '\t\t\tfinish(session.id, state);',
  '\t\t}',
  '\t});',
  '\tctx.on("workspace/session-archived", (request) => {',
  '\t\tconst id = request?.sessionId;',
  '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-archived");',
  '\t\tif (!id) return;',
  '\t\tconst state = states.get(id);',
  '\t\tif (state) {',
  '\t\t\tmarkEnded(id);',
  '\t\t\tfinish(id, state);',
  '\t\t} else if (incognitoOf(id)?.writeMemory !== false && !endedByArchiveOrDispose.has(id)) {',
  '\t\t\tmarkEnded(id);',
  '\t\t\tpost("/session/end", { sessionId: id }).catch(() => {});',
  '\t\t}',
  '\t}, { global: true });',
  '',
].join('\n')

const LEGACY_HANDSHAKE_V1 = [
  `\t// ${MARK} Runtime handshake`,
  '\tglobalThis.__DSH_INCOGNITO_HOOK__ = { version: 1, active: new Set(), spoolDir: () => (typeof spoolDir === "function" ? spoolDir() : undefined) };',
  '\tasync function post(path, body, signal) {',
  '',
].join('\n')

const NEW_HANDSHAKE = [
  `\t// ${MARK} Runtime handshake (v2)`,
  '\tglobalThis.__DSH_INCOGNITO_HOOK__ = { version: 2, guards: new Set(["observe", "session-start", "session-end", "pre-step", "session-created", "pre-step-start", "spool-drain", "session-archived"]), active: new Set(), spoolDir: () => (typeof spoolDir === "function" ? spoolDir() : undefined) };',
  '\tasync function post(path, body, signal) {',
  '',
].join('\n')

const PATCHES = [
  {
    id: 'helper',
    marker: `\t// ${MARK} Shared per-session switch state (burned-aware)`,
    find: '\tasync function post(path, body, signal) {\n',
    replace: `${NEW_HELPER_BODY}\tasync function post(path, body, signal) {\n`,
  },
  {
    id: 'handshake',
    marker: `\t// ${MARK} Runtime handshake (v2)`,
    find: '\tasync function post(path, body, signal) {\n',
    legacyFinds: [LEGACY_HANDSHAKE_V1],
    replace: NEW_HANDSHAKE,
  },
  {
    id: 'observe',
    marker: `\t\t// ${MARK} Memory-write-off sessions report nothing, before any spool write (lazy start, queue-checked).`,
    find: '\tfunction observe(session, state, event, hookType, data) {\n',
    replace: NEW_OBSERVE,
    legacyFinds: LEGACY_OBSERVES,
    subPatches: [
      {
        scope: '\tfunction observe(session, state, event, hookType, data) {\n',
        scopeEnd: '\n\t}',
        find: OBSERVE_ENQUEUE_UNPATCHED,
        replace: OBSERVE_ENQUEUE_PATCHED,
      },
    ],
  },
  {
    id: 'session-start',
    marker: `\t\t\t// ${MARK} Defer /session/start until the first non-incognito observation or step (queue-checked).`,
    find: [
      '\t\t\tenqueue(current, async () => {',
      '\t\t\t\tcurrent.context = safe((await post("/session/start", {',
      '\t\t\t\t\tsessionId: session.id,',
      '\t\t\t\t\tcwd,',
      '\t\t\t\t\tproject: current.project,',
      '\t\t\t\t\tagentId: "dsh"',
      '\t\t\t\t})).body.context);',
      '\t\t\t});',
      '\t\t\tcurrent.ready = current.tail;',
      '',
    ].join('\n'),
    replace: LAZY_SESSION_START,
    legacyFinds: LEGACY_EAGER_SESSION_STARTS,
  },
  {
    id: 'session-created',
    marker: `\t// ${MARK} Auto-enable only on genuinely new session creation`,
    find: '\tctx.on("session/created", sessionState);\n',
    replace: [
      `\t// ${MARK} Auto-enable only on genuinely new session creation (never on resumed session events).`,
      '\tctx.on("session/created", (session) => {',
      '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("session-created");',
      '\t\ttry { globalThis.__DSH_INCOGNITO__?.maybeAutoEnable?.(session); } catch {}',
      '\t\treturn sessionState(session);',
      '\t});',
      '',
    ].join('\n'),
  },
  {
    id: 'session-end',
    marker: `\t\t// ${MARK} Report /session/end whenever this session actually started on the daemon (queue-checked).`,
    find: '\t\tenqueue(state, () => post("/session/end", { sessionId: id }));\n',
    replace: NEW_SESSION_END,
    legacyFinds: LEGACY_SESSION_ENDS,
  },
  {
    id: 'pre-step',
    marker: `\t\t// ${MARK} Memory-in-off sessions receive no saved-memory context (post-await checked).`,
    find: '\t\tconst decision = await next();\n',
    scope: '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {\n',
    replace: NEW_PRE_STEP,
    legacyFinds: LEGACY_PRE_STEPS,
    subPatches: [
      {
        scope: '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {\n',
        scopeEnd: '\n\t});',
        find: '\t\tif (signal.aborted || state.closing || closing) return decision;\n',
        replace: '\t\tif (signal.aborted || state.closing || closing || incognitoOf(agent?.session?.id)?.injectMemory === false) return decision;\n',
      },
      {
        scope: '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {\n',
        scopeEnd: '\n\t});',
        find: '\t\tif (signal.aborted || state.closing || closing || state.injected || !state.context) return decision;\n',
        replace: '\t\tif (signal.aborted || state.closing || closing || state.injected || !state.context || incognitoOf(agent?.session?.id)?.injectMemory === false) return decision;\n',
      },
    ],
  },
  {
    id: 'pre-step-start',
    marker: `\t\t// ${MARK} Trigger lazy /session/start on first non-incognito agent step.`,
    find: LEGACY_PRE_STEP_AWAIT,
    scope: '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {\n',
    replace: NEW_PRE_STEP_AWAIT,
  },
  {
    id: 'spool-drain',
    marker: `\t\t// ${MARK} Never drain spooled records belonging to write-off or burned sessions`,
    find: '\t\tdraining = drainSpool(url, (item) => deliver({\n',
    replace: [
      `\t\t// ${MARK} Never drain spooled records belonging to write-off or burned sessions.`,
      '\t\tif (globalThis.__DSH_INCOGNITO_HOOK__) (globalThis.__DSH_INCOGNITO_HOOK__.active ??= new Set()).add("spool-drain");',
      '\t\tdraining = drainSpool(url, (item) => (incognitoOf(item?.body?.sessionId ?? item?.sessionId)?.writeMemory === false || globalThis.__DSH_INCOGNITO__?.burned?.has(item?.body?.sessionId ?? item?.sessionId)) ? "rejected" : deliver({',
      '',
    ].join('\n'),
  },
  {
    id: 'session-archived',
    marker: `\t// ${MARK} End started or non-incognito sessions when archived in DSH workspace (deduped).`,
    find: SESSION_DISPOSED_BLOCK,
    legacyFinds: [LEGACY_SESSION_DISPOSED_AND_ARCHIVED_V2, `${SESSION_DISPOSED_BLOCK}${LEGACY_SESSION_ARCHIVED_BLOCK}`],
    replace: NEW_SESSION_DISPOSED_AND_ARCHIVED,
  },
]

const USAGE = [
  '用法：node scripts/patch-agentmemory.mjs [选项]',
  '',
  '选项：',
  '  (默认)          检查并写入/升级全部 10 处守卫（先备份原件）',
  '  --check         仅检查守卫状态，不修改任何文件',
  '  --restore       从同目录 .bak 备份还原原件',
  '  --file <path>   指定目标 dsh.mjs 路径',
  '  -h, --help      显示本帮助信息并退出',
].join('\n')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function renameWithRetry(src, dest, retries = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(src, dest)
      return
    } catch (error) {
      const code = error?.code
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!retryable || attempt >= retries) throw error
      await sleep(40 * attempt)
    }
  }
}

function parseArgs(argv) {
  const options = { mode: 'apply', file: undefined, help: false, error: undefined }
  let explicitMode
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--help' || token === '-h') {
      options.help = true
    } else if (token === '--check' || token === '--restore') {
      const nextMode = token === '--check' ? 'check' : 'restore'
      if (explicitMode && explicitMode !== nextMode) {
        options.error = '参数冲突：--check 与 --restore 不能同时使用。'
        return options
      }
      explicitMode = nextMode
      options.mode = nextMode
    } else if (token === '--file') {
      const nextToken = argv[index + 1]
      if (!nextToken || nextToken.startsWith('-')) {
        options.error = '--file 缺少有效路径参数。'
        return options
      }
      options.file = nextToken
      index += 1
    } else if (token.startsWith('--file=')) {
      const value = token.slice('--file='.length)
      if (!value) {
        options.error = '--file 缺少有效路径参数。'
        return options
      }
      options.file = value
    } else {
      options.error = `未知参数：${token}`
      return options
    }
  }
  if (options.help) options.mode = 'help'
  return options
}

async function firstExisting() {
  for (const candidate of TARGETS) {
    if (!candidate) continue
    try {
      await stat(candidate)
      return resolve(candidate)
    } catch {
      /* try the next location */
    }
  }
  // Fallback: query `npm root -g` when static candidates did not match.
  try {
    const npmRoot = (
      process.platform === 'win32'
        ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm root -g'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 4000,
            windowsHide: true,
          })
        : execFileSync('npm', ['root', '-g'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 4000,
          })
    ).trim()
    if (npmRoot) {
      const candidate = join(npmRoot, '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      await stat(candidate)
      return resolve(candidate)
    }
  } catch {
    /* ignore */
  }
  return undefined
}

function resolveScopeBounds(text, scope, scopeEnd = '\n\t});') {
  if (!scope) return { start: 0, end: text.length }
  const scoped = text.indexOf(scope)
  if (scoped < 0) return undefined
  const start = scoped + scope.length
  const endIdx = text.indexOf(scopeEnd, start)
  const end = endIdx >= 0 ? endIdx + 1 : text.length
  return { start, end }
}

/** Locate one anchor (or legacy upgrade anchor), optionally scoped to an owner block. */
function locateMatch(text, patch) {
  const bounds = resolveScopeBounds(text, patch.scope, patch.scopeEnd)
  if (!bounds) return { at: -1, needle: patch.find, legacy: false, bounds: undefined }
  const region = text.slice(bounds.start, bounds.end)
  for (const legacyNeedle of patch.legacyFinds ?? (patch.legacyFind ? [patch.legacyFind] : [])) {
    const rel = region.indexOf(legacyNeedle)
    if (rel >= 0) return { at: bounds.start + rel, needle: legacyNeedle, legacy: true, bounds }
  }
  const rel = region.indexOf(patch.find)
  return { at: rel >= 0 ? bounds.start + rel : -1, needle: patch.find, legacy: false, bounds }
}

function checkSubPatches(text, patch) {
  if (!patch.subPatches?.length) return { ok: true, missing: [] }
  const missing = []
  for (let i = 0; i < patch.subPatches.length; i += 1) {
    const sub = patch.subPatches[i]
    const spec = { ...sub, scope: sub.scope ?? patch.scope, scopeEnd: sub.scopeEnd ?? patch.scopeEnd }
    const bounds = resolveScopeBounds(text, spec.scope, spec.scopeEnd)
    if (!bounds) {
      missing.push(`${patch.id}[${i}]:scope-missing`)
      continue
    }
    const region = text.slice(bounds.start, bounds.end)
    if (region.includes(sub.replace)) continue
    const match = locateMatch(text, spec)
    if (match.at < 0) {
      missing.push(`${patch.id}[${i}]:anchor-missing`)
      continue
    }
    if (countOccurrences(region, match.needle) !== 1) {
      missing.push(`${patch.id}[${i}]:anchor-ambiguous`)
    }
  }
  return { ok: missing.length === 0, missing }
}

function countOccurrences(text, needle) {
  let count = 0
  let at = text.indexOf(needle)
  while (at >= 0) {
    count += 1
    at = text.indexOf(needle, at + needle.length)
  }
  return count
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.error) {
    console.error(options.error)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.mode === 'help') {
    console.log(USAGE)
    return
  }
  const file = options.file ? resolve(options.file) : await firstExisting()
  if (!file) {
    console.error('找不到 @agentmemory/agentmemory 的 dsh.mjs。用 --file 指定路径。')
    process.exitCode = 2
    return
  }
  const backup = `${file}.bak`

  if (options.mode === 'restore') {
    try {
      await stat(backup)
    } catch {
      console.error(`未找到备份文件，无法还原：${backup}`)
      process.exitCode = 2
      return
    }
    await copyFile(backup, file)
    console.log(`已还原：${file}\n来源：${backup}`)
    return
  }

  const raw = await readFile(file, 'utf8')
  const crlf = raw.includes('\r\n')
  const text = crlf ? raw.replaceAll('\r\n', '\n') : raw
  const hasLegacyAuto = text.includes(LEGACY_INLINE_AUTO_LINE)
  const hasLegacyHelper = !text.includes(PATCHES[0].marker) && LEGACY_HELPER_RE.test(text)
  const guarded = patch => text.includes(patch.marker) && !(patch.id === 'session-start' && hasLegacyAuto)

  if (options.mode === 'check') {
    console.log(`目标：${file}`)
    let done = 0
    for (const patch of PATCHES) {
      const ok = guarded(patch)
      if (ok) done += 1
      const match = locateMatch(text, patch)
      const subOk = checkSubPatches(text, patch).ok
      const detail = ok
        ? '守卫已就位'
        : patch.id === 'helper' && hasLegacyHelper
          ? '需升级（升级 incognitoOf 支持 burned 会话拦截）'
          : patch.id === 'session-start' && hasLegacyAuto
            ? '需升级（移除 sessionState 内旧版 autoEnable）'
            : match.legacy && subOk
              ? '需升级（旧版守卫，锚点在位）'
              : (match.at >= 0 && subOk ? '未打补丁（锚点在位）' : '未打补丁（锚点已偏移）')
      console.log(`  ${ok ? '✔' : '✘'} ${patch.id.padEnd(16)} ${detail}`)
    }
    console.log(done === PATCHES.length ? '结论：守卫齐全。' : `结论：${done}/${PATCHES.length} 处守卫在位。`)
    return
  }

  if (PATCHES.every(guarded)) {
    console.log(`无需改动：${file} 的 ${PATCHES.length} 处守卫都已存在。`)
    return
  }

  let next = text
  let applied = 0
  if (!next.includes(PATCHES[0].marker) && LEGACY_HELPER_RE.test(next)) {
    next = next.replace(LEGACY_HELPER_RE, NEW_HELPER_BODY)
    applied += 1
  }
  if (next.includes(LEGACY_INLINE_AUTO_LINE)) {
    next = next.replaceAll(LEGACY_INLINE_AUTO_LINE, '')
    applied += 1
  }
  const missing = []
  for (const patch of PATCHES) {
    if (next.includes(patch.marker)) continue
    const match = locateMatch(next, patch)
    if (match.at < 0) {
      missing.push(`${patch.id}:anchor-missing`)
      continue
    }
    const found = next.slice(match.at, match.at + match.needle.length)
    const searchRegion = next.slice(match.bounds.start, match.bounds.end)
    if (countOccurrences(searchRegion, found) !== 1) {
      missing.push(`${patch.id}:anchor-ambiguous`)
      continue
    }
    const subCheck = checkSubPatches(next, patch)
    if (!subCheck.ok) {
      missing.push(...subCheck.missing)
      continue
    }
    let candidate = next.slice(0, match.at) + patch.replace + next.slice(match.at + match.needle.length)
    let subFailed = false
    for (let i = 0; i < (patch.subPatches?.length ?? 0); i += 1) {
      const sub = patch.subPatches[i]
      const spec = { ...sub, scope: sub.scope ?? patch.scope, scopeEnd: sub.scopeEnd ?? patch.scopeEnd }
      const bounds = resolveScopeBounds(candidate, spec.scope, spec.scopeEnd)
      if (!bounds) {
        missing.push(`${patch.id}[${i}]:scope-missing`)
        subFailed = true
        break
      }
      const region = candidate.slice(bounds.start, bounds.end)
      if (region.includes(sub.replace)) continue
      const subMatch = locateMatch(candidate, spec)
      if (subMatch.at < 0) {
        missing.push(`${patch.id}[${i}]:anchor-missing`)
        subFailed = true
        break
      }
      if (countOccurrences(region, subMatch.needle) !== 1) {
        missing.push(`${patch.id}[${i}]:anchor-ambiguous`)
        subFailed = true
        break
      }
      candidate = candidate.slice(0, subMatch.at) + sub.replace + candidate.slice(subMatch.at + subMatch.needle.length)
    }
    if (subFailed) continue
    next = candidate
    applied += 1
  }

  if (missing.length > 0) {
    console.error(`未写入，以下锚点不匹配 → ${missing.join(', ')}`)
    console.error('该文件可能已被改动；用 --check 复核，或升级后重新执行。')
    process.exitCode = 3
    return
  }

  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp.mjs`
  try {
    await writeFile(tmpFile, crlf ? next.replaceAll('\n', '\r\n') : next, 'utf8')
    execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' })
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    console.error(`补丁后语法校验失败，已中止写入：${String(error?.message ?? error)}`)
    process.exitCode = 4
    return
  }

  const isCleanUpstream = !text.includes(MARK)
  let backupExists = false
  try {
    await stat(backup)
    backupExists = true
  } catch {
    backupExists = false
  }
  if (!backupExists) {
    await copyFile(file, backup)
    console.log(`已备份：${backup}`)
  } else if (isCleanUpstream) {
    const [backupBytes, currentBytes] = await Promise.all([readFile(backup), readFile(file)])
    if (backupBytes.equals(currentBytes)) {
      console.log(`备份已存在且与当前原件一致，保留：${backup}`)
    } else {
      const archivedBackup = `${backup}.prev-${Date.now()}`
      await renameWithRetry(backup, archivedBackup)
      try {
        await copyFile(file, backup)
      } catch (error) {
        await renameWithRetry(archivedBackup, backup).catch(() => {})
        await unlink(tmpFile).catch(() => {})
        throw error
      }
      console.log(`检测到新版未打补丁的原件：已将旧备份归档至 ${archivedBackup}，并备份新原件至 ${backup}`)
    }
  } else {
    console.log(`备份已存在，保留原件：${backup}`)
  }

  try {
    await renameWithRetry(tmpFile, file)
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  }
  console.log(`已写入 ${applied} 处守卫（总计 ${PATCHES.length}/${PATCHES.length}）并通过语法校验：${file}`)
  console.log('记忆开关生效需要重启 DSH 进程。')
}

await main()
