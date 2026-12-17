# iOS shell

`ios/` wraps the same web app as the Android shell, for an iPhone or iPad.
It was generated with `npx cap add ios` and uses Swift Package Manager, so it
needs no CocoaPods. Today it is for testing on your own device; App Store and
TestFlight come later and need a paid Apple Developer account.

## What works

Everything the web app does, plus what only the app gets:

- **Local mode**: a phone-only shop that runs without a server.
- **Bluetooth printers**, through `@capacitor-community/bluetooth-le`. iOS
  only talks to Bluetooth LE printers; a Bluetooth Classic printer must be
  MFi-certified.
- **Camera** for barcode scanning and receipt photos.
- **Content updates** (`@capgo/capacitor-updater`).
- **Files**: saving, opening and sharing a file opens the iOS share sheet
  (Save to Files, Mail, Print), since the Android FileShare plugin is not here.
- **SecureStore** (`ios/App/App/SecureStorePlugin.swift`): the refresh token,
  shared-till grants and offline PIN checks are kept in the Keychain, readable
  after the first unlock and never backed up. Keychain items outlive an
  uninstall, so a fresh install clears what an earlier one left.
- **DeviceLock** (`DeviceLockPlugin.swift`): the app lock of a phone-only shop
  asks for Face ID, Touch ID or the passcode.
- **Quick actions**: long-press the icon for Add expense and Sell, the same
  `zollify://expense` and `zollify://sell` links as Android's launcher
  shortcuts. Any `zollify://` link opens the app.

The two plugins live in the app target, so `ZollifyViewController.swift`
registers them; a new one must be added there and to the Xcode project.

## What does not work

The rest of `android/app/src/main/java/` is Kotlin and Android-only:

| Plugin | On iOS |
| --- | --- |
| SumUp, myPOS, Glass, Carbon payments | Off. Each needs its vendor's iOS SDK. |
| FileShare | The share sheet stands in for it (see above). |
| BackupFolder (automatic backups to a folder) | Off. Needs a Swift port. |
| ThermalPrinter | Off. Needs a Swift port. |
| Updater (APK self-update) | Never. iOS installs apps only from the App Store or a sideloading tool. |
| WalletPayments | Never in this form. iOS does not let an app read other apps' notifications. |
| Quick-expense widget | Off. Would be a WidgetKit extension; the quick action covers it for now. |

Push notifications are off too: they need an APNs key and a paid account.

## Build

On a Mac, with Xcode:

```sh
npm ci
npm run ios:sync
npx cap open ios   # then Run in Xcode, with your Apple ID as the team
```

Without a Mac, use the **iOS** workflow (`.github/workflows/ios.yml`). Start it
from the Actions tab with "Run workflow". It builds an **unsigned**
`Zollify-unsigned.ipa` and attaches it to the run as an artifact.

## Put it on the device from Windows

An unsigned .ipa must be signed with an Apple ID on its way to the device.
A sideloading tool does both:

1. Install iTunes or Apple Devices from Microsoft, so Windows can see the
   device over USB.
2. Install a sideloading tool: Sideloadly, AltStore, or xtool (`xtool install`
   under WSL, with the device passed through by usbipd).
3. Plug in the iPad, trust the computer, and sideload `Zollify-unsigned.ipa`
   with your Apple ID.
4. On the iPad, turn on Settings > Privacy & Security > Developer Mode, then
   trust your Apple ID under Settings > General > VPN & Device Management.

With a free Apple ID the app stops opening after **7 days**; sideload it again
before a convention. A paid account ($99/year) gives a year and TestFlight.

The bundle id is `com.phuongninjin.zollify`, the same as on Android. A free
Apple ID registers it to that ID. If a tool reports it is taken, change
`PRODUCT_BUNDLE_IDENTIFIER` in `ios/App/App.xcodeproj/project.pbxproj` only
for that test build.

## Keep it in step

After a change to `capacitor.config.ts` or a Capacitor plugin, run
`npm run ios:sync` and commit what changes under `ios/`. Keep `@capacitor/ios`
on the same version as `@capacitor/android` and `@capacitor/core`.
