# HomeStream Music & Books over SMB

This optional service presents `Music/<profile>/<artist>/<album>/<track>` and `Books/<profile>/<author>/<book>` on the HomeStream host.
It reads the existing music and books mounts and SQLite database, and keeps only a short-lived directory index in memory.
By default, NTLMSSP authentication is required using per-account `Password` entries in `accounts.json`. Anonymous guest browsing is disabled unless you explicitly opt in with `HOMESTREAM_SMB_ALLOW_GUEST=1`. The shares are read-only.

Set the four environment variables in the Compose file. The SMB config directory must contain `accounts.json`,
readable by UID 1001 and protected from other users (e.g., `chmod 0640`). Add an entry to opt a profile in. Username is the folder name:

```json
[{"ProfileID":"homestream-profile-id","Username":"mirelle","Password":"change-me"}]
```

Each authenticated user sees only their configured profile folder. Explicit guest mode exposes all opted-in folders. Keep the profile list and passwords outside source control. Restart the service after changing passwords; removing an entry immediately prevents new directory opens.
Note: on WAL-mode SQLite databases, opening `mode=ro` on a strictly read-only mount fails if SQLite cannot create or map `-shm`; point `HOMESTREAM_STATE_PATH` at a consistent snapshot directory or checkpointed database rather than exposing the full live state directory read-write.
Start with `docker compose --profile music-smb up -d --build` from this directory.
Connect to `smb://<HomeStream LAN IP>/Music` with the configured username and password (or as Guest only if `HOMESTREAM_SMB_ALLOW_GUEST=1` is explicitly set). Keep TCP 445 on the trusted LAN.
Do not forward it to the internet.

Remove an entry to opt out. Replace the file atomically so active requests never see a partially written file.
Existing open files can finish reading. Collection membership updates appear on new directory opens after up to
15 seconds plus any directory caching by the SMB client. Stop the sidecar to disable the whole feature.

For Finder Network discovery on a Linux host with Avahi, install
`homestream-music.service` in `/etc/avahi/services/` while the SMB sidecar is enabled.
Publish it only on the LAN interface that serves TCP 445. Remove the service file
when disabling the sidecar. Finder lists the server as **HomeStream**, with
**Music** inside it after connecting with the configured credentials.

Run `./test.sh` to test and compile the service with the same dependency patches used by the container build.
