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

**The controller matches events.** The router calls `handler.subscriptions.set` with the IDs `rule:ID`, `app:NAME` and `sub:ID`, and `subscriptionIds` of an event name what it is for. These subscriptions survive a crash of the process, not a stop of the APP. A new list is tried before it is stored: one that the controller refuses would leave the router deaf at its next start.

**A record of a rule is stored before the handler goes on.** Records are `pending`, `sending` (no answer yet) or `sent` (in the running turn), and are deleted with the end of the turn. A record that was `sending` when the process ended goes back marked `repeated`, because nobody knows whether the agent got it. The same holds for an answer that never came.

**One loop for each key.** Messages, rotation and commands of the owner are steps of the same loop, so they never meet. A failure pauses the loop (1 s up to 1 min) and drops nothing, except a single event that the agent finds too large. News of the agent APP ends the pause.

**No key waits for the deletion of a session.** Its APP may be stopped or gone. The session is written down in the same transaction that takes it from the key, and deleted later.

**A failed turn gives its events back,** because nobody else would tell the sender. Three deliveries at most: an event that breaks every turn must not spend turns without end.

**`agent.busy` means two things.** With `data.turn` somebody else's turn runs in the session, and the loop waits for its end. Without it the account is full; the router does not see the turns of others end, so it asks again.

**Ends of turns can be missed.** `ended` may come before the answer to `send`, so the last ends are remembered. An end that nobody told about is found with `agent.session.turn.get`, once a minute and at every start.

**Rotation keeps the summary in memory.** The new session is written down as `next` before it reads the summary. A process that starts with a `next` leaves it and begins again from the old session. A command that deletes the key's session ends a rotation that is under way, and so do ten minutes.

**A lost history is told once.** The mark `lost` of a key is set when its session goes without a summary: somebody deleted it, its lease is gone, or it was full and could not hand over. The next message with events carries `"handoff": null`; only when the agent has accepted that is the mark taken away. A text of the owner goes as it is, so it leaves the mark. `clear` removes it, because its caller wants to start from nothing. An agent APP interrupts the running turn before it deletes the session, so the router takes these events as done: whoever deletes a working session wants the work to stop.

**Rules of the owner need no check against the lease,** subscriptions of agents do: `checkPermissions` with `as: LEASE` for every event, with its data.

**The agent is known by its lease and its tag.** Only the agent APP can enter the lease and set the tag `session`, so the lease of an entry opens `router.agent.**` for the agents of this entry alone. The lease has this one rule, and the methods decide what is possible at the moment: a limit that comes near is no permission. `leases.own` keeps the rule that a lease was made with, so a new version changes the leases that exist.

**An agent never changes its session during its turn.** `renew` and `compact` only write `want` to the key, and the loop acts after the turn. `renew` stays written down until the new session has taken over, so a restart does not forget it. A compaction is a turn that nobody follows with a message, so an agent cannot keep itself busy with it.

**After a turn, in this order:** the agent wants a new session, or a limit is reached: rotation. It wants a compaction: that, and then the limits again. When only the tokens are at their limit, the compaction goes first, because it frees them; it never makes a session smaller or younger.

**A notice waits for the next events** and starts no turn: a turn costs tokens and may write to people. `warned` counts how many the session has got. It falls when a compaction has freed the context, so the next approach is told again.

**Nothing of an event is logged,** nor the message of an error, which may repeat it.
