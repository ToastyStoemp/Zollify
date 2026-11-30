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

### App first, and the update banner (6.1)

`packages/platform/src/app-updates.ts` and `update-plan.ts`. A is a full/compat device on 6.0.x with a few unsynced sales; C is a Carbon. Publish the next APK (its `version.json` now has `webVersion` and `minSdk`) and the content of the same commit (`npm run publish:shell`) to the test server.

U1. Both on offer: start A. Within a minute: only the APK is downloaded (`adb logcat | grep -i capgo` shows no bundle download; Settings -> This device says "App 6.1.x downloaded - includes the latest content"). A slim banner at the top, under the status bar: "App update 6.1.x is ready - the app restarts to install it, about a minute. Sales and unsent changes are kept." with "Install update" and "Later".
U2. Not during a sale: open the till and add an item - the banner goes away within two seconds and the till's header, products and cart are where they always are (phone 412 wide, and a tablet in landscape). Empty the cart: it comes back. After a completed sale it stays away for two minutes. The customer display never shows it.
U3. "Later": the banner goes; Home shows one line "App update ... is ready to install" and the Settings tab has its dot. After the next sale is over (or half an hour) the banner is back; also after restarting the app.
U4. Install with unsynced sales and the network on: the button reads "Sending sales first..." for a moment, then Android's installer opens. With airplane mode: the installer opens at once and the banner says the changes are kept on the device. After the update, the sales are there and sync once online (`SELECT COUNT(*), COUNT(DISTINCT opId)` as in the upgrade test above).
U5. After the install the app runs the new APK's own content: Settings -> This device shows Content build = the APK's version (not an older bundle), and `adb logcat | grep -i "native build version"` shows the plugin's reset on the first start.
U6. Content queued first: on a 6.0.x device with content 6.0.y queued (Reload now offered), publish the new APK and restart. The banner offers "Install update", not "Reload now". Tap Install; while the installer is open the screen does not reload (the bundle is held). Cancel the installer: the app is unchanged; it applies the held bundle only after the next full restart. Install for real: the new APK starts on its own content, not 6.0.y.
U7. Content newer than the APK: publish a content bundle from a later commit than the APK. Both are downloaded; the banner offers the install. After installing, the next check downloads the newer content again and offers "Reload now".
U8. APK unusable: a server without the APK hash, or a flavour whose `minSdk` is above the device (edit `version.json` on a test server, e.g. compat `minSdk` 99), or the APK route returning 503: the content bundle is downloaded instead (after one retry for the 503) and the banner offers "Reload now". Settings says why the app update could not be used.
U9. Carbon (C): no app download; content updates as before with the banner's "Reload now"; Settings says app updates come through myPOS.
U10. Phone-only: with "Check for app updates" on, the same as U1 against zollify.app; switched off, no request at all (proxy), and "Check for updates" is disabled.
U11. Accessibility: TalkBack reads the banner when it appears; both buttons are reachable and read their labels.

## Files and hardware

25. Share a receipt (PDF) and open a ticket: works; the file is in `cache/shared/`. Export a backup (large ZIP): saves.
26. Product photo from the camera (catalogue): works (Pictures/ provider path).
27. Bluetooth label printer pairing on A and B; myPOS GO2 terminal pairing on B; thermal printer on C.

## Backups

28. Android 7-11 (B): `adb backup -f z.ab com.phuongninjin.zollify` -> backup is empty (or refused).
29. Android 12+ (A): `adb shell bmgr backupnow com.phuongninjin.zollify` reports nothing to back up; a device-to-device transfer to a new phone brings the app without data (sign-in screen).

## Automatic backup files (BackupFolder plugin)

The app writes its own backup zip into a folder the owner picks (Settings -> Backup & restore -> Automatic backups). Native part: `BackupFolderPlugin.kt`; everything else is web (`packages/platform/src/auto-backup/`). Use `adb shell ls`/a file manager to look at the folder, and logcat for `auto-backup` diagnostics.

30. Pick a folder on internal storage (A, Android 12+, and B, Android 7): the system folder picker opens; after choosing, a first backup appears there as `zollify-auto-<account>-<date>_<time>.zip`, Settings shows the folder name, time and size. Open the zip on a computer: `zollify-backup.json` plus `images/` with the product photos.
31. Pick a folder on an SD card (B or a phone with a card slot) and on a USB stick via OTG: works the same. A cloud app's folder (e.g. a Nextcloud/Drive provider the owner installed): works, or fails with a plain message - never a half file under the final name. Note which providers cannot rename (the plugin then copies).
32. Persistence: reboot the phone, open the app: Settings still shows the folder as reachable; "Back up now" writes a file. Check Android Settings -> Apps -> Zollify -> Storage: no extra permission requested (SAF grant only, no storage permission in the manifest).
33. Day end: make a sale, open Cash up, enter a count, leave the screen. Within about a minute (once the till has been untouched for 20 s) a new file appears. Close the till's event: same. Without any change since the last backup: no new file.
34. Never during a sale: put items in the cart and wait 2 minutes - no backup starts. Start "Back up now"'s automatic sibling (leave Cash up after counting), then immediately add an item to the cart on the till: the running backup stops within a second, no `.partial` or new file is left, and it runs again a minute after the cart is empty and nobody touched the screen. During the backup, take a card payment (myPOS/SumUp): the payment is not slowed (file work runs on the plugin's own thread).
35. Start/resume: with the last backup older than 24 h and a change since, open the app (or bring it back from the background): a backup follows after about 30 s of quiet. Next morning after an event day (changes yesterday, last backup before them): a backup follows at start.
36. Battery saver on: no automatic backup (Back up now still works). Battery under 15 % and not charging: none.
37. Retention: create 10 backups (Back up now, or change the clock): only the newest 7 plus the newest of each of the last 5 days stay. Put a file `holiday.jpg`, a manual export `zollify-<account>-....zip` and another account's `zollify-auto-other-...zip` in the folder: none of them is ever deleted or listed.
38. Interrupted write: start Back up now with many photos and kill the app (swipe away) mid-write: at most a `...zip.partial` is left; the next backup deletes it; no file with the final name is incomplete.
39. Folder gone: remove the SD card (or delete the folder in a file manager, or revoke via the cloud app). Within 30 s of the next start Home says "The backup folder is no longer reachable - pick it again"; "Pick again" fixes it.
40. Full folder: fill the card until less than twice the last backup's size is free: "Not enough free space in the backup folder", nothing half-written.
41. Password: set one (warning shown), Back up now: the file ends `.zip.enc`, starts with `ZFYENC01`, and the customer emails are not readable in it. "Restore..." on it opens on this device without asking; copy it to another phone (or sign out and back in) and restore via "Restore from a file": it asks for the password; a wrong one says "That password does not open this backup." Time the key derivation on the slowest supported device (B): setting the password and opening a locked file should take a few seconds at most.
42. Restore: pick a file from the folder list: the usual preview and confirmation, then the data is back. A large backup (hundreds of photos) restores on B without running out of memory (it is read in 768 kB pieces).
43. Sign out (no unsynced changes) and sign out with unsynced changes kept: in both cases Android Settings -> Apps -> Zollify no longer holds the folder grant (`adb shell dumpsys activity permissions | grep -A2 zollify` / the picker shows it as not granted), Settings shows no folder after signing in again, and every backup file is still in the folder.
44. Browser build: Settings shows that automatic folder backups need the Android app; the manual export works; after 3 days with changes and no export, Home shows the reminder.

## Module data in backups

Modules add their own data to every backup (`Sdk.backup`, `packages/platform/src/core/module-backup.ts`); in the zip it sits under `modules/<module>/`.

45. With no connection, add two quick expenses, one with a receipt photo, and sell a workshop place with a name at a store's till. Export a backup (and let an automatic one run): the zip holds `modules/tax/files/<id>-<name>.jpg` as a file of its own and `modules/consignment/placeDetails.0.json`; `zollify-backup.json` lists both under `modules`. Nowhere in the zip: the SumUp key, the Bluetooth printer's address, the backup folder or its key.
46. On a second phone signed in to the same account (or after signing out and in again), restore that backup: the preview lists each module's part; afterwards the two expenses show under Add an expense as waiting with "Restored from a backup", and are only sent after tapping Send; the receipt opens in the ledger once sent. The receipt settings, label size and declarant are back; a value already set on the new phone stays.
47. Restore the same backup into a different account: core's data comes in as before, the expenses and workshop names do not, and the result says so.
48. During an automatic backup of a phone with large receipts waiting, put an item in the cart: the backup stops within a second, as with photos.

## On this phone only (local mode)

"Use on this phone only" on the sign-in screen runs a shop with no account and no server (`packages/platform/src/local-mode.ts`, `apps/web/src/lib/local-gating.ts`). Native part: `DeviceLockPlugin.kt` (the phone's screen lock for the app lock). Numbered L1... so the list above can grow without clashing. Watch the network with a proxy (mitmproxy / Charles with the debug build's user CA) or `adb shell dumpsys netstats detail` before and after.

L1. Fresh install on A: Sign-in screen -> "Use on this phone only": the setup says what works, what needs a sync account, and that a lost phone cannot be erased from elsewhere. Start: the app restarts into "Lock the app".
L2. App lock with a PIN: 1234 and 1111 are refused with a reason; a good PIN is accepted. Swipe the app away and reopen: it opens locked. Three wrong PINs: the next try waits 30 s; kill and reopen the app: the wait is still there (counter in the Keystore-backed secure store). The right PIN after the wait opens it. Nothing is ever erased for wrong PINs.
L3. App lock with the screen lock (A with a PIN/fingerprint set, and B): "Use the phone's screen lock instead" shows Android's own credential screen; cancelling leaves the app locked; passing it opens the app. On a phone with no screen lock the button is not offered. Remove the phone's screen lock in Android settings while the app lock uses it: with an app PIN set the lock screen falls back to the PIN, without one the app lock switches itself off. On the APK from before this plugin the option is simply missing.
L4. Idle and background: leave the app untouched for the chosen minutes: it locks. Send it to the background for over a minute and come back: locked.
L5. Backups step: "Lock the backup files with a password" is ticked by default, with the plain warning. Choose a folder: the first backup appears once the shop has any change (an empty shop has nothing to back up). Skip works and lands in the business setup.
L6. Zero network: with a proxy, go through setup, add a product, sell for cash, cash up, open every screen and Settings panel. The proxy sees no request at all - except, if "Check for app updates" is on under Settings -> This device, plain GETs to `zollify.app/api/updates/latest` and `/api/shell/latest` with no cookie, token or shop data. Turn the switch off, restart: not even those.
L7. Airplane mode for the whole of L6: everything works the same, no error toasts about the server.
L8. Card terminals: Settings -> Card terminal: myPOS Glass (A with NFC), Go2 (Bluetooth) and Carbon (on the terminal itself, carbon flavour) work as with a server; Carbon (remote), Nexi SmartPOS and SumUp Solo over the internet say "Needs a sync account". SumUp card reader: with a key typed under "Your own app build", sign-in and a payment work; without a key it says so plainly.
L9. Receipts: printed receipt has no QR code even with the switch on before; the switch is greyed with "needs a sync account"; the logo and footer set under Receipts print.
L10. Settings shows Team, Webhooks, Problems and Server admin with "Needs a sync account"; opening one says why and lists what a sync account adds. Customer display and "Sign in another device" lead there too.
L11. A customer's data: This phone & app lock -> type a name used on a misc line: the count shows; "Save their sales as a file" gives a CSV; "Erase the name" leaves the sale and its amount, label reads "(name erased)". Restore a backup made before the erasure: the name is erased again.
L12. Erase this phone: the erase button stays disabled until "Export a complete backup" saved a zip; with the app lock on it asks for the PIN (or the screen lock). After erasing: sign-in screen, no local databases (`adb shell run-as com.phuongninjin.zollify ls app_webview/Default/IndexedDB`), the backup folder grant is gone, the files in the folder stay.
L13. Server mode unchanged: on another install, sign in to a server as before; nothing of the above shows (no "On this phone only" tag, sync works, sign out as before).
L14. Forgot PIN (A with a screen lock): lock screen -> "Forgot PIN?" shows Android's screen lock; cancel it: the PIN stays, a message says so. Pass it: choose a new PIN, the app unlocks; the old PIN no longer works, the new one does, and a wrong-PIN wait from before is gone. On B without a screen lock: no "Forgot PIN?", and both the setup and This phone & app lock say a forgotten PIN cannot be reset there.

### Moving to a sync account

Settings -> Move to a sync account (`packages/platform/src/move/`, server `packages/server-core/src/routes/sync-import.ts`) takes a phone-only shop into a new, empty account. Use a phone-only shop on A with a few hundred sales, one taken back, one with a customer's name erased (L11), a product photo, and the automatic backups folder set.

L15. Open the screen in airplane mode: nothing is reached and nothing breaks. Type an http:// address of a public server: refused before anything is sent. Sign in to an account that already has a product: refused with "already has products, events or sales". Sign in as a staff member: refused, the owner (or, with no owner, the lead admin) only.
L16. Create a new account on zollify.app (or a test server): the app is still on this phone only (the tag, no sync). "Make the backup and send the shop": a new automatic backup lands in the folder first; the progress bar runs; sell two items meanwhile.
L17. Half way, switch on airplane mode: the upload stops with a message. Swipe the app away, reopen, open the screen again: it shows the account and how far it got; "Continue sending" goes on from where it stopped. In the server's database, `SELECT COUNT(*), COUNT(DISTINCT opId) FROM ops WHERE accountId = ?` gives the same two numbers, and the sales equal the phone's.
L18. While the move holds a copy on the server, This phone & app lock -> erase a name: refused with the reason. On B, signed in to the same account during the upload: its push waits with "being filled from a phone".
L19. "Finish the move": the "Finishing the move" screen covers the till until the app restarts as the sync account. The two sales made meanwhile are on the server; History, Products, Events and the cash-up show the same as before; the receipt logo and footer are the same; B now syncs and sees the same sales and totals; the erased name is in none of them; no webhook or bell fired for the old sales.
L20. On a fresh phone-only shop, start a move, send the shop, and "Cancel the move": the server account is empty and open again (`SELECT COUNT(*) FROM ops WHERE accountId = ?` is 0, no row in sync_imports), the phone unchanged, and erasing a name works again.
L21. Start again, send the shop, switch on airplane mode and "Cancel the move": the screen shows "Clearing the server" with the server address, the last and next try. Erasing a name (L11) and "Erase this phone" are refused with the reason. Swipe the app away, switch airplane mode off and reopen: within a few seconds the clean-up is done, the section is gone, the server account is empty and erasing a name works.
L22. Repeat L21, but before reconnecting sign out of that account on every device from the server (or let its sign-in run out): "Clearing the server" asks for the password; typing it clears the server. Repeat once more and choose "Stop trying - the server is gone": the warning names the server and the account; afterwards the section is gone, erasing a name works, and the server still holds the locked copy.
L23. In a desktop browser (a dev build), open the app: the login screen has no "Use on this phone only", and /#/local-setup goes to the sign-in. Copy a phone-only shop's `zollify.local-account` into that browser's storage and reload: the login screen says the browser holds a phone-only shop that runs only in the Android app, the normal sign-in works, and the stored shop is untouched.
