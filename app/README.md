# TeleMoon app

Flutter app for Windows, Android, iOS, macOS and Linux. It signs in to a TeleMoon server, browses the drive, uploads files, and can mirror the drive to a local folder.

## Run and test

```bash
flutter run                # from app/
flutter test               # from app/: no server needed
npm run test:app           # from the repo root: the same tests plus live ones against the real API
```

`npm run test:app` needs MongoDB on `127.0.0.1:27017`. Telegram is replaced by an in-memory one, and the tests use their own database, `telemoon_app_test`, which is emptied afterwards.

## Uploads

Files go up in small parts, one file at a time. If the connection drops or the app closes, uploading the same file again sends only the missing parts. Phones suspend apps in the background, so keep TeleMoon open while a large file is uploading.

## Sync

- **Sync Now** compares the local folder with the drive once. **Keep in sync** repeats that every 30 seconds while the app is open, and is off until you turn it on.
- Changes, renames, moves and deletes go both ways. If a file changed on both sides, the drive's version keeps the name and yours is kept as a "conflicted copy".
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
