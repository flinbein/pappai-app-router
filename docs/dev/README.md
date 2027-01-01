# Decisions

| File | Does |
| --- | --- |
| `router.mjs` | the methods, and the way of an event to its worker |
| `intake.mjs` | an event → rules → key → what `track` says |
| `worker.mjs` | the queue of one key: messages, turns, rotation, commands |
| `rotation.mjs` | how full a session is and when it is due |
| `leases.mjs` | one lease for each entry of `apps` |
| `store.mjs` | SQLite |
| `tidy.mjs` | deletes sessions that no key needs |
| `config.mjs`, `template.mjs` | the configuration and `{{…}}` |
| `terminal/main.mjs`, `terminal/app.mjs` | `router.terminal`: its process, the draft, saving, reading again |
| `terminal/sessions.mjs`, `terminal/config-pages.mjs` | the pages |
| `terminal/model.mjs`, `terminal/trees.mjs` | the configuration as fields, and what there is to choose from; without a screen |

**The controller matches events.** The router calls `handler.subscriptions.set` with the IDs `rule:ID`, `app:NAME` and `sub:ID`, and `subscriptionIds` of an event name what it is for. These subscriptions survive a crash of the process, not a stop of the APP. A new list is tried before it is stored: one that the controller refuses would leave the router deaf at its next start.

**A record of a rule is stored before the handler goes on.** Records are `pending`, `sending` (no answer yet) or `sent` (in the running turn), and are deleted with the end of the turn. A record that was `sending` when the process ended goes back marked `repeated`, because nobody knows whether the agent got it. The same holds for an answer that never came.

**One loop for each key.** Messages, rotation and commands of the owner are steps of the same loop, so they never meet. A failure pauses the loop (1 s up to 1 min) and drops nothing, except a single event that the agent finds too large. News of the agent APP ends the pause.

**No key waits for the deletion of a session.** Its APP may be stopped or gone. The session is written down in the same transaction that takes it from the key, and deleted later.

**A failed turn gives its events back,** because nobody else would tell the sender. Three deliveries at most: an event that breaks every turn must not spend turns without end.

**`agent.busy` means two things.** With `data.turn` somebody else's turn runs in the session, and the loop waits for its end. Without it the account is full; the router does not see the turns of others end, so it asks again.

**A session may be open in a terminal,** and Claude Code lets nobody else work in it then: `agent.session_in_use`. The events wait, and `agent.sessions.changed` of the closing ends the pause; without it the loop asks again after a minute at most. Rotation and `switch` look at `window` of the session first, because they delete it at the end. `clear` without `handoff` does not ask: its caller wants the session gone.

**Ends of turns can be missed.** `ended` may come before the answer to `send`, so the last ends are remembered. An end that nobody told about is found with `agent.session.turn.get`, once a minute and at every start.

**Rotation keeps the summary in memory.** The new session is written down as `next` before it reads the summary. A process that starts with a `next` leaves it and begins again from the old session. A command that deletes the key's session ends a rotation that is under way, and so do ten minutes.

**A move is a rotation with another beginning.** `switch` asks the old APP what it can give and the new one what it takes, and leads `agent.session.export` into `agent.session.import` through two calls of the `pappai` program, because a session does not fit into an answer. The package only passes through. The new session is `next` like that of a rotation, and the old one is deleted last, so a failure at any point leaves the key where it was.

**A level that fails gives way to the next,** unlike in the terminals of the agents, where a person is asked: here nobody may be there, and a summary is better than a key that stands still. But only a refusal of the session itself lowers the level: the codes in `LESS`, or a failed turn whose text says that the provider does not take the conversation. Anything else, such as an overloaded provider or an APP that restarts, may be over in a moment, and then a summary would work and cost the history for nothing. So that turn is repeated in the same session, and at last the move fails. `permission_denied` counts as a refusal: a router that may use only the older methods keeps its handoff. The window of the new model is not known before its first turn, so the limits of `rotate` decide what is too large; a history that still does not fit fails that turn.

**A model that `switch` names is written to `chat` of the key with its `app`,** so it outlives a rotation. Without one `chat` stays as it was, and a key that comes back finds its earlier model.

**A lost history is told once.** The mark `lost` of a key is set when its session goes without a summary: somebody deleted it, its lease is gone, or it was full and could not hand over. The next message with events carries `"handoff": null`; only when the agent has accepted that is the mark taken away. A text of the owner goes as it is, so it leaves the mark. `clear` removes it, because its caller wants to start from nothing. An agent APP interrupts the running turn before it deletes the session, so the router takes these events as done: whoever deletes a working session wants the work to stop.

**Rules of the owner need no check against the lease,** subscriptions of agents do: `checkPermissions` with `as: LEASE` for every event, with its data.

**The agent is known by its lease and its tag.** Only the agent APP can enter the lease and set the tag `session`, so the lease of an entry opens `router.agent.**` for the agents of this entry alone. The lease has this one rule, and the methods decide what is possible at the moment: a limit that comes near is no permission. `leases.own` keeps the rule that a lease was made with, so a new version changes the leases that exist.

**An agent never changes its session during its turn.** `renew` and `compact` only write `want` to the key, and the loop acts after the turn. `renew` stays written down until the new session has taken over, so a restart does not forget it. A compaction is a turn that nobody follows with a message, so an agent cannot keep itself busy with it.

**After a turn, in this order:** the agent wants a new session, or a limit is reached: rotation. It wants a compaction: that, and then the limits again. When only the tokens are at their limit, the compaction goes first, because it frees them; it never makes a session smaller or younger.

**A notice waits for the next events** and starts no turn: a turn costs tokens and may write to people. `warned` counts how many the session has got. It falls when a compaction has freed the context, so the next approach is told again.

**The terminal is a process for each call and works through the public methods.** So whatever it does can be done without it, and a crash of the form does not touch the router. It checks no permissions of its caller: the right to the method is the right to all of it.

**The form gives back what the user did not touch exactly as it came.** Every part keeps its raw value beside the fields and compares them when it is saved. What the fields cannot say, such as `deny` or a schema with `minimum`, is shown as JSON. A schema that lets data without the field through is one of these: a condition always writes `required`.

**A value that is typed into a condition may be a text or a number,** because the same ID is a string in one APP and a number in another. A new `5` becomes `enum: ["5", 5]`; a condition that was there keeps the types of its values.

**The name of an entry of `apps` cannot be changed in the form.** Sessions belong to the name, so a new one would leave them waiting for the old.

**A conflict of versions is settled by entries,** and in the settings by fields: an agent or a rule that only one side has changed is taken from that side. When both have, the user's stays and the form says so instead of saving it.

**Planned: other editors for access and rules.** "APPs that the agent may use" and "Files and programs" edit permissions and access to files, and are inconvenient as they are. They are to become a shared editor that other forms can use too: first in the web panel, then a similar one in the terminal. The page Rules is to be improved later as well. Until then the present fields stay.

**Nothing of an event is logged,** nor the message of an error, which may repeat it.
