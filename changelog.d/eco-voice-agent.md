### Added

- Talk with an agent by voice through its own model, with Cartesia speaking each sentence as the
  reply streams. Turn on Agent voice (Cartesia) in Settings → Voice, save a key named
  CARTESIA_API_KEY, then press the voice button in the chat. You can cut in at any time.

### Security

- OpenBot signs each tool result with a key the agent never sees and checks it before the agent gets
  the result. Each signed receipt goes to the tool's audit log, so a claim that a tool ran can be
  checked.
