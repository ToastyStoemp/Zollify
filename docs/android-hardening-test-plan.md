# Android hardening (6.0) - manual test plan

The native half of 6.0 (SecureStore plugin, manifest, network and backup
rules, Updater and FileShare changes, WebView settings) was written without an
Android SDK and has not been compiled or run. Run these on three devices:

- **A** a current phone (Android 14-16), `full` flavour
- **B** an Android 7-9 device, `compat` flavour
- **C** a myPOS Carbon, `carbon` flavour

Before each run, have the previous APK (5.x) and a debug build of 6.0 at hand.
`adb logcat | grep -i -E "zollify|capacitor|SecureStore"` shows the plugin's
errors; This device -> Send diagnostics shows the web layer's `secure store:`
lines.

## Build

1. Each flavour builds: `./gradlew assembleFullRelease assembleCompatRelease assembleCarbonRelease` (and the CI job on `chore/lint-ci`). Expect no new warnings beyond deprecations in `MainActivity.java`.
2. `aapt dump permissions` (or Android Studio's merged manifest) per flavour matches the table in the PR: carbon has no `REQUEST_INSTALL_PACKAGES`; nothing else changed.
3. `aapt dump xmltree app.apk AndroidManifest.xml`: `allowBackup=false`, `fullBackupContent` and `dataExtractionRules` set.

## Upgrade with unsynced sales (most important)

4. On A, B and C: install 5.x, sign in, enable the shared till with one colleague added, unlock once online as that colleague. Go offline (flight mode), make 3 sales.
5. Install 6.0 over it (no uninstall). Start it - still offline.
   - Expect: the till opens signed in, the 3 sales are in history, the badge shows 3 unsynced.
   - The colleague can unlock offline with their PIN.
6. Go online. Expect: the 3 sales sync; This device -> diagnostics has no `secure store: unavailable` line; the session survives a restart (proves the refresh token was moved and the rotated one saved).
7. `adb shell run-as com.phuongninjin.zollify cat shared_prefs/zollify_secure_store.xml` (debug build): values are base64 ciphertext, no readable token. In Chrome devtools (debug build) `localStorage.getItem('zollify.refreshToken')` is null.

## Fresh install and offline start

8. Uninstall, install 6.0, sign in. Kill the app, turn on flight mode, start it: the till opens from the device (no sign-in screen).
9. Reboot the device, do not unlock anything else, start the app: it starts without asking for a PIN or password (Keystore key has no user-authentication requirement).

## Shared till offline unlock

10. Online: unlock as a colleague with PIN. Offline: lock, unlock as them again - works. Enter a wrong PIN 5 times - "needs a connection". Online unlock clears it.

## Sign-out

11. With 0 unsynced: Sign out. Expect a dialog that says the account's data is removed from the device. Confirm. Then (debug build, devtools -> Application) no `zollify_<account>_*` IndexedDB, no `zollify.till.*`, no `zollify.manifest.*`; `cache/shared` is empty (`adb shell run-as ... ls cache`).
12. With unsynced sales offline: Sign out. Expect "Not synced yet" with **Sync first** / **Sign out, keep them here**. "Sync first" keeps you signed in. "Keep them here": sign-in screen; a toast says N changes wait. Sign in to the same account: the N changes sync.

## Device removal

13. Device D signed in, online, nothing unsynced. From another device remove D (Settings -> Devices). Within a sync interval D goes to the sign-in screen; its data is gone (as in 11).
14. Same with D offline and 2 unsynced sales; remove D; bring D online. Expect: sign-in screen, toast "2 changes ... kept here, locked"; sign in to the same account: they sync. Data was not deleted.
15. Same with D switched off at removal: start D online. Expect the same as 13/14 (the refresh answer says `removed`).
16. Remove one colleague from a shared till (not the device): only they disappear from the lock screen; the device stays signed in, data intact.

## Network

17. On the sign-in screen type `zollify.example.com` -> becomes `https://zollify.example.com`. Type `http://zollify.example.com` -> refused with the https suggestion.
18. Release 6.0: type `http://192.168.x.y:8787` -> "connects only over an encrypted connection". Debug 6.0 / 5.x: the "This connection is not encrypted" box; Cancel keeps you on the form, "Connect without encryption" proceeds.
19. A 5.x device configured with `http://<public host>`: after the update the address reads `https://...` and syncs.
20. Card payments on each flavour (SumUp on A, myPOS Glass on A, GO2 over Bluetooth on B, on-device payment on C): unchanged.

## Self-update

21. Publish a 6.0.1 to the server's APK folder. On A and B: Settings -> This device -> check -> download -> install: works.
22. Tampered: point a debug build at a test server whose `/api/updates/latest` publishes a wrong `sha256` for the flavour (or that serves a different APK than the one hashed). Expect: "does not match its published SHA-256 - discarded", nothing to install, `cache/updates/` empty. Then swap `cache/updates/update.apk` (debug, `run-as`) after a good download and tap Install: "changed since it was checked - discarded".
23. A server without the hash (5.x server): the app says the server must be updated first; no download happens. A 5.x app on a 6.0 server still updates (it ignores the extra field).
24. Carbon: no self-update UI (unchanged); the APK has no install-packages permission.

## Files and hardware

25. Share a receipt (PDF) and open a ticket: works; the file is in `cache/shared/`. Export a backup (large ZIP): saves.
26. Product photo from the camera (catalogue): works (Pictures/ provider path).
27. Bluetooth label printer pairing on A and B; myPOS GO2 terminal pairing on B; thermal printer on C.

## Backups

28. Android 7-11 (B): `adb backup -f z.ab com.phuongninjin.zollify` -> backup is empty (or refused).
29. Android 12+ (A): `adb shell bmgr backupnow com.phuongninjin.zollify` reports nothing to back up; a device-to-device transfer to a new phone brings the app without data (sign-in screen).
