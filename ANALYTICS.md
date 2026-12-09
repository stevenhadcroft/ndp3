# Analytics

NDP3 Digital sends anonymous usage events to Aptabase
(https://aptabase.com, EU-hosted).

- App key: `APTABASE_APP_KEY` in `electron/.env`, copied
  to `electron/src/app-config.json` at build time (falls
  back to `A-EU-3358488544` in `electron/src/main.js`).
- Desktop only. In the browser build `track()` does
  nothing.
- Debug vs Release: unpackaged runs (`npm start`) are
  marked Debug; packaged or installed builds are marked
  Release. Use the Debug/Release switch in the dashboard.
- The SDK adds system properties to every event: app
  version, OS name and version, locale, engine version and
  an anonymous session id (reset after 1 hour idle).

## How events are sent

```
Renderer (React)
  call   track(name, props)
  from   src/services/analytics.js
  path   window.electronAPI.trackEvent (preload)
         -> IPC 'aptabase:trackEvent'
         -> Aptabase SDK in main process

Main process (Electron)
  call   trackEvent(name, props)
  from   @aptabase/electron/main
  path   sent directly
```

Analytics must never break the app: `track()` swallows
errors, and events sent just before quitting are capped
with a 1.5 s timeout (`trackEventBeforeQuit`).

## Privacy rules

Event props must be strings or numbers only. Never include
personal data: names, emails, licence keys, project names
or anything about a child. Update error messages are cut
to 200 characters, and the user's home folder in them is
replaced with `~`.

## Events

Each entry shows when the event fires, then its props.
Values separated by `|` are the possible values. A note in
brackets says when a prop is sent.

### App lifecycle (main process)

```
app_started
  when       Main process starts
  props      none

app_updated
  when       First launch after a version change
             (see last-run-version.txt in userData)
  from       previous version
  to         current version
```

### Login and account (renderer)

```
login
  when       Startup, saved licence found (auto login)
  method     saved_licence
  unlock_count
             unlock code

login_required
  when       Startup, no saved licence (sign-in shown)
  props      none

sign_in
  when       Sign-in attempt (DialogueUser.js)
  result     success | missing_details | invalid_key
             | server_error | pending_approval
             | not_found
  method     server | key_only | dev_bypass
             [on success]
  unlock_count
             unlock code
             [on success, not dev_bypass]

register
  when       Registration attempt (DialogueUser.js)
  result     success | rejected | missing_details
             | invalid_key | password_mismatch
             | server_error
```

### Menu (renderer)

```
menu_opened
  when       Side menu opened
  source     header | pdf_viewer
             (menu button in the header or a PDF viewer)

menu_click
  when       Side menu item clicked (SideMenu.js)
  item       speech_builder | pdf_viewer | file_storage
             | diagnostics | sign_out | close_app
             | locked_unlock
  viewer     Therapy Manual | Speech Assessment
             | Therapy Worksheets | Articulograms
             [item = pdf_viewer or locked_unlock]
             | NDP3 Speech Builder
             [item = locked_unlock only]
```

`locked_unlock` is a click on a locked item, which opens
the buy page in the browser.

### Projects (renderer)

```
project_load
  when       Project opened (DialogueProject.js)
  result     success | no_data
  in_folder  1 | 0

project_save
  when       Project saved (DialogueProject.js)
  result     success | error
  overwrite  1 | 0                  [on success]
  in_folder  1 | 0                  [on success]
  images     number of images       [on success]
```

### Auto-update (main process)

On macOS these come from `electron-updater` in `main.js`.
On Windows they come from the MSI updater in
`windowsMsiUpdater.js`. Event names are the same on both.

```
update_available
  when       Newer version found
  version    new version

update_prompt
  when       User answered the "update available" dialog
  version    new version
  choice     download | later

update_downloaded
  when       Update finished downloading
  version    new version

update_install
  when       User clicked Install Now (sent before quit)
  version    new version

update_error
  when       Update failed
  stage      check | download
             | checksum   [Windows only]
             | install    [Windows only]
  message    cleaned error text
  version    new version                [when known]
```

## Adding an event

1. Renderer: import `track` from
   `src/services/analytics`, then call
   `track("event_name", { key: "value" })`.
   Main process: use `trackEvent`, or
   `trackEventBeforeQuit` if the app is about to quit.
2. Use `snake_case` names and string or number props only.
   Send booleans as `1` / `0`.
3. Add the event to this file.
