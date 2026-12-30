#!/usr/bin/env python3
"""Save an Asset Studio batch to disk and report the checksums of the saved files."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(base_url, token, path, body=None):
    if not path.startswith("/api/"):
        raise ValueError("Expected an Asset Studio API path.")
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    return build_opener(NoRedirect()).open(
        Request(base_url + path, data=data, headers=headers), timeout=180
    )


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as saved:
        while chunk := saved.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def save_batch(base_url, token, batch_id, destination):
    batch_path = f"/api/batches/{batch_id}"
    with request(base_url, token, f"{batch_path}/transfer", {}) as response:
        transfer = json.load(response)
    transfer_id = str(UUID(transfer["id"]))
    files = transfer["files"]
    if not files:
        raise ValueError("The batch has no files to save.")
    directory = destination / f"asset-studio-{batch_id[:8]}-{transfer_id}"
    directory.mkdir()
    checksums = []
    for file in files:
        name = file["name"]
        if not name or name in (".", "..") or any(c in name for c in "/\\:"):
            raise ValueError("The transfer returned an invalid filename.")
        path = directory / name
        with request(base_url, token, file["url"]) as response, path.open("xb") as target:
            shutil.copyfileobj(response, target, 1024 * 1024)
        checksums.append({"name": name, "sha256": checksum(path)})
    with request(base_url, token, f"{batch_path}/receipt", {"id": transfer_id, "files": checksums}) as response:
        receipt = json.load(response)
    return {"batchId": batch_id, "directory": str(directory.resolve()), "files": len(checksums), **receipt}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", help="Asset Studio HTTPS origin")
    parser.add_argument("batch_id", type=UUID)
    parser.add_argument("destination", type=Path, help="An existing directory")
    args = parser.parse_args()
    base_url = args.url.rstrip("/")
    origin = urlsplit(base_url)
    loopback = origin.hostname in ("localhost", "127.0.0.1", "::1")
    if (
        not origin.hostname or origin.username is not None or origin.path or origin.query or origin.fragment
        or not (origin.scheme == "https" or (origin.scheme == "http" and loopback))
    ):
        parser.error("Use an HTTPS origin or a local HTTP origin.")
    token = os.environ.get("ASSET_STUDIO_TOKEN")
    if not token:
        parser.error("Set ASSET_STUDIO_TOKEN to your Asset Studio access token.")
    try:
        result = save_batch(base_url, token, str(args.batch_id), args.destination)
    except HTTPError as error:
        print(f"Asset Studio returned HTTP {error.code}: {error.read().decode(errors='replace')}", file=sys.stderr)
        return 1
    except (OSError, URLError, ValueError, KeyError, TypeError) as error:
        print(f"Batch delivery failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
