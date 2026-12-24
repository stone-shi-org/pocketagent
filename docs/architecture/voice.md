# Voice

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### The live-listen utterance harness (PA-85)

Voice input has two modes: push-to-talk (a finger is down, so intent is
unambiguous) and **live-listen**, a continuously open mic that endpoints
utterances itself. The second one has no intent signal at all, and the
reported failure was exactly that: a non-speech sound — "not even a word" —
gets transcribed into a filler token and forwarded to a coding agent as a
prompt. Reproduced against the real service while building this: a 350ms
synthetic thump came back from this deployment's own default ASR model as the
word **"yeah"**, at confidence 0.19.

**Two filters were proposed on the ticket and both were rejected**, which is
most of why the code looks the way it does. A **minimum word count** ("at
least three words") fails in both directions: the most valuable utterances in
a hands-free session are one word — *yes*, *no*, *stop*, *approve* — and the
first invariant here is that nobody answers an approval for the user, so
voice is precisely how you would answer one without a keyboard; meanwhile "oh
yeah okay" is three words of pure filler. So `isAllFiller` tests whether
*every* token is filler rather than how many there are. A **lightweight LLM
classifier** puts a round trip on the critical path of every utterance
(immediacy is the whole point of the mode), needs an endpoint a standalone
install may not have, and when wrong it silently discards a real command.

Three layers, cheapest first, and each catches something the others cannot:

- **The audio gate** (`audio/vad.ts`) never uploads a byte. `speechThreshold`
  became an absolute *floor* rather than the whole rule: the effective
  threshold is a margin above a tracked ambient noise floor, so the gate
  self-calibrates instead of asking the user to hand-tune an absolute level —
  which is what PA-83's sensitivity slider exists to work around. A
  `minVoicedRatio` requirement is orthogonal to `minSpeechMs` and catches what
  a duration floor cannot: a transient with a long decay tail *spans* enough
  milliseconds while only a couple of frames were ever loud. `minSpeechMs` was
  deliberately **not** raised — a spoken "yes" is 300-400ms, so a floor high
  enough to reject a throat-clear rejects the single-word answers the feature
  is most valuable for. Two details of the ratio are load-bearing rather than
  tidy. Its denominator is **voiced + hysteresis-band frames**, never all
  frames: counting silent ones puts every *internal* pause in the denominator,
  so "run the tests" — long pause — "in watch mode" would be discarded as
  noise at a generous `hangoverMs`, which is exactly the setting a slow
  speaker picks. And a run is bounded by `maxSpeechMs`, because ambient energy
  above the *silence* threshold never starts the hangover clock at all — the
  endpointer would stay `speaking` forever, buffering audio without bound and
  holding a barge-in pause nothing could resolve. That bound is not a
  decay-into-allow timeout: it answers nothing and relaxes no gate, it only
  refuses to have an unbounded state.
- **The ASR's own confidence** (`voice/live-stt-client.ts` asks for
  `verbose_json`; LS-7 on the live-stt side). live-stt computed per-word
  confidence all along — `proto/livestt/v1/asr.proto`'s `Word` carries it and
  `transcribe_http.py` accumulated it — and its serializer dropped the field,
  so nothing downstream could read it. Same request, no added latency, and it
  is the model's own judgement about its own output rather than a second
  model's guess about the first one's text. It is **evidence, not a contract**:
  a live-stt predating LS-7 reports none, and the harness must read absent as
  "no signal" rather than as "low confidence", or a voice feature silently
  gets stricter against an older service and looks like a broken mic.
  Confidence is *not* comparable across live-stt's backends (whisper reports a
  mean over a word's tokens, parakeet a `min`), so a threshold is meaningful
  against either but does not transfer exactly — raised as an open question on
  LS-7 rather than papered over. Because a backend swap is therefore
  *expected*, values outside `(0,1]` are discarded as no-signal rather than
  trusted: a backend reporting log-probabilities would otherwise put every
  mean under the drop threshold, and a perfectly working microphone would
  transcribe fine and send nothing at all — a silent, total failure no test
  would notice.
- **Text rules** (`audio/utterance-harness.ts`) — a filler-token set, an
  all-tokens-are-filler test, and the enumerable non-speech repertoire
  whisper-family decoders emit. Matched on the **whole** normalized utterance,
  never as substrings, for the reason `voice-commands.ts` already records:
  "thank you for fixing the tests" is a real instruction. This layer is not
  redundant with confidence, and the evidence is concrete: whisper returns
  `[BLANK_AUDIO]` for digital silence at confidence **0.79**, so a
  confidence-only filter sends it straight on. The words-per-second check
  belongs to this layer too, and it is measured against the endpointer's
  **voiced** span (`RecordedUtterance.voicedMs`) rather than the uploaded
  audio's length: both other measurements fold in up to `hangoverMs` of
  trailing silence, which is the dominant term and made the check essentially
  never fire on the short blips it was written for.

**"yeah" drops but "yes" sends**, a deliberate asymmetry on the reporter's own
evidence — PA-85 names "oh, yeah, hum" as what STT invents out of sounds that
were not words. A deliberate "yeah" is sacrificed; "yes" is the word to say
when you mean it, and also the one that answers an approval.

**The verdict is three-way, and that is the part worth defending hardest.**
Any threshold will eventually reject something a human meant, and a silently
dropped command is the worst available failure: no feedback, so the user
concludes the mic is dead and repeats themselves louder. So `send` goes
through unchanged, `drop` is discarded *with a visible reason*, and
**`review` is parked in the composer** — reusing PA-82's review-before-send
affordance rather than inventing a second one. That gives the thresholds an
honest tuning story: too tight degrades to "you have to tap send" rather than
to "your words vanished". The review handoff is a list of counter-keyed items
consumed as a **high-water mark**, which is the third design and the only
correct one: comparing by text swallows a genuine repeat (exactly what someone
does when they think they were not heard), and treating the counter as
"append one item" loses an utterance whenever two parks resolve in the same
React batch, while keying the effect on the counter alone re-appends
everything on any remount — a desktop tab switch, or crossing the layout
boundary that swaps the whole shell. It deliberately does not focus the textarea,
unlike push-to-talk's own review path: that one follows a tap, whereas this
fires at any moment in a hands-free session, and popping the on-screen
keyboard unasked is the wrong thing to do to someone not holding the phone.

**Barge-in is two-stage, and fixing it mattered more than the bug the ticket
was filed about.** `onSpeechStart` fires on a raw RMS crossing with no
transcript involved, and it used to call `stop()` and send `interrupt` — so a
cough while the agent was talking *destroyed a turn in flight*. A harness that
only filtered the prompt path would have left the more destructive path
untouched. Now the fast, reversible half happens immediately
(`TtsPlaybackQueue.pause()`, which is what makes barge-in feel responsive) and
the irreversible `interrupt` waits for the verdict: a real command commits it,
junk calls `resume()` and the reply carries on. `pause()`/`resume()` are
deliberately distinct from `stop()`, which PA-83 made a *durable* mute for its
own good reasons — a stop must never be downgradeable to a pause, and
`resume()` must never revive one.

Because every restart path is now gated on a `pumpActive` flag, **that flag's
lifetime is the fragile part**: `pump()` clears it in a `finally` and `stop()`
clears it outright, because `playChunk` can genuinely throw (an
`AudioContext` past Chrome's ~6-per-page limit is reachable — `DesktopShell`
keeps every session tab mounted with its own queue — as is `createBuffer` on a
bad `sampleRateHz` off the wire), and a leaked flag means the talk-back is
permanently silent for the life of the page with no way back. A suspended
context's `resume()` is raced against a timeout for the same reason: on iOS it
can stay pending indefinitely, and that `await` sits inside the pump.

Every path that ends a listening session or a run resolves the pause, and that
set is larger than it looks: the six verdict/error exits in `onUtterance`, a
VAD-level discard (`onSpeechDiscarded` — which fires *no* utterance, and which
the Tier 1 gate makes more frequent, so missing it left the reply paused
forever), and a mic that dies mid-utterance (`onError` stops locally rather
than waiting for `voice_mode_changed` to round-trip through a socket that may
be down for the same reason the capture died). `pause()` puts the interrupted sentence back
at the head of the queue, so resuming replays that sentence rather than losing
it (`AudioBufferSourceNode` has no resume-from-offset, and re-hearing one
sentence beats silently skipping it).

**The harness runs in the browser, not the server.** The route forwards
`words`/`durationSec` verbatim and judges nothing, because the other half of
the evidence is client-side — the endpointer's measured voiced span, and
whether the talk-back is currently playing. Splitting the decision across two
processes would mean neither could see all of it. It also keeps push-to-talk
honest: a server-side filter would drop "oh" for someone who deliberately held
the button down and is owed whatever they said.

Known limitation: the thresholds are fixed, well-commented constants rather
than settings. PA-83 already added two voice knobs, and the adaptive noise
floor is partly an attempt to stop needing the first one — a third knob should
wait until the fixed values are shown wrong on real hardware. None of this was
verifiable against a real microphone in the environment it was written in (the
same limitation `vad.ts`'s own header records), so the unit tests carry
recorded real-service output and real-device testing is the acceptance
evidence.

### The spoken-summary tag (PA-84)

Talk-back used to narrate the reply verbatim, code fences and all. A
voice-enabled turn now asks the model for a short spoken paraphrase wrapped in
`<speak>…</speak>` (`SPOKEN_SUMMARY_INSTRUCTION`), the TTS pipeline speaks only
that, and the chat still shows the written reply. Three decisions carry it.

**The tag is requested *first*, and that is a latency constraint rather than a
style choice.** PA-20 speaks each sentence as it streams, so a paraphrase
written *after* the reply could not be spoken until the turn's last token —
total silence then a summary, on exactly the multi-minute turn where a
hands-free user most wants to know what is happening. A spoken lede keeps the
immediacy, and it lets `SpokenTextExtractor` answer "is this a tagged reply?"
from the first few characters: text is held only while it is still a *prefix*
of `<speak>`. A model that emits the tag late therefore gets both halves
spoken, with the markup stripped rather than pronounced — the accepted cost of
not buffering every reply on the chance a tag shows up later.

**The instruction is prompt text for most backends, and an ACP system-prompt append
for `agy` (PA-185).** Originally (PA-84), no coding-agent path had system-prompt
plumbing at all (only `planner/chats.ts` built one, and Pocket Agent chats had no
talk-back); an adapter's `buildCommand().args` never reaches a structured session,
since `SessionManager` forwards only `executable`/`env` and each backend builds its
own argv, so a CLI `--append-system-prompt` would only affect the *terminal*
transport, which has no talk-back either; and the Claude SDK's `systemPrompt` option
is fixed when `query()` is called, making it spawn-time and unable to follow a
mid-session voice toggle. So the seam for `claude`, `codex`, `opencode`, and `pi`
stays `ws/index.ts`'s `case 'prompt'` — one chokepoint already composing server-side
text for the attached-image note — gated on `isVoiceModeEnabled` and placed *above*
`promptQueue.submit` (because a queued prompt is re-sent from its persisted text
verbatim). `SUBAGENT_RESULT_TRAILER` (PA-76) is the same append-then-extract shape.

**The `agy` exception (PA-185):** `agy acp` advertises
`agentCapabilities._meta.antigravity.systemPrompt.append: true` in `initialize` and
accepts `_meta: { antigravity: { systemPrompt: { append } } }` on `session/new` and
`session/resume` (silently ignoring it on `session/prompt`, verified live against
`agy acp` v1.5.14). When that capability is present, `ws/index.ts` skips
`appendSpokenSummaryInstruction` for `AgySession`, keeping `user_prompt` events and
agy's own `transcript.jsonl` completely free of instruction text, and `AgySession`
reconciles the system-prompt append lazily right before each `session/prompt` from
`config.voiceSpokenSummaryEnabled && sessions.isVoiceModeEnabled(id)`:
- **OFF → ON:** same-process `session/resume` with `_meta` (~3 ms, no process
  respawn, no `session/close`), which updates `systemPrompt.append` for the next
  turn and leaves any running background `run_command` alive.
- **ON → OFF:** same-process `session/resume` alone does not clear a prior append
  (neither omitting `_meta` nor `append: ""` clears it), so clearing requires
  same-process `session/close` + `session/resume` omitting `_meta` (~3–4 ms, no
  process respawn, no server-restart system notice in `transcript.jsonl`, re-applying
  model/mode if needed). Because `session/close` terminates session background tasks,
  it only runs when `inFlightToolCalls.size === 0`; if a background command is in
  flight, clearing is deferred until the next idle turn (`VoiceTtsService` is already
  cancelled/off and `Transcript.tsx` strips `<speak>` unconditionally).
- **Queued prompts (`promptQueue`):** because `AgySession` evaluates
  `shouldAppendSpokenSummary()` at delivery time inside `runTurn()`, a prompt parked
  by `PromptQueueService` still runs with the system-prompt append when voice stays
  on, and if voice is toggled between queueing and delivery, the **delivery-time**
  voice state governs — matching `VoiceTtsService`'s own delivery-time gate (no
  wasted `<speak>` after toggle-off, and clean `<speak>` if turned on while waiting).
- Older `agy` binaries that do not advertise `systemPrompt.append: true` fall back
  to the PA-84 per-prompt path in `ws/index.ts`.

**An absent tag speaks a filtered reply, never silence.** Skipping speech would
be indistinguishable from a dead microphone — PA-85's own reasoning — and would
make this feature's non-compliance look like broken hardware, so
`SpokenTextExtractor`'s fallback mode speaks the prose with the unspeakable
parts removed: fenced code, inline code that is not a bare word, tables, URLs,
paths and markdown furniture. That half needs no model cooperation, which is
why it is unconditional and why `voiceSpokenSummaryEnabled` only governs
whether the *instruction* is appended — turning it off stops adding text to
prompts, it does not restore narrating code.

The grammar lives in `packages/protocol/src/spoken-text.ts` because both sides
read it: the server decides what to speak, the browser decides what to hide
(`stripSpokenSummary` at render in `Transcript.tsx`, `stripSpokenSummaryInstruction`
in `transcript.ts`'s `user_prompt` case). Same rule as `cron-expr.ts`. Stripping
is *presentational* for an assistant reply and *reducer-level* for a prompt, and
the asymmetry is deliberate: `text_delta` accumulates, so stripping on the way
in would drop a half-arrived `<spea` and then concatenate its `k>` onto
already-stripped text, corrupting the reply for the rest of the turn. A
`user_prompt` arrives whole, so it has no such state to break.

**A tag inside markdown code is a mention, not a tag.** Both sides find tags through one
`SpeakTagScanner` (`spoken-text.ts`), which ignores `<speak>` inside an inline span or a fence.
Before it, prod session `Axd2XlzNSf5d` — a reply *explaining* this feature — wrote
`` `<speak>` `` with no closing tag, and the chat cut the reply off at that backtick (492 of
8,452 characters shown) while the extractor would have read everything after it aloud as the
summary. And an unclosed block is hidden only while `stripSpokenSummary(text, { streaming })`
says the reply may still close it: once finished, it is shown, because a message cut off with
no sign anything was cut is the worst way this can fail.

**Hidden is not the same as unreachable.** The paraphrase is the one thing in a
turn that exists *only* as sound: stripped from the reply, gone after playback.
So an assistant message that carried one gets a small speaker button beside
"Copy answer" that expands the spoken text (`extractSpokenSummary`, the
disclosure in `Transcript.tsx`) — collapsed by default, because it must not
compete with the reply, and plain text rather than markdown, because it is the
exact string the synthesizer was handed. It is deliberately *not* offered when
the model wrapped its whole reply in the tag: the empty-bubble guard already
put that content on screen, so the toggle would expand to a duplicate of the
message above it. Without this there is no way to answer "what did it actually
say?", which is the first question a mis-tuned paraphrase provokes.

Two consequences worth knowing. The tag reaches the agent's *own* on-disk
transcript (for `claude`, Claude Code writes that file and this app never
rewrites it), so "TTS-only, discarded after playback" was never available —
hiding it at render is the entire mechanism, and `stripSpokenSummary` shows the
tag's content rather than an empty bubble if a model wraps its whole reply.
And because the tag is meaningful, text this app did not author can carry it — a
webhook prompt built from a Jira ticket, a file the agent echoes. The worst case
is the speaker saying attacker-chosen words rather than anything executing, and
the fallback path speaks reply text aloud regardless, so this is documented
rather than defended with a per-turn nonce fence.

`SpokenTextPipeline` owns the extractor and the `SentenceChunker` together so
one `reset()` clears both. That is load-bearing, not tidiness: an extractor left
mid-fence by a stop or an interrupt would swallow the *next* turn's whole reply
and present as talk-back dying for good, which is the shape of every PA-83 bug.
Real-device testing is the acceptance evidence here too, for the reason PA-85
records.

**Untagged text is held until the turn settles; tagged text is spoken at once**
(PA-89). A turn is not one reply — a tool-using turn is several LLM round trips,
and the content of a round trip that ends in tool calls is the model thinking out
loud. `planner/chats.ts`'s `driveLoop` streams that content as `text_delta` and
then never emits it as a `text` event at all, so on prod chat `83251c3c` the only
trace of "I need to fetch the URL…" was the speaker saying it. Worse, speaking it
*latched* the extractor: the mode decision is made on the first delta and held for
the pipeline's life, so an untagged scratchpad put the whole turn in fallback and
the final reply's `<speak>` summary was ignored in favour of narrating the written
answer — the exact failure PA-84 exists to prevent, reintroduced through a path
PA-84 never saw.

So `SpokenTextPipeline.push` returns tagged sentences immediately and *holds*
untagged ones, releasing them on `flush()` and dropping them on `reset()` — and
`tool_use` is now a plain `reset()` in both `VoiceTtsService` and
`routes/planner.ts`. Three things follow. PA-84's tag-first latency property is
untouched, because a `<speak>` lede still streams the moment it closes. Nothing
needs retracting from the browser's playback queue, which is what makes the
pump deliberately *untouched* by `tool_use`: cancelling it would also kill a
legitimate lede, and cut it off mid-word if it had already started playing —
the first cut of this fix did exactly that, and needed a matching
`ttsQueue.stop()` in both pages to work at all. And a model that ignores the
instruction entirely has its reply spoken starting at turn end rather than
sentence-by-sentence, which is the accepted cost: the alternative needs a second
signal telling the browser which audio to discard, and it guesses wrong in
precisely the compliant case.

**A Pocket Agent turn's audio is bound to the request that produced it, and the
drain budget is therefore load-bearing** (PA-89). A coding session's talk-back
rides a WebSocket that outlives the turn; a planner turn has only *this*
request's SSE stream, so when the generator ends, any sentence still being
synthesized is racing the response closing — and `SseStream.write` silently
no-ops once it has. `ttsDrainBudgetMs` (`routes/planner.ts`) is how long the
response is held open for that, and it **scales with the pump's queue depth**
rather than being one number: a compliant `<speak>` summary is one or two
sentences, but an *untagged* reply is held in full and released in one go at
`turn_complete`, onto a pump that synthesizes strictly serially — so a flat
budget generous enough for the second case would pin the response open for
minutes when one sentence is outstanding and the voice service has wedged. It
was a flat 5s, which is shorter than a single synthesis: live-stt on a CPU backend takes ~9.5s for a one-sentence summary
(measured on this deployment), so the summary was *always* dropped — no error,
no log, just silence. It went unnoticed only because untagged scratchpad text
used to be spoken mid-turn, early enough to land before the close; removing that
above is what exposed it. Two rules follow. The budget must stay well clear of the
queue it is given (a test pins it against the measured figure at several queue
depths, and against the hard cap), and **a discarded chunk must log** — this is the one TTS failure with no exception behind it, and
silence is indistinguishable from a dead speaker, which is the failure PA-85's
invariant is written against. The bound itself stays, because
`LiveSttClient.synthesize` puts no timeout on its `fetch`: this is PA-68's "a
wedged network call is nobody's decision", not the approval no-decay rule.
`TurnTtsPump.pendingSentences` is what the budget reads, so its count is
load-bearing in both directions — leaking one holds a socket open for a pump
with nothing to do, losing one truncates audio. It is released in a `finally`
that also **swallows a throwing chunk sink**: `queue` is the chain every later
sentence is appended to, so letting a failed write reject it skips all of them
*and* the `done` marker, stranding the drain until its budget expires. That one
is asserted by a test that fails without the guard.

### Gemini Live as a per-agent live-stream provider (PA-96)

A Pocket Agent can use **Gemini Live** instead of the live-stt pipeline for live mode,
chosen per agent (`planner_workspaces.live_provider`, `'pipeline' | 'gemini-live'`, default
`pipeline`, beside `default_model_id` for the same "real multiple agents" reason). Coding-agent
sessions are untouched. **While live mode is on, Gemini Live *is* the chat's model**, not a relay
in front of the planner LLM: it hears the user, speaks its own replies, and calls the agent's
existing planner tools. So none of the PA-84/85/89 machinery is on that path (`<speak>`, held
untagged text, the TTS drain budget, the utterance harness, live-stt). Server:
`planner/gemini-live.ts` plus the `// ---- Gemini Live` block in `planner/chats.ts`; wire types:
`packages/protocol/src/gemini-live.ts`; browser: `audio/gemini-live.ts` (controller, DOM) over
`audio/gemini-live-protocol.ts` and `audio/pcm-stream.ts` (pure, tested).

**Browser-direct with a constraint-locked ephemeral token, decided on the ticket** (the server
relay was the documented alternative; see the exploration doc). The AI Studio key is a
`secret-box` ciphertext in `settings` (`planner_gemini_api_key_enc`), with no reveal route; a
blank save keeps it and `clearApiKey` removes it. `POCKETAGENT_SETTINGS_ENC_KEY` unset makes
the feature unavailable without failing the boot. `POST /api/planner/chats/:id/live/token` mints
a **single-use** token (1 minute to open, 30 to use) whose `bidiGenerateContentSetup` holds the
model, audio-only output, the system instruction (live rules, persona, top-K memories) and the
exact `toolsFor(workspaceId)` list. It is refused unless the chat's agent is set to
`gemini-live`. Four things about the real service were found empirically and shape the code:
- **No `fieldMask`** locks every field of the setup: a client `setup` naming another model or
  instruction is overridden.
- **Resuming consumes a token use, and a client-supplied resumption handle is silently
  ignored.** So every reconnect (`goAway`, dropped socket) mints a fresh token with the handle
  baked in (`resumeHandle`), and a resumed token carries no seed history.
- Tool schemas pass verbatim as **`parametersJsonSchema`**: all built-in tools were accepted,
  so there is no conversion layer.
- **`turnComplete` arrives right after a `toolCall`, before it is answered.**
  `LiveTurnTracker` therefore closes a turn only after the reply that follows the tool.

**The tool bridge is the approval gate, shared rather than copied.** `gateToolCall` is the
single "may this run?" for both `processToolCalls` and `runLiveToolCalls`: unknown/disabled
(global and per agent), remembered decisions, yolo, `skipToolApprovalsEnabled`. So is
`applyApprovalDecision` for resolving one. A call needing approval is parked as a
`PendingLiveToolCall` in the **same `pendingTurns` map**, which is what makes PA-69's drain,
the chat's `busy` flag and chat deletion cover it for free. It has no LLM continuation: Gemini
is answered at once with `LIVE_AWAITING_APPROVAL_MESSAGE`, so no synchronous tool response is
held across its ~10-minute socket. After `POST .../approvals/:id` the result is persisted and
the page relays it to Gemini as `clientContent`. The persisted `tool_use.id` is minted
server-side (`live_<uuid>`) because Gemini's ids restart per session and would collide in a
long transcript.

**One model drives a chat at a time.** `busyWithPlannerLoop` refuses the token, the bridge and
transcript writes while a planner turn is running or parked (live work is counted separately in
`liveWork`, so a second Gemini call is not refused by the first). A parked live approval blocks a
typed message exactly as a parked planner approval does. Subagent **wake turns are deferred, not
dropped**, while a chat has a live session (`liveSessions`, released by `POST .../live/end` or a
10-minute activity TTL), because a wake runs the planner LLM.

**The transcript is the ordinary event log.** `POST .../live/transcript` takes a deliberately
narrow shape (`userText`, `modelText`, `turnComplete` with Gemini's `usageMetadata` tokens) and
writes `user_prompt`/`text`/`turn_complete`. The page can report what was *said*, never a tool
event; those are written by the bridge from the gate's own decisions. A reopened chat replays
through `applyEvents`, and turning live mode off hands the same history to the planner LLM.
Before resolving a live approval the page flushes what Gemini said while waiting
(`flushSpeech`), so that line lands before the result.

Browser details. Playback is **not** `TtsPlaybackQueue`: Gemini sends dozens of ~40ms chunks per
second, and chaining them on `onended` clicks between every one. `StreamingPcmPlayer` schedules
them on the audio clock instead (`scheduleChunk`). Mic audio uses `StreamingResampler`, because
resampling each 128-frame worklet quantum independently buzzes at the quantum rate. A dead socket
turns the mic indicator off (PA-83), and there are at most three resume attempts. The idle
auto-off defaults to 5 minutes, because Gemini bills audio for as long as the socket is open.
Typed messages go to Gemini (`realtimeInput.text`) while live. The disclosure is present on every
visit to a chat whose agent uses Gemini Live, as a standing ⓘ beside the toggle rather than a
banner (PA-131): its text opens on hover where hover exists and on tap everywhere, since iOS has
none. The ⓘ turns warning-coloured when no usable key is configured, so a disabled toggle never
reads as a broken one.

Known limitations: images cannot be sent while live. Resume-after-`goAway` is exercised by the
unit suite and was verified against the service in a spike, but a real `goAway` is not forced by
the demo. Subagent completion notices are not spoken to Gemini; they wake the planner once live
mode ends.

## Invariants

- **A live-listen utterance is never silently discarded, and barge-in commits
  only after the harness has judged it** (PA-85). The mic is open with no
  intent signal, so a filter is unavoidable — but the filter's own mistakes
  must be visible and recoverable, which is why the verdict has three values
  and not two: `drop` always names a reason in the UI, and the borderline case
  is *parked in the composer* rather than thrown away. A silently dropped
  command reads as a dead microphone, which is a worse failure than the filler
  prompt the harness exists to stop, and it is the failure a two-valued filter
  inevitably produces. Two things follow and must not be quietly reverted. The
  audio gate may only ever get *stricter* than its configured absolute
  thresholds (the adaptive noise floor is a `max`, so a quiet room behaves
  exactly as it did before), and `minSpeechMs` must stay low enough to admit a
  spoken "yes" — rejecting short utterances by duration, or by a word count,
  breaks answering an approval by voice, which is the one thing the first
  invariant says must always be the user's own act. And `onSpeechStart` must
  never send `interrupt` on its own: it fires on a raw energy threshold with no
  transcript, so the only irreversible action it may take is none —
  `TtsPlaybackQueue.pause()` is reversible, `stop()` plus `interrupt()` waits
  for a verdict. Before that split, a cough destroyed a turn in flight.
  Asserted in `apps/web/src/audio/utterance-harness.test.ts` (including
  recorded real-service output, where this deployment's own model transcribed a
  350ms thump as "yeah" and whisper returned `[BLANK_AUDIO]` at confidence
  0.79) and `playback.test.ts`.
- **A voice turn's reply is always spoken as *something*, and never as code** (PA-84),
  **and never before the turn has proved it was the reply** (PA-89).
  The `<speak>` tag is a model's cooperation, not a contract, so an absent tag must fall
  back to speaking the reply with its unspeakable parts stripped — never to silence,
  which is indistinguishable from a dead microphone and is the failure PA-85's own
  invariant is written against. That is why the filter half of
  `SpokenTextExtractor` is unconditional and `voiceSpokenSummaryEnabled` governs only
  whether the *instruction* is appended: the knob can stop text being added to prompts,
  it may never restore narrating a code block. Three things hold the rest up. The tag
  must keep being requested **first**, or talk-back stops being incremental and goes
  silent for the length of a turn. For `claude`, `codex`, `opencode`, and `pi` (and
  older `agy` binaries that do not advertise `_meta.antigravity.systemPrompt.append`),
  the injection must stay **above** `promptQueue.submit` in `ws/index.ts`, because a
  queued prompt is re-sent from its persisted text verbatim and would otherwise lose it
  on exactly the deferred path — and `appendSpokenSummaryInstruction` is idempotent so
  that re-send cannot stack copies. **Exception (`agy`, PA-185):** when `agy acp`
  advertises `_meta.antigravity.systemPrompt.append: true`, `ws/index.ts` skips
  per-prompt injection and `AgySession` reconciles `_meta.antigravity.systemPrompt.append`
  right before `session/prompt` from delivery-time state (`voiceSpokenSummaryEnabled &&
  isVoiceModeEnabled`) — using same-process `session/resume` for OFF → ON and
  `session/close` + `session/resume` for ON → OFF only when `inFlightToolCalls.size ===
  0` so background commands are never killed. And `SpokenTextPipeline.reset()` must
  clear the extractor *and* the chunker:
  an extractor left mid-fence by a stop swallows the next turn's whole reply, which is
  the PA-83 shape of bug. PA-89 adds the fourth: untagged text is **held** by
  `SpokenTextPipeline` until `flush()`, because mid-turn there is no way to tell the
  reply from a model narrating its way to a tool call — and a round trip that ends in
  tool calls is never emitted as a `text` event at all, so the speaker was the only
  place that scratchpad ever appeared. `tool_use` therefore drops the held text and
  **must not cancel the pump**: tagged content has already been judged and may
  already be playing, and PA-84's tag-first rule exists precisely so it is. Asserted in
  `apps/server/tests/voice-spoken-text-extractor.test.ts`, `voice-spoken-text.test.ts`,
  `voice-tts-service.test.ts`, `agy-session.test.ts`, and `websocket.test.ts`.
- **A Gemini Live tool call gets exactly the planner's own gate, and Gemini can never approve**
  (PA-96). The bridge request carries calls only. Whether each runs is `gateToolCall`, the same
  function `processToolCalls` uses, and resolution is the same `applyApprovalDecision`. Gemini
  is given no approve tool, and its instruction says a spoken "yes" is not an approval. There is
  no timeout on a parked live call, which sits in `pendingTurns` so a restart refuses while it
  waits. The API key never leaves the server: no reveal route, not in any response, not in any log
  line (the mint is logged by chat id only). The browser gets a single-use token locked to the
  server's own setup, with no `fieldMask`, because a mask would unlock whatever it does not name.
  Asserted in `apps/server/tests/gemini-live.test.ts`, and end to end by `pnpm demo:gemini-live-ui`.
