#!/usr/bin/env python3
# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Prepare and compare tested add-on ZIPs without executing the selected release."""
import argparse
import ast
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.request import Request, urlopen
from zipfile import BadZipFile, ZipFile

REPO = "Uniom-ir/odoo-connector"
MODULE = "uniom_connector"
MANIFEST = f"{MODULE}/__manifest__.py"


class Stop(Exception):
    """A safe, actionable message for a public workflow log."""


def version(tag, series):
    if not isinstance(tag, str) or not re.fullmatch(rf"{re.escape(series)}(?:\.[0-9]+){{3}}", tag):
        raise Stop(f"Expected a five-part Odoo {series} version in its own slot.")
    return tuple(map(int, tag.split(".")))


def selected():
    tags = {}
    for major in (19, 20):
        tag = os.environ.get(f"VERSION_{major}", "").strip()
        if tag:
            tags[f"{major}.0"] = tag
    # Push always uses the reviewed pins. An empty manual check verifies those too.
    if os.environ.get("GITHUB_EVENT_NAME") == "push" or not tags:
        tags = json.loads(Path(".github/tashilgostar.json").read_text())
        if not isinstance(tags, dict) or set(tags) != {"19.0", "20.0"}:
            raise Stop("Pin exactly one release each for Odoo 19.0 and 20.0.")
    for series, tag in tags.items():
        version(tag, series)
    return tags


def github(path):
    request = Request(f"https://api.github.com/repos/{REPO}/{path}")
    if token := os.environ.get("GITHUB_TOKEN"):
        request.add_header("Authorization", f"Bearer {token}")
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def package(data, series):
    """Compare module contents, not ZIP timestamps, compression or directory entries."""
    with ZipFile(io.BytesIO(data)) as archive:
        files = {}
        for entry in archive.infolist():
            name = entry.filename
            if entry.is_dir():
                continue
            if not name.startswith(MODULE + "/") or ".." in name.split("/") or name in files:
                raise Stop(f"Unexpected archive layout for {series}.")
            if name == MANIFEST:
                files[name] = ast.literal_eval(archive.read(entry).decode("utf-8"))
            else:
                with archive.open(entry) as stream:
                    files[name] = hashlib.file_digest(stream, "sha256").digest()
    if not isinstance(files.get(MANIFEST), dict):
        raise Stop(f"Missing module manifest for {series}.")
    version(files[MANIFEST].get("version"), series)
    return files


def prepare(repository, series, tag):
    git = ["git", "-C", str(repository)]
    ref = f"refs/tags/{tag}^{{commit}}"
    sha = subprocess.check_output([*git, "rev-parse", "--verify", ref], text=True).strip()
    release = github(f"releases/tags/{tag}")
    if release["tag_name"] != tag or release["draft"] or release["prerelease"]:
        raise Stop(f"{tag} is not a published stable release.")
    runs = github(f"actions/workflows/ci.yml/runs?event=push&branch={tag}&head_sha={sha}")["workflow_runs"]
    if not runs or (
        runs[0]["head_sha"] != sha
        or runs[0]["head_branch"] != tag
        or runs[0]["conclusion"] != "success"
    ):
        raise Stop(f"{tag} needs a successful tag CI run for this exact commit.")
    data = subprocess.check_output([*git, "archive", "--format=zip", sha, MODULE + "/"])
    expected = package(data, series)
    if expected[MANIFEST]["version"] != tag:
        raise Stop(f"Manifest does not match {tag}.")
    # The 19.0 release workflow has no ZIP. Its store package is the module archive above.
    if series == "20.0":
        name = f"{MODULE}-{tag}-tashilgostar.zip"
        asset = next((a for a in release["assets"] if a["name"] == name), None)
        if not asset:
            raise Stop(f"No marketplace ZIP on release {tag}.")
        with urlopen(f"https://github.com/{REPO}/releases/download/{tag}/{name}", timeout=60) as response:
            data = response.read()
        expected[MANIFEST]["images"] = ["static/description/banner.png"]
        if asset["digest"] != "sha256:" + hashlib.sha256(data).hexdigest() or package(data, series) != expected:
            raise Stop(f"Marketplace ZIP differs from the verified release {tag}.")
    print(f"Verified {tag} at {sha[:12]} against CI and GitHub Releases.")
    return data


def update_needed(series, current, proposed):
    old = current[MANIFEST]["version"]
    new = proposed[MANIFEST]["version"]
    if current == proposed:
        print(f"{old} already matches. Skipping.", file=sys.stderr)
        return False
    if version(new, series) <= version(old, series):
        raise Stop(f"Refusing a downgrade or changed files at the same version ({old} to {new}).")
    print(f"{series}: {old} -> {new}", file=sys.stderr)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("prepare", "compare"))
    parser.add_argument("series", nargs="?", choices=("19.0", "20.0"))
    args = parser.parse_args()
    tags = selected()
    dest = Path(os.environ["RUNNER_TEMP"])
    paths = {series: dest / f"{MODULE}-{tag}.zip" for series, tag in tags.items()}
    if args.mode == "compare":
        if args.series not in tags:
            raise Stop("Only requested versions may be compared.")
        current = package(sys.stdin.buffer.read(), args.series)
        proposed = package(paths[args.series].read_bytes(), args.series)
        if proposed[MANIFEST]["version"] != tags[args.series]:
            raise Stop("Wrong release in the prepared package.")
        print(json.dumps(update_needed(args.series, current, proposed)))
        return

    # Fetch only the requested snapshots, not the history or unrelated branches.
    repository = dest / "release-tags.git"
    subprocess.run(["git", "init", "-q", "--bare", str(repository)], check=True)
    refs = [f"refs/tags/{tag}:refs/tags/{tag}" for tag in tags.values()]
    subprocess.run([
        "git", "-C", str(repository), "fetch", "--quiet", "--depth=1",
        "--no-tags", f"https://github.com/{REPO}.git", *refs,
    ], check=True)
    for series, tag in tags.items():
        paths[series].write_bytes(prepare(repository, series, tag))
    (dest / "releases.json").write_text(json.dumps({s: str(p) for s, p in paths.items()}))


if __name__ == "__main__":
    try:
        main()
    except Stop as exc:
        sys.exit(str(exc))
    except (OSError, BadZipFile, SyntaxError, ValueError, subprocess.CalledProcessError):
        sys.exit("Release, download or ZIP validation failed. Check the tags and marketplace status.")
