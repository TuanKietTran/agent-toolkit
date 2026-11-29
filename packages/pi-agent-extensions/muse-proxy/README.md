# muse-proxy provider for pi

Registers the `muse` provider, which lets pi use Muse (tools included) through a
[muse-proxy](https://github.com/uezo/muse-proxy) over its OpenAI-compatible
`/v1/chat/completions` API.

```sh
pi --provider muse --model muse
```

## Configuration

First match wins:

1. `PI_MUSE_PROXY_URL` (default `http://pi4:8766/v1`) and `PI_MUSE_PROXY_KEY`
2. `~/.pi/agent/muse-proxy.json`, mode `0600`:
   ```json
   { "baseUrl": "http://pi4:8766/v1", "apiKey": "<proxy api_key>" }
   ```

`PI_MUSE_PROXY_MAX_CHARS` (default 15000) caps one request; keep it at or below
the proxy's `max_message_chars` (16000 by default).

`PI_MUSE_PROXY_MAX_RECOVERIES` (default 4, `0` turns it off, values above 10 are
capped at 10) is how many times one turn may nudge or re-arm Muse before giving
up; see [Recovery](#recovery-when-muse-stops-following-the-work).

The key is the proxy's own `api_key` from `proxy.toml`, not a Muse credential.

## Behaviour and limits

- **Tools through plain conversation.** The proxy rejects client-supplied tool
  definitions, and Muse refuses a "harness" framing and does not run pi's
  tools. So the first message says "I'm working on my laptop and you are the
  brain while I act as your hands", lists pi's active tools as signatures, and
  asks for one line per action:
  `@@RUN {"name":"read","arguments":{"path":"/etc/hosts"}}`. The provider
  validates the name and required arguments, emits a real pi ToolCall, and pi
  runs it. The result goes back as `OUTPUT (read, ok): ...`. Text Muse writes
  before a request is shown as thinking. A malformed request is sent back to
  Muse for correction (up to two retries) before it is treated as an answer.
  A `<run>{...}</run>` block is accepted too.
- **Muse still has its own sandbox.** It follows the protocol when asked to be
  the brain for your laptop, but nothing enforces it: a question that needs no
  tool is simply answered. Without active tools the provider falls back to
  plain chat.
- **Recovery when Muse stops following the work.** Muse can say it cannot run
  commands, chat in prose mid-task, repeat itself, go quiet, drop the connection
  or get stuck on a long run. Every reply is checked (`recovery.ts`); a healthy
  one costs nothing extra, and plain prose that answers a question needing no tool
  is left alone. Otherwise the turn walks a ladder instead of failing:
  1. **Nudge** in the same chat: a short reminder of the protocol with one
     concrete `@@RUN` example for a tool that exists.
  2. **Re-arm**: a new Muse chat that opens with the protocol, your original task
     (and your latest message if it differs, such as a bare "continue"), a digest
     of the last 8 steps (one line each with OK/ERR and the result clipped to 300
     characters), the files touched and the working directory, the newest OUTPUT
     (up to 1200 characters) and "Continue from here with the next step". The
     whole message stays under `PI_MUSE_PROXY_MAX_CHARS`.
  3. **Back off and re-arm again** (20 s, the same wait as for a refusal) if the
     new chat fails too.
  4. **Give up** with an error that lists what was tried.

  What counts as a failure: `refusal` (Muse's canned "can't help you"; skips the
  nudge, since it sticks to a chat), `protocol-lost` (says it cannot run, execute
  or access something while tools exist; after a tool OUTPUT, asks you to run it
  yourself, says the output never came, or announces a next step without sending
  it; a `@@RUN` still malformed after its two format corrections), `looping` (the
  same call or the same reply twice in a row, counted across pi's tool loop since
  your last message), `empty`, and `transient` (connection drops: the usual
  5/15/30 s retries, then one re-arm).

  At most `PI_MUSE_PROXY_MAX_RECOVERIES` nudges plus re-arms are spent per turn
  (default 4: one nudge, then up to three re-armed chats), so a turn always ends.
  Progress shows live as thinking text, for example
  `↻ Muse lost the protocol (...), re-arming chat 2/4 ...`. Every chat a re-arm
  abandons is retired like any other (see Side-chat lifecycle). Limits: it cannot
  tell an off-topic answer from an on-topic one, and a deliberate repeat of the
  same call with nothing in between (polling) is treated as looping and nudged once.
- **Server-side history.** Muse keeps the conversation per `session_id` and the
  proxy forwards only the last user message. The provider keeps one Muse session
  per pi conversation and sends only the messages Muse has not seen. The first
  turn (and any turn after a rewind or pi restart) sends the tool list, pi's
  system prompt (clipped) and the history, newest messages first when it must
  be cut. Parallel tool results share the request budget evenly.
- **Attachments.** The proxy accepts text only (an image part gets a 400), so
  pi's images (a pasted screenshot, an image a tool returned) are turned into
  text before the request: a header with type and size, then what a describer
  read from the image. The default describer is macOS on-device OCR (a small
  Swift helper, compiled once into `~/.pi/agent/cache`), listing each text line
  with its rough position. Set `PI_MUSE_PROXY_IMAGE_CMD` to a command run as
  `<cmd> <image path>` to use any other describer (a vision model, say); its
  stdout replaces the OCR text. Muse therefore sees text, not pixels: it can
  discuss what the image says, not how it looks. Descriptions are cached by
  content hash and clipped to 6000 characters.
- **Latency.** Requests are non-streaming; expect roughly 6 to 20 seconds per
  turn, so tool loops are slow.
- Each pi conversation creates a Muse side chat; use the proxy only for this.
- **Side-chat lifecycle.** The provider tracks every side chat it starts.
  - *Quit, reload, `/new`, resume, fork:* all of them are retired, so a new
    conversation never resumes an old chat. Chats dropped mid-session (rewind,
    rotation after a refusal) are retired too.
  - *`/compact` (also automatic compaction):* the summary is requested as plain
    text with no tool protocol. When it succeeds, every related chat is retired
    and the next turn opens one new chat that starts from the summary. If
    compaction fails or is cancelled, the conversation's own chats stay and
    only the chat opened for the summary is retired.
  - *Limit:* neither muse-proxy nor the Muse Gadget SDK has a call that deletes
    a side chat, so "retired" means the extension forgets and never reuses it.
    Remove the leftovers in the Muse app. `reap()` in `index.ts` is the single
    place to add real deletion if the proxy gains it. `PI_MUSE_PROXY_DEBUG=<file>`
    logs each retirement.

## Setting up the proxy

See the muse-proxy README. Pairing uses the Muse Gadget SDK on a Linux machine
with Bluetooth LE, then the three credential files are copied into the proxy's
`state_dir`. Bind the proxy to a private interface (for example the Tailscale
address) and keep its `api_key` secret.

## Tests

```sh
node --test muse-proxy/*.test.ts
```

## Debugging

`PI_MUSE_PROXY_DEBUG=/path/to/file.jsonl` appends every request and reply
(session id, text sent, replies received) so a failing conversation can be
replayed. The file contains your prompts and tool output; delete it afterwards.
