"""TeleMoon for Python 3.9+. Copy this file into your project; it needs nothing else.

    export TELEMOON_URL=https://your-telemoon TELEMOON_KEY=tm_live_...
    python telemoon.py upload video.mp4 clients/42
    python telemoon.py download FILE_ID video.mp4
    python telemoon.py usage
"""
import hashlib
import json
import mimetypes
import os
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


class TeleMoonError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class TeleMoon:
    def __init__(self, url, key):
        self.base = url.rstrip("/") + "/api/v1"
        self.key = key

    def _open(self, method, path, body=None, headers=None, tries=5):
        headers = {"Authorization": f"Bearer {self.key}", "User-Agent": "telemoon-python", **(headers or {})}
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        for attempt in range(1, tries + 1):
            request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
            pause = min(2 ** (attempt - 1), 15)
            try:
                return urllib.request.urlopen(request, timeout=300)
            except urllib.error.HTTPError as err:
                try:
                    message = json.load(err).get("error")
                except ValueError:
                    message = None
                if attempt == tries or not (err.code in (422, 429) or err.code >= 500):
                    raise TeleMoonError(err.code, message or f"TeleMoon answered {err.code}") from None
                pause = int(err.headers.get("Retry-After") or pause)
            except (urllib.error.URLError, ConnectionError, TimeoutError):
                if attempt == tries:
                    raise
            time.sleep(pause)

    def call(self, method, path, body=None, headers=None, tries=5):
        with self._open(method, path, body, headers, tries) as answer:
            return json.load(answer)

    def upload(self, path, folder="", name=None):
        """Stores a file of any size. Returns {"file": {...}, "share": {...} or None}."""
        name = name or os.path.basename(path)
        session = self.call("POST", "/upload-sessions", {
            "name": name, "size": os.path.getsize(path), "folderPath": folder,
            "mime": mimetypes.guess_type(name)[0] or "application/octet-stream",
        }, tries=1)
        url = f"/upload-sessions/{session['sessionId']}"
        ticket = {"X-Upload-Ticket": session["ticket"]}
        with open(path, "rb") as source:
            for idx in range(session["totalParts"]):
                part = source.read(session["partSize"])
                self.call("PUT", f"{url}/parts/{idx}", part, {
                    **ticket, "Content-Type": "application/octet-stream",
                    "X-Part-SHA256": hashlib.sha256(part).hexdigest(),
                })
        self.call("POST", f"{url}/complete", {}, {**ticket, "Prefer": "respond-async"})
        while True:
            state = self.call("GET", url, headers=ticket)
            if state["status"] == "completed":
                return {"file": state["file"], "share": state["share"]}
            if state["status"] != "finalizing":
                raise TeleMoonError(500, state["error"] or f"The upload ended as {state['status']}")
            time.sleep(2)

    def file(self, file_id):
        """The file, its link, and how far a video has been processed."""
        return self.call("GET", f"/files/{urllib.parse.quote(file_id)}")

    def files(self, folder=""):
        return self.call("GET", "/files?" + urllib.parse.urlencode({"folderPath": folder}))

    def download(self, file_id, path):
        with self._open("GET", f"/files/{urllib.parse.quote(file_id)}/content") as answer, open(path, "wb") as target:
            shutil.copyfileobj(answer, target, 1024 * 1024)

    def share(self, file_id, expires_in_sec=None):
        return self.call("POST", f"/files/{urllib.parse.quote(file_id)}/share", {"expiresInSec": expires_in_sec}, tries=1)["share"]

    def remove(self, file_id):
        """Deletes the file for good."""
        return self.call("DELETE", f"/files/{urllib.parse.quote(file_id)}")

    def usage(self, days=30):
        return self.call("GET", f"/usage?days={int(days)}")


if __name__ == "__main__":
    moon = TeleMoon(os.environ["TELEMOON_URL"], os.environ["TELEMOON_KEY"])
    commands = {"upload": moon.upload, "download": moon.download, "file": moon.file, "files": moon.files,
                "share": moon.share, "remove": moon.remove, "usage": moon.usage}
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    print(json.dumps(commands[sys.argv[1]](*sys.argv[2:]), indent=2))
