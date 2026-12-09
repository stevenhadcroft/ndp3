NDP3 Speech Builder

-------------------------------
Electron
-------------------------------
.env

    APPLE_ID = {email}
    APPLE_PASSWORD = 
    APPLE_TEAM_ID = {10 alpha numberic}
    GITHUB_TOKEN = 
    GITHUB_OWNER = 
    GITHUB_REPO = {ndp3?}
    APTABASE_APP_KEY = {A-EU-xxxxxxxxxx}

APTABASE_APP_KEY is the Aptabase analytics app key (find it
in the Aptabase dashboard under the app's Settings). Events
from npm start are marked Debug, packaged builds Release.
All tracked events are listed in ANALYTICS.md.

.env is NOT packaged into the app (it holds secrets). When
the app is started or built, forge.config.js copies the
public values the app needs at runtime (GITHUB_OWNER,
GITHUB_REPO, APTABASE_APP_KEY) into
electron/src/app-config.json, which main.js reads. That
file is generated and git-ignored. Never add a secret to it.


-------------------------------
PDF-Viewer
-------------------------------

PDF files should be located in 'pdf-viewer/public/docs/'


-------------------------------
Release updates
-------------------------------

2.0.112
Included missing PDF worksheet 5

2.0.113
Added Aptabase tracking
PDF RAM issue attempted fix (not displaying large raster images)
Pdf-viewer diagnostic (press 'version' 5 times)
Security fix