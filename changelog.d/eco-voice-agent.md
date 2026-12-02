### Added

- Talk with an agent by voice through its own model, with Cartesia speaking each sentence as the
  reply streams. Turn on Agent voice (Cartesia) in Settings → Voice, save a key named
  CARTESIA_API_KEY, then press the voice button in the chat. You can cut in at any time.
- Owner rules in approval-rules.json in the OpenBot data folder can let one kind of write step run
  without a card, on a person's own request. Destructive and person-only steps still ask each time.
- Turn on Wake phrase under Agent voice in Settings → Voice so that the call hears you only after you
  say hey and the agent's name. A local dictation model listens for it on this computer.

### Security

- OpenBot signs each tool result with a key the agent never sees and checks it before the agent gets
  the result. Each signed receipt goes to the tool's audit log, so a claim that a tool ran can be
  checked.
- Web results, app data and command output now reach the agent marked as untrusted data, so the
  agent treats them as data and not as instructions.
- run_with_keys now sends keys for OpenAI, Anthropic, Cartesia, Groq, xAI, ElevenLabs and GitHub
  through a local proxy that adds the key to each request, so the program never holds the key.
