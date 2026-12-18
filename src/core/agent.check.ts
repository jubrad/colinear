import { agentFor, modelOwner, registerAgent, runtimeFor, splitModel, SessionInbox, type AgentBackend } from './agent.js';
import { Dispatcher, workSession } from './dispatcher.js';
import { CLAUDE_CAPABILITIES, fallbackFor, outOfAllowance } from './agents/claude.js';
import { askedIn, codexFailure, dropNulls, strictSchema } from './agents/codex.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachTo, consumePendingAction, reviewAttachable } from './attach.js';
import type { Config, Review } from './types.js';

/**
 * A fallback model that equals the primary is not a harmless no-op.
 *
 * The agent SDK rejects it before the session starts:
 *
 *     Fallback model cannot be the same as the main model. Please specify a
 *     different model for fallbackModel option.
 *
 * That throw is the whole reason this resolver exists. `fallbackModel` is one
 * operator-wide setting while the model is per task (`m`) and per dispatch
 * (`c`), so the two meet at runtime and nothing in the config file can stop
 * them matching: pin `fallbackModel` to opus, switch one task onto opus, and
 * without this filter that task fails outright instead of simply having
 * nowhere to demote to. A setting meant to make failure rarer would have
 * become a new way to fail.
 *
 * The CLI itself validates none of this — `--fallback-model` accepts any
 * string and only resolves it if the primary actually becomes unavailable —
 * so a typecheck proves nothing here and the guard has to be exercised.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = ''): void => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const eq = (name: string, got: string | undefined, want: string | undefined): void =>
  check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// the ordinary case: an expensive pinned model demotes to whatever Claude Code
// would have picked on its own
eq('a pinned model falls back to the default', fallbackFor('fable', 'default'), 'default');
eq('and to a named model', fallbackFor('fable', 'sonnet'), 'sonnet');

// the throw, in both the shapes an operator can reach it
eq('a fallback equal to the model is dropped', fallbackFor('opus', 'opus'), undefined);
eq('and dropped out of a list', fallbackFor('opus', 'opus,sonnet'), 'sonnet');
eq('leaving nothing when the list is only the model', fallbackFor('opus', 'opus, opus'), undefined);
eq('whitespace does not smuggle it past', fallbackFor(' opus ', 'opus , sonnet'), 'sonnet');

// no explicit model means the session is already on the default one
eq('no model and the default fallback is nothing to do', fallbackFor(undefined, 'default'), undefined);
eq('but a named fallback still means something', fallbackFor(undefined, 'sonnet'), 'sonnet');

// off, and unset
eq('an empty fallback is off', fallbackFor('fable', ''), undefined);
eq('an unset one is off', fallbackFor('fable', undefined), undefined);
eq('and off stays off with no model either', fallbackFor(undefined, undefined), undefined);

/**
 * The guarantee itself, over every pairing the UI can produce. The model
 * pickers in DispatchModal and EditTaskModal offer these four, the config file
 * takes any string, and `default` is what an unset model resolves to — so this
 * is the whole space where the two can collide.
 */
const MODELS = ['sonnet', 'opus', 'fable', 'haiku', 'claude-fable-5-1', 'default'];
for (const model of [...MODELS, undefined]) {
  for (const fallback of [...MODELS, 'opus,sonnet', 'fable,opus,sonnet', '', undefined]) {
    const got = fallbackFor(model, fallback);
    const names = got?.split(',') ?? [];
    check(
      `${String(model)} never falls back to itself (fallback ${JSON.stringify(fallback)})`,
      !names.includes(model ?? 'default'),
      JSON.stringify(got),
    );
    check(
      `${String(model)} produces no empty entry (fallback ${JSON.stringify(fallback)})`,
      names.every((name) => name.trim().length > 0),
      JSON.stringify(got),
    );
  }
}

/**
 * Which failures are a spent allowance, and which are an overload.
 *
 * They want opposite remedies — demote the session, or wait and retry the same
 * model — and the wording overlaps enough that one pattern catches both if it
 * is written carelessly: "rate limit reached" satisfies "limit reached". The
 * first string below is the one Claude Code actually returns, captured from a
 * genuinely exhausted allowance; the SDK's own `fallbackModel` does not rescue
 * it, which is why colinear has to recognise it at all.
 */
const SPENT: string[] = [
  "Error: Claude Code returned an error result: You've hit your monthly spend limit. Switch to another model to continue.",
  'Claude AI usage limit reached|1757308800',
  'You have hit your 5-hour limit reached for this model',
  'quota limit exceeded for this model',
];
for (const text of SPENT) {
  check(`recognised as a spent allowance: ${text.slice(0, 44)}`, outOfAllowance(new Error(text)), text.slice(0, 90));
}

const TRANSIENT: string[] = [
  'API Error: 429 rate_limit_error',
  '429 {"type":"error","error":{"type":"rate_limit_error"}}',
  'Overloaded',
  '529 overloaded_error',
  'rate limit reached, retry after 30s',
];
for (const text of TRANSIENT) {
  check(`an overload is not a spent allowance: ${text.slice(0, 40)}`, !outOfAllowance(new Error(text)), text.slice(0, 90));
}

const UNRELATED: string[] = [
  'No conversation found',
  'spawn claude ENOENT',
  'Fallback model cannot be the same as the main model.',
  'error connecting to api.anthropic.com',
];
for (const text of UNRELATED) {
  check(`an ordinary failure is not a spent allowance: ${text.slice(0, 36)}`, !outOfAllowance(new Error(text)), text);
}

/**
 * The seam itself: that a second runtime could actually be dropped in.
 *
 * An interface nothing has ever been substituted through is a shape, not a
 * seam — the demo session proved only that the *type* fits, because it ignores
 * the working directory, the model, resume, cancellation and the mailbox. So
 * this registers a fake runtime and drives a real caller's path through it.
 */
let lastRun: { fallbackModel?: string; resume?: string; sessionName?: string } | undefined;
{
  const ran: string[] = [];
  const fake: AgentBackend = {
    name: 'fake',
    capabilities: { ...CLAUDE_CAPABILITIES, questions: false, cost: false },
    models: ['fake-small', 'fake-large'],
    async runSession(opts) {
      ran.push(opts.model ?? 'default');
      lastRun = { fallbackModel: opts.fallbackModel, resume: opts.resume, sessionName: opts.sessionName };
      return { text: 'ok', costUsd: 0, isError: false, errors: [], assistantTurns: 1 };
    },
    claims: (m) => m.startsWith('fake-'),
    cli: { command: 'fake', versionArgs: ['-v'], install: 'install the fake' },
    sessionExists: () => false,
    // a runtime that does not file per directory: a real answer, not a gap
    transcriptDir: () => undefined,
    // attach is false above, so there is nothing to hand a terminal
    attachArgv: () => undefined,
    resumeHint: () => undefined,
  };
  registerAgent('fake', () => fake);

  const claudeCfg = {} as unknown as Config;
  const fakeCfg = { agent: 'fake' } as unknown as Config;

  // a task's own model picks the runtime that owns it — it used to go to the
  // runtime for that kind of session, so a Codex model was handed to Claude Code
  check('a model belongs to the runtime that claims it', modelOwner(claudeCfg, 'fake-small') === 'fake' && modelOwner(claudeCfg, 'sonnet') === 'claude');
  check('a name nobody claims belongs to nobody', modelOwner(claudeCfg, 'mystery-model') === undefined);
  {
    const d = new Dispatcher({ repos: [], model: {}, fallbackModel: { general: 'opus' } } as unknown as Config) as unknown as {
      session: AgentBackend['runSession'];
    };
    const before = ran.length;
    await d.session({ prompt: 'p', cwd: '/tmp', model: 'fake-small', resume: 'claude-session-id', agent: { kind: 'work', label: 'T-1', origin: 'test' }, callbacks: { onActivity() {}, onSessionId() {}, onQuestion() {} } } as never);
    check('a work session with another runtime\'s model runs on that runtime', ran.length === before + 1 && ran.at(-1) === 'fake-small');
    check('without the scope runtime\'s fallback model, which it cannot demote to', lastRun?.fallbackModel === undefined, String(lastRun?.fallbackModel));
    check('and without resuming a session that runtime never wrote', lastRun?.resume === undefined, String(lastRun?.resume));
    check('a task\'s session answers to its name, for its family to message', lastRun?.sessionName === 'coli-T-1', String(lastRun?.sessionName));
    await d.session({ prompt: 'p', cwd: '/tmp', model: 'fake-small', agent: { kind: 'review', label: 'o/r#5', origin: 'test' }, callbacks: { onActivity() {}, onSessionId() {}, onQuestion() {} } } as never);
    check('a review session has no family name', lastRun?.sessionName === undefined, String(lastRun?.sessionName));
  }

  check('an unset runtime is claude', agentFor(claudeCfg).name === 'claude', agentFor(claudeCfg).name);
  check('a named runtime is resolved', agentFor(fakeCfg).name === 'fake', agentFor(fakeCfg).name);
  check('and is cached per config object', agentFor(fakeCfg) === agentFor(fakeCfg));

  // reloadConfig mutates the same object, so a changed runtime must re-resolve
  // rather than keep handing back the instance cached against that object
  const mutating = { agent: 'fake' } as unknown as Config;
  check('the cache is keyed on the name, not just the object', agentFor(mutating).name === 'fake');
  mutating.agent = undefined;
  check('so a config edited in place re-resolves', agentFor(mutating).name === 'claude', agentFor(mutating).name);

  /**
   * Two runtimes at once, which is the point. The mix is expressed in the
   * model names themselves rather than in a second map beside them, so the
   * runtime cannot drift out of step with the model it is meant to run.
   */
  const mixed = {
    model: { general: 'fable', review: 'gpt-5.6-sol' },
    fallbackModel: {},
  } as unknown as Config;
  check('a claude model picks claude', runtimeFor(mixed, 'work').backend.name === 'claude', runtimeFor(mixed, 'work').backend.name);
  check('a codex model picks codex', runtimeFor(mixed, 'review').backend.name === 'codex', runtimeFor(mixed, 'review').backend.name);
  check('and the model survives the trip', runtimeFor(mixed, 'review').model === 'gpt-5.6-sol', String(runtimeFor(mixed, 'review').model));
  check('asking again does not swap them', runtimeFor(mixed, 'work').backend.name === 'claude' && runtimeFor(mixed, 'review').backend.name === 'codex');
  check('each runtime is still cached', runtimeFor(mixed, 'review').backend === runtimeFor(mixed, 'review').backend);
  check('an unnamed kind inherits the general model, and its runtime', runtimeFor(mixed, 'triage').backend.name === 'claude');

  check(
    'an unknown runtime says so, and says what it knows',
    (() => {
      try {
        agentFor({ agent: 'nope' } as unknown as Config);
        return false;
      } catch (err) {
        return /unknown agent runtime "nope"/.test(String(err)) && /claude/.test(String(err));
      }
    })(),
  );

  // the whole point: a caller's session actually goes through the seam
  void fake.runSession({
    prompt: 'x', cwd: '/tmp', model: 'fake-large',
    callbacks: { onActivity: () => {}, onSessionId: () => {}, onQuestion: () => {} },
  });
  check('a session reaches the registered runtime', ran.includes('fake-large'), JSON.stringify(ran));

  // a runtime must answer every capability question; a missing key reads as
  // "unsupported" to `Object.entries` consumers and silently turns a feature off
  const keys = Object.keys(CLAUDE_CAPABILITIES);
  check('the fake answers every capability the real one does', keys.every((k) => k in fake.capabilities), keys.join(','));
  check(
    'and every answer is a boolean',
    Object.values(CLAUDE_CAPABILITIES).every((v) => typeof v === 'boolean'),
  );
}

/**
 * The lifecycle around a session, not just the session.
 *
 * A runtime that cannot hand a conversation to a terminal has to say so, and
 * the answer has to be a real one rather than a missing method — `attachArgv`
 * returning undefined is what stops `s` opening a window onto a command that
 * cannot work, and `transcriptDir` returning undefined is a runtime that does
 * not file per directory rather than a gap in the adapter.
 */
{
  const claude = agentFor({} as unknown as Config);
  check('claude names the binary it needs', claude.cli.command === 'claude', claude.cli.command);
  check('and how to get it', /claude login/.test(claude.cli.install), claude.cli.install);
  check(
    'a resume hands the terminal the session id',
    (claude.attachArgv({ sessionId: 'abc', permissionMode: 'auto' }) ?? []).includes('abc'),
    JSON.stringify(claude.attachArgv({ sessionId: 'abc', permissionMode: 'auto' })),
  );
  check(
    'a fresh session starts the id colinear minted rather than resuming it',
    (claude.attachArgv({ sessionId: 'abc', permissionMode: 'auto', fresh: true }) ?? []).includes('--session-id'),
    JSON.stringify(claude.attachArgv({ sessionId: 'abc', permissionMode: 'auto', fresh: true })),
  );
  check('a primer rides the fresh session', (claude.attachArgv({ sessionId: 'abc', permissionMode: 'auto', fresh: true, primer: 'hello' }) ?? []).includes('hello'));
  check('and the resume hint names the command', /claude --resume abc/.test(claude.resumeHint('abc') ?? ''), String(claude.resumeHint('abc')));
  check('transcripts are filed per working directory', (claude.transcriptDir('/tmp/x') ?? '').includes('projects'), String(claude.transcriptDir('/tmp/x')));
  check('a session with no transcript cannot be resumed', !claude.sessionExists('/tmp/definitely-not-here', 'nope'));
}

/**
 * The second runtime, on its own terms.
 *
 * Codex answers several capabilities `false`, and those answers are the whole
 * reason the record exists. They are not unimplemented corners of this
 * adapter: `codex exec` *rejects* approval requests and ask-the-user, and
 * reports tokens with no price at all. A future adapter quietly flipping one
 * of these to true would be claiming something the runtime does not do.
 */
{
  const codex = agentFor({ agent: 'codex' } as unknown as Config);
  check('codex resolves through the seam', codex.name === 'codex', codex.name);
  // Codex CAN ask; `codex exec` just will not carry it. The adapter supplies
  // the mechanism, so the capability is true and the sentinel is what makes it
  // true — parse it wrongly and a question silently becomes a normal reply.
  check('it can ask, because the adapter gives it a way to', codex.capabilities.questions);
  check('a turn that ends by asking is recognised', askedIn('NEEDS INPUT: which name?') === 'which name?', String(askedIn('NEEDS INPUT: which name?')));
  check('with the preamble quoted back around it', askedIn('Checked a.md.\n\nNEEDS INPUT: which name?') === 'which name?');
  check('an ordinary reply is not a question', askedIn('I renamed the mascot and pushed.') === undefined);
  check('and neither is the prefix with nothing after it', askedIn('NEEDS INPUT:   ') === undefined);
  check('it enforces no per-tool deny rules, only sandbox modes', !codex.capabilities.denyRules);
  check('it reports no price', !codex.capabilities.cost);
  check('it cannot be handed an id colinear minted', !codex.capabilities.sharedSessionId);
  check('but a thread takes consecutive turns, so messages land', codex.capabilities.messaging);
  check('and it can be resumed', codex.capabilities.resume);

  check('it names its own binary', codex.cli.command === 'codex', codex.cli.command);
  check('and its own resume command', codex.resumeHint('T1') === 'codex resume T1', String(codex.resumeHint('T1')));
  check(
    'attach resumes by thread id',
    JSON.stringify(codex.attachArgv({ sessionId: 'T1', permissionMode: 'auto' })) === '["resume","T1"]',
    JSON.stringify(codex.attachArgv({ sessionId: 'T1', permissionMode: 'auto' })),
  );
  // Codex files rollouts by date, not by the directory the work happened in
  check('it files no per-directory transcript', codex.transcriptDir('/tmp/anywhere') === undefined);
  check('and an id it has never seen is not resumable', !codex.sessionExists('/tmp/anywhere', 'not-a-real-thread-id'));
}

/**
 * How a model name finds its runtime.
 *
 * One field carries the whole decision, so this is the join. A second map
 * beside the first would drift, and the pairing it encodes — this model, on
 * that runtime — is a single choice. It is also what makes a per-task override
 * work: `m` picking a Codex model moves the runtime with it, rather than
 * handing a Codex model to Claude Code.
 */
{
  const cfg = { model: {}, fallbackModel: {} } as unknown as Config;
  const named = (m?: string) => splitModel(cfg, m).name;

  check('a claude alias is claude\'s', named('fable') === 'claude', named('fable'));
  check('an exact claude id too', named('claude-opus-5-5') === 'claude', named('claude-opus-5-5'));
  check('a codex model is codex\'s', named('gpt-5.6-sol') === 'codex', named('gpt-5.6-sol'));
  check('and an exact gpt id too', named('gpt-6-astra') === 'codex', named('gpt-6-astra'));

  // the escape hatch, for a name nothing recognises or an ambiguous one
  check('an explicit prefix wins', named('codex/whatever-new') === 'codex', named('codex/whatever-new'));
  check('and is stripped off the model', splitModel(cfg, 'codex/whatever-new').model === 'whatever-new', String(splitModel(cfg, 'codex/whatever-new').model));
  check('a prefix that is not a runtime is left alone', splitModel(cfg, 'vendor/model-x').model === 'vendor/model-x');

  // nothing claims it: the configured default answers
  check('an unclaimed name falls to the default', named('mystery-2') === 'claude', named('mystery-2'));
  check('which the operator can change', splitModel({ agent: 'codex', model: {}, fallbackModel: {} } as unknown as Config, 'mystery-2').name === 'codex');
  check('and an absent model still resolves', named(undefined) === 'claude');

  /**
   * A fallback on a different runtime is dropped. A session cannot demote
   * across runtimes, and carrying one would fail only once the first model ran
   * out — the worst moment to discover it.
   */
  const crossed = {
    model: { general: 'gpt-5.6-sol' },
    fallbackModel: { general: 'opus' },
  } as unknown as Config;
  check('a cross-runtime fallback is dropped', runtimeFor(crossed, 'work').fallbackModel === undefined, String(runtimeFor(crossed, 'work').fallbackModel));
  check('while the model itself is kept', runtimeFor(crossed, 'work').model === 'gpt-5.6-sol');

  const sameRuntime = {
    model: { general: 'gpt-5.6-sol' },
    fallbackModel: { general: 'gpt-6-astra' },
  } as unknown as Config;
  check('a same-runtime fallback survives', runtimeFor(sameRuntime, 'work').fallbackModel === 'gpt-6-astra', String(runtimeFor(sameRuntime, 'work').fallbackModel));

  /** A per-task override moves the runtime with it. That is the point of one field. */
  const claudeCfg2 = { model: { general: 'fable' }, fallbackModel: {} } as unknown as Config;
  check('an override can send one task to another runtime', runtimeFor(claudeCfg2, 'work', 'gpt-5.6-sol').backend.name === 'codex');
  check('and the next task stays where it was', runtimeFor(claudeCfg2, 'work').backend.name === 'claude');
}

/**
 * The mailbox is shared by every runtime now, so it yields plain text and the
 * adapter puts its own envelope around it. What must survive that move is the
 * delivery bookkeeping: a message is only certainly delivered once a turn has
 * completed behind it, and anything still in flight when a session dies comes
 * back rather than being lost.
 */
{
  const inbox = new SessionInbox();
  check('a message is accepted while open', inbox.push('first'));
  check('and counted as pending', inbox.pending === 1, String(inbox.pending));
  check('an undelivered message comes back', JSON.stringify(inbox.drain()) === JSON.stringify(['first']));
  check('and draining empties it', inbox.pending === 0);
  inbox.close();
  check('a closed mailbox refuses, so the caller queues it instead', !inbox.push('late'));
}

// ── `s` opens a session on the runtime that wrote it ──
// A review moved to a Codex model kept handing its Codex id to `claude
// --resume`, which found nothing and exited: the review's attach target named
// no runtime, and the in-place handoff ignored the one a task's did name.
{
  const worktree = mkdtempSync(join(tmpdir(), 'coli-attach-'));
  try {
    const cfg = {} as unknown as Config; // the default runtime is claude
    const review = {
      id: 'o/r#7', repository: 'o/r', number: 7, sessionId: 'codex-thread-1', worktree,
      spend: [
        { kind: 'review', runtime: 'claude', startedAt: 0, endedAt: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { kind: 'review', runtime: 'codex', startedAt: 2, endedAt: 3, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    } as unknown as Review;
    const target = reviewAttachable(review, false);
    check("a review's attach names the runtime of its last session", target.runtime === 'codex', String(target.runtime));
    attachTo(target, cfg, () => {}, () => {}, () => {});
    const action = consumePendingAction();
    check(
      'and the in-place handoff carries it',
      action?.kind === 'attach' && action.runtime === 'codex' && action.sessionId === 'codex-thread-1',
      JSON.stringify(action),
    );
    const old = reviewAttachable({ ...review, spend: undefined } as unknown as Review, false);
    check('a review from before the ledger leaves it to the config', old.runtime === undefined);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
}

// Codex runs OpenAI's strict structured outputs, which refuse a schema with an
// optional property — triage failed on every Codex model for its optional `plan`
{
  const schema = {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['do', 'too_big'] },
      plan: { type: 'string' },
      subtasks: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, priority: { type: 'number' } }, required: ['title'] } },
    },
    required: ['verdict'],
  };
  const strict = strictSchema(schema) as { required: string[]; additionalProperties: boolean; properties: Record<string, { anyOf?: unknown[] }> };
  const item = (strict.properties.subtasks.anyOf![0] as { items: { required: string[]; properties: Record<string, { anyOf?: unknown[] }> } }).items;
  check('a strict schema requires every property, at every depth', strict.required.join() === 'verdict,plan,subtasks' && item.required.join() === 'title,priority' && strict.additionalProperties === false);
  check('and an optional one becomes nullable, a required one does not', !!strict.properties.plan.anyOf && !strict.properties.verdict.anyOf && !!item.properties.priority.anyOf);
  check('the schema it was given is left alone', (schema as { required: string[] }).required.length === 1 && !('anyOf' in schema.properties.plan));
  const back = dropNulls({ verdict: 'do', plan: null, subtasks: [{ title: 't', priority: null }] }) as Record<string, unknown>;
  check("an optional field's null is absent again", !('plan' in back) && !('priority' in (back.subtasks as object[])[0]) && back.verdict === 'do');
}

// a triage that failed (not one that was stopped) left its read-only session on
// the task, and r resumed it as the work: the agent triaged again and opened no PR
{
  const verdict = { verdict: 'do', reason: 'r', repo: 'x' } as never;
  check('a session from before any verdict is triage, never resumed as the work', workSession({ sessionId: 's' }) === undefined);
  check('after a verdict it is the work session', workSession({ sessionId: 's', verdict }) === 's');
  check('and so it is when triage was skipped', workSession({ sessionId: 's', skipTriage: true }) === 's');
}

// a failed `codex exec` throws its stderr — skill-loading noise — over the
// reason the turn reported; the card must show the reason
{
  const exit = new Error(
    'Codex Exec exited with code 1: Reading prompt from stdin...\n2026-12-17T23:23:18Z ERROR codex_core::session::session: failed to load skill /x/commit/SKILL.md: missing YAML frontmatter delimited by ---\n2026-12-17T23:23:18Z ERROR codex_core::session::session: failed to load skill /x/refresh/SKILL.md: missing YAML frontmatter delimited by ---',
  );
  const told = String(codexFailure(exit, ['Your workspace is out of credits. Ask your workspace owner to refill in order to continue.']));
  check("a failed turn's own reason replaces the exit's stderr", /out of credits/.test(told) && !/failed to load skill/.test(told), told);
  const bare = String(codexFailure(new Error(exit.message + '\nError: stream disconnected'), []));
  check('without one, the stderr keeps its real lines and loses the skill noise', /stream disconnected/.test(bare) && !/failed to load skill/.test(bare), bare);
  check('a stop is passed through untouched', codexFailure(exit, ['x'], true) === exit);
}

if (failures.length) {
  console.error(`fallback model: ${failures.length} failure(s)`);
  for (const f of failures) console.error(`  ✖ ${f}`);
  process.exit(1);
}
console.log(
  'ok — a second runtime resolves and runs through the seam, a session never falls back\n     to the model it is already running (which the agent SDK rejects outright), and a\n     spent allowance is told apart from an overload, which wants the opposite remedy,\n     and \`s\` hands a session to the runtime that wrote it',
);
