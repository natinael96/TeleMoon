# TeleMoon app

Flutter app for Windows, Android, iOS, macOS and Linux. It signs in to a TeleMoon server, browses the drive, uploads files, and can mirror the drive to a local folder.

## Run and test

```bash
flutter run                # from app/
flutter test               # from app/: no server needed
npm run test:app           # from the repo root: the same tests plus live ones against the real API
```

`npm run test:app` needs MongoDB on `127.0.0.1:27017`. Telegram is replaced by an in-memory one, and the tests use their own database, `telemoon_app_test`, which is emptied afterwards.

### On a phone or emulator

`integration_test/device_test.dart` runs the real app on a device: login, upload, sync, a tracked shared folder, sign out.

```bash
PORT=8123 node server/test/app-server.js                 # from the repo root, keep it running
adb reverse tcp:8123 tcp:8123
adb shell appops set com.ethiodeploy.telemoon MANAGE_EXTERNAL_STORAGE allow   # once the app is installed
flutter test integration_test/device_test.dart --dart-define=TELEMOON_TEST_API=http://127.0.0.1:8123/api
```

## Releases and updates

Every push to `main` that changes `app/` builds a new version and publishes it at <https://github.com/eyuelkebede20/TeleMoon/releases>. Installed release builds look there at start, when reopened, and every 3 hours while open, and show "Update now". **Check for updates** in the account menu asks right away.

- **Windows:** the app downloads the new version, closes, replaces its files and opens again. It must be in a folder you may write to.
- **Android:** the app downloads the APK and Android asks to install it. The first time it also asks to allow installs from TeleMoon.
- **Others:** the notice links to the release page.

Android only accepts an update signed with the same key as the installed app. Keep that key safe: without it, nobody can update. The workflow reads it from these repository secrets, and skips Android without them:

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | its password (used for the key too) |
| `ANDROID_KEY_ALIAS` | the key's name in it |

To make the key once and hand it to GitHub (in Git Bash, from a folder outside the repo; `keytool` comes with Java):

```bash
keytool -genkeypair -v -keystore telemoon.keystore -alias telemoon -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 telemoon.keystore | gh secret set ANDROID_KEYSTORE_BASE64 -R eyuelkebede20/TeleMoon
gh secret set ANDROID_KEYSTORE_PASSWORD -R eyuelkebede20/TeleMoon     # asks for the password
gh secret set ANDROID_KEY_ALIAS -R eyuelkebede20/TeleMoon --body telemoon
```

Then copy `telemoon.keystore` and its password to two safe places.

For signed builds on your own PC, put the same values in `app/android/key.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`). Git ignores that file.

## Uploads

Files go up in small parts, one file at a time. If the connection drops or the app closes, uploading the same file again sends only the missing parts. Phones suspend apps in the background, so keep TeleMoon open while a large file is uploading.

## Sync

- **Sync Now** compares the local folder with the drive once. **Keep in sync** repeats that every 30 seconds while the app is running, and is off until you turn it on.
- On Windows, closing the window leaves TeleMoon running at the clock. Click the moon there for progress, Sync now and Pause; right-click it to quit or to start it with Windows.
- Small files go first. A long upload lets new files through every 2 minutes, and continues where it was after a pause or a restart.
- Changes, renames, moves and deletes go both ways. If a file changed on both sides, the drive's version keeps the name and yours is kept as a "conflicted copy".
- **Track a folder** opens the device's folder picker (Windows, Linux, Android). The folder stays where it is and is kept the same as a folder on your drive while the app is running, even with "Keep in sync" off. Untracking it, or deleting its drive folder, leaves your files alone. If it cannot be read (unplugged disk, permission removed) nothing is deleted on the drive.
- On Android, tracking a folder needs "Allow access to manage all files". Only the phone's own storage works, not SD cards. Google Play reviews apps that ask for this permission.
- Untracked items stay on the drive and are not copied to this device. The closest rule wins, so you can track one file inside an untracked folder.
- Hidden files, `*.tmp`, `node_modules` and similar are never synced.
- Changing the folder or the account starts fresh and never deletes anything from the drive.

| Platform | Local folder |
|---|---|
| Windows | `%USERPROFILE%\TeleMoon`, or any folder you choose |
| Linux | `Documents/TeleMoon`, or any folder you choose |
| Android | the app's own folder on shared storage; removed together with the app |
| iOS | Files app, under TeleMoon |
| macOS | the app's own Documents folder |
