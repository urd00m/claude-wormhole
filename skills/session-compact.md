# Compact a Codex session

Use for user-requested compaction of an existing Wormhole Codex
session. Keep the same Slack thread and native session ID.

1. Identify the target thread, native session ID, workdir, provider
   home, model, and Codex executable. Check that the thread has no
   active turn, queued delivery, or resident worker.

2. Tell the user the target thread needs to stay quiet during
   compaction. Save the original binding and an opaque transcript
   backup in a private, persistent recovery directory.

3. Start a dedicated, temporary Codex app-server over stdio using
   the same executable and provider home as Wormhole. Initialize
   the connection and resume the existing session. Verify the
   returned session ID and configuration match the target.
   Do not use the shared app-server daemon.

4. Send one native `thread/compact/start` request. Wait for the
   contextCompaction item to complete and its turn to finish
   successfully. An accepted request alone is not completion.

5. Close the connection and wait for the temporary app-server
   process to exit. Clean up this process on failure as well.
   Do not restart Wormhole or terminate shared Codex processes.

6. Verify the session can reopen using the same Codex executable.
   Resume it in another temporary process without starting a
   model turn, confirm its identity, then close that process and
   verify it exits.

7. Confirm the Slack binding, native session ID, workdir, provider
   home, launch configuration, and restriction records remain
   unchanged. Save the result, timestamps, and backup location.

Report success only after compaction, writer release, and reopening
are verified. If completion is uncertain, inspect the native status
before attempting another compaction.

Use native compaction without manually editing transcripts,
replacing session identities, or clearing restriction records.
Do not replay failed messages or send a test prompt automatically.
Do not restore an older transcript over newer conversation history.

Compaction reduces context size; it does not establish that a
provider error or rejection has been resolved.

New Slack messages arriving during compaction may encounter the
native writer lock. This command does not provide message queuing.
