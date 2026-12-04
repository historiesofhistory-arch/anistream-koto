#!/usr/bin/env python3
"""
GHCR image mirror: anistream-pop:latest  ->  anistream:latest

Why: README/render.yaml previously documented the WRONG image URL
(ghcr.io/historiesofhistory-arch/anistream:latest — the OLD Aug-14 package).
The user deployed that old URL on Render, so the OLD site loaded.
Fix strategy:
  1. Docs corrected (separate commit) so future deploys use anistream-pop.
  2. THIS script copies the NEW image into the OLD package name too, so the
     user's existing Render service updates with a single
     "Deploy latest image reference" click — no settings change needed.

Method: pure OCI Distribution API over HTTPS (no docker CLI in this env).
  - pull manifest tree from source repo (public package)
  - cross-repository blob mounts (same account namespace => zero-byte transfer)
  - fallback: chunked PATCH upload if mount unsupported
  - PUT manifests (children by digest, root by tag)
Token: GH_TOKEN env var (PAT with write:packages).
"""
import hashlib
import json
import os
import sys

import requests

REG = "https://ghcr.io"
TOKEN_URL = "https://ghcr.io/token"
USER = "historiesofhistory-arch"
SRC = "historiesofhistory-arch/anistream-pop"
DST = "historiesofhistory-arch/anistream"
TAG = "latest"
CHUNK = 8 * 1024 * 1024  # 8 MiB

OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json"
OCI_INDEX = "application/vnd.oci.image.index.v1+json"
DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json"
ACCEPT_ALL = ", ".join([OCI_MANIFEST, DOCKER_MANIFEST, OCI_INDEX, DOCKER_LIST])

TOKEN = os.environ.get("GH_TOKEN")
if not TOKEN:
    print("FATAL: GH_TOKEN env var not set")
    sys.exit(1)


def get_token(repo, scopes):
    r = requests.get(
        TOKEN_URL,
        params={"service": "ghcr.io", "scope": f"repository:{repo}:{scopes}"},
        auth=(USER, TOKEN),
        timeout=30,
    )
    r.raise_for_status()
    return r.json()["token"]


print("auth: fetching registry tokens ...")
SRC_TOK = get_token(SRC, "pull")
DST_TOK = get_token(DST, "pull,push")
print("auth: OK")


def hdr(tok, extra=None):
    h = {"Authorization": f"Bearer {tok}"}
    if extra:
        h.update(extra)
    return h


def fetch_manifest(repo, tok, ref):
    r = requests.get(
        f"{REG}/v2/{repo}/manifests/{ref}",
        headers=hdr(tok, {"Accept": ACCEPT_ALL}),
        timeout=60,
    )
    r.raise_for_status()
    ctype = r.headers.get("Content-Type", OCI_MANIFEST).split(";")[0].strip()
    return r.content, ctype


def put_manifest(repo, tok, ref, body, ctype):
    r = requests.put(
        f"{REG}/v2/{repo}/manifests/{ref}",
        data=body,
        headers=hdr(tok, {"Content-Type": ctype}),
        timeout=120,
    )
    return r.status_code, r.text[:200]


def blob_in_dst(digest):
    r = requests.head(f"{REG}/v2/{DST}/blobs/{digest}", headers=hdr(DST_TOK), timeout=30)
    return r.status_code == 200


def mount_blob(digest):
    r = requests.post(
        f"{REG}/v2/{DST}/blobs/uploads/",
        params={"mount": digest, "from": SRC},
        headers=hdr(DST_TOK),
        timeout=60,
    )
    return r.status_code == 201


def _abs_loc(loc):
    if loc.startswith("http"):
        return loc
    return REG + loc


def stream_upload_blob(digest, size):
    src = requests.get(
        f"{REG}/v2/{SRC}/blobs/{digest}",
        headers=hdr(SRC_TOK, {"Accept": "application/octet-stream"}),
        stream=True,
        timeout=120,
    )
    if src.status_code != 200:
        print(f"    src blob fetch failed: {src.status_code}")
        return False
    # start upload session
    r = requests.post(f"{REG}/v2/{DST}/blobs/uploads/", headers=hdr(DST_TOK), timeout=60)
    if r.status_code != 202:
        print(f"    upload session failed: {r.status_code}")
        return False
    loc = _abs_loc(r.headers["Location"])

    def gen():
        remaining = size
        for chunk in src.iter_content(chunk_size=CHUNK):
            if chunk:
                remaining -= len(chunk)
                yield chunk

    r = requests.patch(
        loc, data=gen(), headers=hdr(DST_TOK, {"Content-Type": "application/octet-stream"}), timeout=3600
    )
    if r.status_code != 202:
        print(f"    patch failed: {r.status_code} {r.text[:120]}")
        return False
    loc = _abs_loc(r.headers["Location"])
    sep = "&" if "?" in loc else "?"
    r = requests.put(f"{loc}{sep}digest={digest}", headers=hdr(DST_TOK), timeout=120)
    return r.status_code in (201, 204)


def ensure_blob(digest, size):
    if blob_in_dst(digest):
        return "exists"
    if mount_blob(digest):
        return "mounted"
    ok = stream_upload_blob(digest, size)
    return f"uploaded:{ok}"


def mirror_child_manifest(digest, ctype):
    body, ctype = fetch_manifest(SRC, SRC_TOK, digest)
    verify = "sha256:" + hashlib.sha256(body).hexdigest()
    if verify != digest:
        raise RuntimeError(f"digest mismatch for child {digest}")
    m = json.loads(body)
    blobs = [(m["config"]["digest"], m["config"].get("size", 0))]
    for layer in m.get("layers", []):
        blobs.append((layer["digest"], layer.get("size", 0)))
    for bd, bs in blobs:
        status = ensure_blob(bd, bs)
        print(f"    blob {bd[7:19]} ({bs/1e6:.1f}MB) -> {status}")
        if not status.startswith(("exists", "mounted", "uploaded:True")):
            raise RuntimeError(f"blob transfer failed: {bd}")
    code, txt = put_manifest(DST, DST_TOK, digest, body, ctype)
    print(f"  child manifest {digest[7:19]} put -> {code} {txt if code >= 300 else ''}")
    if code not in (200, 201):
        raise RuntimeError(f"child manifest put failed: {code} {txt}")


def main():
    print(f"source: {SRC}:{TAG}")
    body, ctype = fetch_manifest(SRC, SRC_TOK, TAG)
    root_digest = "sha256:" + hashlib.sha256(body).hexdigest()
    print(f"root manifest: {ctype} digest={root_digest}")
    m = json.loads(body)

    if ctype in (OCI_INDEX, DOCKER_LIST):
        children = m.get("manifests", [])
        print(f"index with {len(children)} child manifest(s):")
        for child in children:
            cd = child["digest"]
            cc = child.get("mediaType", OCI_MANIFEST)
            plat = child.get("platform", {})
            print(f"  child {cd[7:19]} {cc.split('.')[-2]} {plat.get('os','?')}/{plat.get('architecture','?')}")
            mirror_child_manifest(cd, cc)
    else:
        blobs = [(m["config"]["digest"], m["config"].get("size", 0))]
        for layer in m.get("layers", []):
            blobs.append((layer["digest"], layer.get("size", 0)))
        print(f"single manifest, {len(blobs)} blob(s)")
        for bd, bs in blobs:
            status = ensure_blob(bd, bs)
            print(f"  blob {bd[7:19]} ({bs/1e6:.1f}MB) -> {status}")

    code, txt = put_manifest(DST, DST_TOK, TAG, body, ctype)
    print(f"root manifest put -> {DST}:{TAG} -> HTTP {code} {txt if code >= 300 else 'OK'}")
    if code not in (200, 201):
        raise RuntimeError("root manifest put failed")

    # verify round-trip
    vbody, vctype = fetch_manifest(DST, DST_TOK, TAG)
    vdigest = "sha256:" + hashlib.sha256(vbody).hexdigest()
    match = vdigest == root_digest
    print(f"verify: dst digest {vdigest} == src digest {root_digest} -> {match}")
    if not match:
        raise RuntimeError("verification failed")
    print("\nMIRROR SUCCESS:", f"ghcr.io/{DST}:{TAG} now serves the NEW image")


if __name__ == "__main__":
    main()
