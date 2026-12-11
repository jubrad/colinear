import { pickableModels } from '../core/agent.js';
import { modelFor } from '../core/models.js';
import { Box, Text, useInput, type Key } from 'ink';
import { providerFor } from '../core/provider.js';
import { isLocalDraft } from '../core/myprs.js';
import { parsePrSpec, reviewId } from '../core/reviews.js';
import { TextArea } from '../ui/TextArea.js';
import { execFile } from 'node:child_process';
import { useEffect, useState, type ReactNode } from 'react';
import { attachSession, attachShell, setPendingAction } from '../core/attach.js';
import { store } from '../core/store.js';
import type { PendingQuestion, Task } from '../core/types.js';
import { theme } from '../theme.js';
import { AnswerModal } from '../ui/AnswerModal.js';
import { Popup, popupPlacement } from '../ui/Popup.js';
import { KeyMenu, type KeyMenuDef } from '../ui/KeyMenu.js';
import { useColinear } from '../ui/context.js';
import { EDIT_TASK_ROWS, EditTaskModal } from '../ui/EditTaskModal.js';
import { SubIssueModal, type SubIssueRow } from '../ui/SubIssueModal.js';

export interface TaskActions {
  /** a modal or the answer field owns the keyboard — gate useInput on this */
  busy: boolean;
  /** a modal is up: hide anything that would compete for vertical room */
  modalOpen: boolean;
  answering: boolean;
  endAnswer: () => void;
  /** render this somewhere in the view; null when nothing is open */
  modals: ReactNode;
  /** everything a task can have done to it, shared by the board and the list */
  handleKey: (input: string, key: Key, task: Task | undefined) => void;
}

/**
 * The verbs that apply to a task, independent of how it's being displayed.
 * The board and the task list are two renderings of one set of actions, and a
 * key that means "cancel" on the board has to mean it in the list too — so the
 * modals, their keyboard capture, and the handlers live here rather than in
 * either view.
 */
export function useTaskActions(): TaskActions {
  const ctx = useColinear();
  const [answering, setAnswering] = useState<Task | undefined>();
  const [subModal, setSubModal] = useState<{ parent: Task; rows: SubIssueRow[] }>();
  const [repoModal, setRepoModal] = useState<Task>();
  const [messaging, setMessaging] = useState<Task>();
  /** `M` on a task with messages waiting: the list, to edit, drop or send them now */
  const [queueOf, setQueueOf] = useState<string>();
  const queuedTask = queueOf ? store.get(queueOf) : undefined;
  const queueOpen = Boolean(queuedTask?.inbox?.length);
  // the last one sent or dropped: nothing left to manage
  useEffect(() => {
    if (queueOf && !queueOpen) setQueueOf(undefined);
  }, [queueOf, queueOpen]);

  // modals own the keyboard: without capture, global keys stay live and a
  // ":" typed into the pin field (e.g. pasting a URL) opens the command bar
  /** `s`: the session menu — attach, a shell, the diff — over whichever view this is */
  const [menu, setMenu] = useState<KeyMenuDef>();
  const modalOpen = Boolean(subModal) || Boolean(repoModal) || Boolean(messaging) || queueOpen || Boolean(answering) || Boolean(menu);
  useEffect(() => ctx.setCapture(modalOpen), [modalOpen]);
  useEffect(() => () => ctx.setCapture(false), []);

  const handleKey = (input: string, key: Key, selected: Task | undefined) => {
    if (input === 'n') ctx.navigate('issues');
    if (!selected) return;
    if (input === 'a' && selected.question) setAnswering(selected);
    // a bare number still answers a single-question ask outright — the common
    // case shouldn't need the form
    const num = Number.parseInt(input, 10);
    const only = selected.question?.questions.length === 1 ? selected.question.questions[0] : undefined;
    if (!Number.isNaN(num) && only?.options[num - 1]) {
      selected.question?.answer([only.options[num - 1].label]);
    }
    if (key.return) ctx.navigate('task', selected.issue.identifier);
    if (input === 'x') {
      if (ctx.dispatcher.cancel(selected.issue.id)) ctx.toast(`cancelling ${selected.issue.identifier}`, 'info');
    }
    // no toast here: the dispatcher decides whether there was anything to
    // resume and reports it — a local one claimed a requeue on every card
    if (input === 'r') ctx.dispatcher.resume(selected.issue.id);
    // F from anywhere in a family — the parent, or any child that knows its
    // parent — opens the family view scoped to it
    if (input === 'F') {
      const family = selected.subIssues?.length ? selected.issue.identifier : selected.issue.parent?.identifier;
      if (family) return ctx.navigate('family', family);
      ctx.toast('not split work — :family lists every parent that is', 'info');
      return;
    }
    // reading your own agent's work: live and read-only while it writes,
    // and to comment on once the draft PR is open and the branch holds still
    const writing = selected.status === 'working' || selected.status === 'needs_input' || selected.maintenance;
    const readable = Boolean(selected.worktree) && (selected.status === 'pr_open' || Boolean(writing));
    // getting into the work — its claude session, a shell in its worktree, its
    // diff — is one menu, `s`
    if (input === 's') {
      setMenu({
        key: 's',
        title: `into ${selected.issue.identifier}`,
        items: [
          { key: 's', label: "attach its claude session, here (a live agent is suspended first)", run: () => attachSession(selected, ctx) },
          { key: 'h', label: 'a shell in its worktree (the agent keeps running)', run: () => attachShell(selected, ctx) },
          {
            key: 'd',
            label: 'read the diff: live while it writes, with comments once the draft PR is open',
            disabled: readable ? undefined : 'nothing to read yet — the diff opens while an agent is writing, and once the draft PR is open',
            run: () => ctx.navigate('diff', selected.issue.identifier),
          },
        ],
      });
      return;
    }
    // where else this task's work shows: its PR in :pulls and in :reviews, or
    // — before it pushes — its local draft in :pulls
    if (input === 'v') {
      const ident = selected.issue.identifier;
      const pr = selected.prs.find((p) => p.state === 'OPEN') ?? selected.prs[0];
      const spec = pr ? parsePrSpec(pr.url) : undefined;
      const draft = isLocalDraft(selected);
      const none = draft ? `${ident} has no PR yet — v p shows its local draft` : `${ident} has no PR`;
      setMenu({
        key: 'v',
        title: `view ${ident}${spec ? ` · ${spec.repository}#${spec.number}` : ''}`,
        items: [
          {
            key: 'p',
            label: draft ? 'in :pulls — its local draft, under review before it pushes' : 'in :pulls — CI, reviews, feedback, the ship menu',
            disabled: spec || draft ? undefined : none,
            run: () => ctx.navigate('pulls', spec ? `${spec.repository}#${spec.number}` : `draft:${ident}`),
          },
          {
            key: 'r',
            label: "in :reviews — its diff, with colinear's review and the hand-offs (r h)",
            disabled: spec ? undefined : none,
            run: () => ctx.navigate('reviews', `diff:${reviewId(spec!.repository, spec!.number)}`),
          },
          {
            key: 'd',
            label: 'in :diff — the branch as it stands, live while it writes',
            disabled: readable ? undefined : 'nothing to read yet — the diff opens while an agent is writing, and once the draft PR is open',
            run: () => ctx.navigate('diff', ident),
          },
        ],
      });
      return;
    }
    if (input === 'f') {
      if (selected.status === 'blocked') {
        ctx.dispatcher.force(selected.issue.id);
        ctx.toast(`${selected.issue.identifier}: starting now — blockers still gate the merge`, 'ok');
      } else {
        // f only starts what blockers hold back; say what does start this one
        ctx.toast(
          `${selected.issue.identifier} is not blocked (${selected.status}) — ${['error', 'escalated', 'interrupted'].includes(selected.status) ? 'r resumes it' : selected.awaitingStart ? 'r starts its agent' : 'f only starts a task waiting on blockers'}`,
          'info',
        );
      }
    }
    if (input === 'b' && selected.prs.length) {
      ctx.dispatcher.rebase(selected.issue.id);
      ctx.toast(`rebasing ${selected.issue.identifier}`, 'info');
    }
    if (input === 'm') setRepoModal(selected);
    // messages already waiting come first, so they can be fixed before more pile on
    if (input === 'M') {
      if (selected.inbox?.length) setQueueOf(selected.issue.id);
      else setMessaging(selected);
    }
    if (input === 'u') {
      if (!providerFor(ctx.cfg).capabilities.subIssues) {
        ctx.toast(`${providerFor(ctx.cfg).name} has no sub-issues`, 'info');
        return;
      }
      void providerFor(ctx.cfg).subIssues(selected.issue.id)
        .then((subs) => {
          if (!subs.length) {
            ctx.toast(`${selected.issue.identifier} has no sub-issues`, 'info');
            return;
          }
          setSubModal({
            parent: selected,
            rows: subs.map((issue) => ({
              issue,
              disabled:
                issue.stateType === 'completed' ? ('done' as const) : store.get(issue.id) ? ('on board' as const) : undefined,
            })),
          });
        })
        .catch(() => ctx.toast('failed to fetch sub-issues', 'err'));
    }
    if (input === 'o' && selected.prs[0]) {
      execFile('open', [selected.prs[0].url], () => {});
      ctx.toast(`opened #${selected.prs[0].number}`, 'info');
    }
    if (input === 'O') {
      execFile('open', [selected.issue.url], () => {});
      ctx.toast(`opened ${selected.issue.identifier} in Linear`, 'info');
    }
    if (input === 'c' && !providerFor(ctx.cfg).capabilities.comments) {
      ctx.toast(`${providerFor(ctx.cfg).name} has no comments to post to`, 'info');
      return;
    }
    if (input === 'c' && selected.verdict && selected.verdict.verdict !== 'do' && !selected.question && !selected.escalationCommented) {
      const v = selected.verdict;
      const body =
        v.verdict === 'too_big'
          ? `**colinear triage: too big for a single agent.**\n\n${v.reason}\n\nSuggest creating a project and splitting this up.`
          : `**colinear triage: needs more info.**\n\n${v.reason}`;
      void providerFor(ctx.cfg).comment(selected.issue.id, body)
        .then(() => {
          store.update(selected.issue.id, { escalationCommented: true });
          ctx.toast(`escalation posted to ${selected.issue.identifier}`, 'ok');
        })
        .catch(() => ctx.toast('Linear comment failed', 'err'));
    }
  };

  const place = (width: number, height: number) =>
    popupPlacement(ctx.size, { width, height }, ctx.cmdOpen);

  const modals = (
    <>
      {subModal && (
        <Popup {...place(90, Math.min(subModal.rows.length + 6, ctx.size.rows - 10))} borderColor={theme.key}>
        <SubIssueModal
          parent={subModal.parent.issue.identifier}
          rows={subModal.rows}
          onCancel={() => setSubModal(undefined)}
          onSubmit={(picked) => {
            setSubModal(undefined);
            // sub-issues default to the parent's repo; dependency queue orders them.
            // They came out of a split that already scoped them, so triaging
            // each one again just pays to re-derive the same answer.
            const repo = ctx.cfg.repos.find((r) => r.path === subModal.parent.repo?.path);
            ctx.dispatcher.enqueue(picked, { repo, skipTriage: true });
            // a parent with no PRs of its own is now just tracking its subs
            if (!subModal.parent.prs.length) {
              store.update(subModal.parent.issue.id, {
                status: 'tracking',
                subIssues: subModal.rows.map((r) => ({
                  id: r.issue.id,
                  identifier: r.issue.identifier,
                  title: r.issue.title,
                  done: r.disabled === 'done',
                })),
              });
            }
            ctx.toast(
              `dispatched ${picked.length} sub-issue${picked.length > 1 ? 's' : ''} of ${subModal.parent.issue.identifier}`,
              'ok',
            );
          }}
        />
        </Popup>
      )}
      {answering?.question && (
        <Popup
          {...place(Math.min(96, ctx.size.columns - 8), answerHeight(answering.question, Math.min(96, ctx.size.columns - 8)))}
          borderColor={theme.info}
        >
        <AnswerModal
          subject={answering.issue.identifier}
          question={answering.question}
          width={ctx.size.columns}
          issueId={answering.issue.id}
          onEdit={(path) => {
            const id = answering.issue.id;
            const count = answering.question?.questions.length ?? 1;
            setAnswering(undefined);
            setPendingAction({ kind: 'edit-answers', path, issueId: id, count });
            ctx.quit();
          }}
          onCancel={() => setAnswering(undefined)}
          onSubmit={(answers) => {
            const q = answering.question;
            setAnswering(undefined);
            q?.answer(answers);
          }}
        />
        </Popup>
      )}
      {messaging &&
        (() => {
          // room to write: a message to an agent is often a paragraph (or a
          // pasted stack trace), and a one-line box hid everything past the edge
          const inner = Math.min(88, ctx.size.columns - 8) - 4;
          const lines = Math.max(3, Math.min(8, ctx.size.rows - 16));
          return (
            <Popup {...place(inner + 4, lines + 5)}>
              <MessageModal
                task={messaging}
                width={inner}
                lines={lines}
                onCancel={() => setMessaging(undefined)}
                onSubmit={(text, wake) => {
                  setMessaging(undefined);
                  ctx.dispatcher.message(messaging.issue.id, text, { wake });
                }}
              />
            </Popup>
          );
        })()}
      {queueOpen && queuedTask && (() => {
        const width = Math.min(96, ctx.size.columns - 8);
        const lines = Math.max(3, Math.min(8, ctx.size.rows - 20));
        const rows = Math.min(queuedTask.inbox!.length, Math.max(3, ctx.size.rows - 22));
        return (
          <Popup {...place(width, rows + lines + 7)}>
            <QueuedMessages
              task={queuedTask}
              width={width - 4}
              rows={rows}
              lines={lines}
              onClose={() => setQueueOf(undefined)}
              onEdit={(index, was, text) => ctx.dispatcher.editQueued(queuedTask.issue.id, index, was, text)}
              onSend={() => ctx.dispatcher.sendQueued(queuedTask.issue.id)}
              onNew={() => {
                setQueueOf(undefined);
                setMessaging(queuedTask);
              }}
            />
          </Popup>
        );
      })()}
      {repoModal && (
        // as tall as what it draws, and the modal told the room inside the frame
        <Popup {...place(Math.min(92, ctx.size.columns - 8), EDIT_TASK_ROWS + 2)}>
        <EditTaskModal
          task={repoModal}
          repos={ctx.cfg.repos}
          models={pickableModels(ctx.cfg)}
          defaults={{
            autoRebase: ctx.cfg.autoRebase,
            autoDispatchSubs: ctx.cfg.autoDispatchSubs,
            model: modelFor(ctx.cfg.model, 'work'),
          }}
          width={Math.min(92, ctx.size.columns - 8) - 4}
          onCancel={() => setRepoModal(undefined)}
          onSubmit={(edits) => {
            setRepoModal(undefined);
            ctx.dispatcher.applyEdits(repoModal.issue.id, edits);
          }}
        />
        </Popup>
      )}
    </>
  );

  return {
    busy: modalOpen,
    modalOpen,
    answering: Boolean(answering),
    endAnswer: () => setAnswering(undefined),
    modals:
      subModal || repoModal || messaging || queueOpen || answering || menu ? (
        <>
          {modals}
          {menu && <KeyMenu menu={menu} onClose={() => setMenu(undefined)} />}
        </>
      ) : null,
    handleKey,
  };
}

/** Rows a question set needs at its widest, so stepping through it doesn't resize. */
function answerHeight(question: PendingQuestion, width: number): number {
  const inner = Math.max(20, width - 6);
  const tallest = Math.max(
    ...question.questions.map((q) => {
      const wrapped = Math.ceil((q.text.length + 1) / inner);
      const options = q.options.reduce((n, o) => n + (o.description ? 2 : 1), 0);
      return (q.header ? 1 : 0) + wrapped + options;
    }),
  );
  // title + blank + question block + own-answer row + footer + borders
  return tallest + 6;
}

/**
 * Say something to a task's agent. A live one takes it at its next turn
 * boundary — it can't interrupt a bash command already running — and anything
 * else keeps it for the next session, so the key means the same thing on any
 * card.
 */
function MessageModal(props: {
  task: Task;
  width: number;
  lines: number;
  onCancel: () => void;
  onSubmit: (text: string, wake: boolean) => void;
}) {
  const { task, width, lines, onCancel, onSubmit } = props;
  const [draft, setDraft] = useState('');
  const live = ['triage', 'working', 'checks'].includes(task.status) || Boolean(task.maintenance);
  // mirrors Dispatcher.wake(): parked work stays parked, and a task already on
  // its way doesn't need starting
  const wakeable =
    !live && !task.question && !['queued', 'blocked', 'tracking'].includes(task.status);

  // the TextArea owns enter (a newline) and ctrl-d (send); these ride alongside
  useInput((input, key) => {
    if (key.escape) onCancel();
    if (key.ctrl && input === 'q' && draft.trim()) onSubmit(draft, false);
  });

  return (
    // the frame belongs to Popup; this is only the contents
    <Box flexDirection="column" flexShrink={0}>
      <Text bold color={theme.key}>
        message {task.issue.identifier}
      </Text>
      <TextArea
        value={draft}
        onChange={setDraft}
        focus
        width={width}
        height={lines}
        placeholder={
          live
            ? 'the agent reads this at its next turn'
            : wakeable
              ? 'sending starts a session so the agent reads it'
              : "queued for this task's next session"
        }
        onSubmit={() => draft.trim() && onSubmit(draft, true)}
      />
      <Text dimColor>
        {live
          ? 'picked up between turns — it will not interrupt a running command'
          : wakeable
            ? 'ctrl+d: send and wake the agent · ctrl+q: just queue it for later'
            : "parked work stays parked: this rides into the next session's prompt"}
        {live || !wakeable ? ' · ctrl+d: send' : ''} · enter: newline · esc: cancel
      </Text>
    </Box>
  );
}

/**
 * The messages waiting for a task's next session — typed with ctrl+q, or sent
 * while nothing could take them. Edit one, drop it, or send the lot now: into
 * the live session, or by starting one. The list is the task's, read from the
 * store each render, so a session opening and taking them shows here.
 */
function QueuedMessages(props: {
  task: Task;
  width: number;
  rows: number;
  lines: number;
  onClose: () => void;
  onEdit: (index: number, was: string, text: string | null) => void;
  onSend: () => void;
  onNew: () => void;
}) {
  const { task, width, rows, lines, onClose, onEdit, onSend, onNew } = props;
  const queued = task.inbox ?? [];
  const [cursor, setCursor] = useState(0);
  const at = Math.min(cursor, queued.length - 1);
  const [editing, setEditing] = useState<{ index: number; was: string }>();
  const [draft, setDraft] = useState('');

  useInput((input, key) => {
    if (editing) {
      if (key.escape) setEditing(undefined);
      return;
    }
    if (key.escape || input === 'q') return onClose();
    if (key.upArrow || input === 'k') setCursor(Math.max(0, at - 1));
    if (key.downArrow || input === 'j') setCursor(Math.min(queued.length - 1, at + 1));
    if ((input === 'e' || key.return) && queued[at] !== undefined) {
      setEditing({ index: at, was: queued[at] });
      setDraft(queued[at]);
    }
    if (input === 'd' && queued[at] !== undefined) onEdit(at, queued[at], null);
    if (input === 's') onSend();
    if (input === 'n') onNew();
  });

  const top = Math.max(0, Math.min(at - rows + 1, queued.length - rows));
  const shown = queued.slice(top, top + rows);
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text bold color={theme.key}>
        queued for {task.issue.identifier} — {queued.length} message{queued.length > 1 ? 's' : ''} waiting for its next session
      </Text>
      {shown.map((m, i) => {
        const index = top + i;
        const on = index === at;
        return (
          <Text key={index} color={on ? theme.selection : undefined} wrap="truncate">
            {on ? '› ' : '  '}
            {index + 1}. {m.replace(/\s+/g, ' ')}
          </Text>
        );
      })}
      <Text> </Text>
      {editing ? (
        <>
          <Text dimColor>editing message {editing.index + 1}</Text>
          <TextArea
            value={draft}
            onChange={setDraft}
            focus
            width={width}
            height={lines}
            onSubmit={() => {
              // emptied out is a delete, said the long way
              onEdit(editing.index, editing.was, draft.trim() ? draft : null);
              setEditing(undefined);
            }}
          />
          <Text dimColor>ctrl+d saves (empty deletes) · enter: newline · esc: back to the list</Text>
        </>
      ) : (
        <>
          {/* the one under the cursor in full: the rows above are cut to a line */}
          <Box height={lines} overflow="hidden">
            <Text wrap="wrap">{queued[at]}</Text>
          </Box>
          <Text dimColor>↑↓ pick · e edit · d delete · s send them all now · n new message · esc close</Text>
        </>
      )}
    </Box>
  );
}

/** Keys the two task views share, for the header's hotkey grid. */
export const TASK_ACTION_KEYS: Array<[string, string]> = [
  ['enter', 'task detail'],
  ['u', 'dispatch subs'],
  ['m', 'edit task'],
  ['M', 'message agent · its queued ones'],
  ['a', 'answer form'],
  ['x', 'cancel'],
  ['s', 'session menu: s attach claude · h shell · d read the diff'],
  ['v', 'view it in: p :pulls · r :reviews · d :diff'],
  ['r', 'resume'],
  ['f', 'force start'],
  ['F', 'family view'],
  ['b', 'rebase'],
  ['c', 'escalate'],
  ['o', 'open PR'],
  ['O', 'open issue'],
  ['n', 'issues'],
];
