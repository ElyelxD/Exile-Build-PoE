#!/usr/bin/env python3
"""Extracts the PoE2 passive tree's frame and background art from PoB2's textures.

Path of Building 2 ships the game's tree art as zstd-compressed DDS texture
arrays (BC7). This script downloads the ones the app draws, decodes the layers it
needs and writes them as small WebP files under src/assets/poe2/tree-art:

  frames/      node frames (normal, notable, keystone, jewel socket, ascendancy),
               each in three states: unallocated, can-allocate, allocated
  classes/     the round class and ascendancy art drawn in the middle of the tree
  jewels/      the jewel shown inside a filled socket
  start-node.webp, asc-middle.webp, bg-tree.webp, bg-tree-active.webp

Needs an isolated environment, never the system Python:

  python3 -m venv .venv-art
  .venv-art/bin/pip install zstandard texture2ddecoder pillow
  .venv-art/bin/python -I scripts/extract-poe2-tree-art.py --version 0_5

Downloads are cached in the system temp folder; delete the venv afterwards.
"""
from __future__ import annotations

import argparse
import json
import re
import struct
import sys
import tempfile
import urllib.request
from pathlib import Path

import texture2ddecoder
import zstandard
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src" / "assets" / "poe2" / "tree-art"
BASE = "https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/dev/src/TreeData/{version}/{name}"
CACHE = Path(tempfile.gettempdir()) / "exile-build-poe-pob2-textures"
DXGI_BC7 = (98, 99)
SAFE_NAME = re.compile(r"^[a-z0-9-]{1,60}$")

# Sprite name in tree.json's ddsCoords → file written. Frames come in three
# states: unalloc (out of reach), path (can allocate), alloc (taken).
FRAMES = {
    "PSSkillFrame": "normal-unalloc",
    "PSSkillFrameHighlighted": "normal-path",
    "PSSkillFrameActive": "normal-alloc",
    "NotableFrameUnallocated": "notable-unalloc",
    "NotableFrameCanAllocate": "notable-path",
    "NotableFrameAllocated": "notable-alloc",
    "KeystoneFrameUnallocated": "keystone-unalloc",
    "KeystoneFrameCanAllocate": "keystone-path",
    "KeystoneFrameAllocated": "keystone-alloc",
    "JewelFrameUnallocated": "jewel-unalloc",
    "JewelFrameCanAllocate": "jewel-path",
    "JewelFrameAllocated": "jewel-alloc",
    # Most ascendancies share one frame set; Amazon's entries point at it.
    "AmazonFrameSmallNormal": "asc-small-unalloc",
    "AmazonFrameSmallCanAllocate": "asc-small-path",
    "AmazonFrameSmallAllocated": "asc-small-alloc",
    "AmazonFrameLargeNormal": "asc-large-unalloc",
    "AmazonFrameLargeCanAllocate": "asc-large-path",
    "AmazonFrameLargeAllocated": "asc-large-alloc",
}
SINGLES = {
    "PSStartNodeBackgroundInactive": ("start-node", 400),
    "AscendancyMiddle": ("asc-middle", 90),
    "BGTree": ("bg-tree", 1400),
    "BGTreeActive": ("bg-tree-active", 1400),
}
CLASS_ART_SIZE = 640


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def fetch(version: str, name: str) -> bytes:
    CACHE.mkdir(parents=True, exist_ok=True)
    cached = CACHE / f"{version}-{name}"
    if not cached.exists():
        url = BASE.format(version=version, name=name)
        print(f"  downloading {name}")
        with urllib.request.urlopen(url, timeout=300) as response:
            cached.write_bytes(response.read())
    return cached.read_bytes()


class Texture:
    """A BC7 DDS texture array; decodes one layer's top mip on request."""

    def __init__(self, data: bytes):
        data = zstandard.ZstdDecompressor().stream_reader(data).read()
        if data[:4] != b"DDS " or data[84:88] != b"DX10":
            raise ValueError("not a DX10 DDS file")
        header = struct.unpack("<31I", data[4:128])
        self.height, self.width, mips = header[2], header[3], max(1, header[6])
        dxgi, _dim, _misc, layers, _misc2 = struct.unpack("<5I", data[128:148])
        if dxgi not in DXGI_BC7:
            raise ValueError(f"unexpected DXGI format {dxgi}")
        self.layers = layers
        self.data = data
        self.top = self._mip_bytes(self.width, self.height)
        self.stride = sum(self._mip_bytes(max(1, self.width >> i), max(1, self.height >> i)) for i in range(mips))

    @staticmethod
    def _mip_bytes(width: int, height: int) -> int:
        return max(1, (width + 3) // 4) * max(1, (height + 3) // 4) * 16

    def layer(self, index: int, crop: tuple[int, int, int, int] | None = None) -> Image.Image:
        """index is 1-based, as in tree.json."""
        if not 1 <= index <= self.layers:
            raise IndexError(index)
        start = 148 + (index - 1) * self.stride
        raw = texture2ddecoder.decode_bc7(self.data[start : start + self.top], self.width, self.height)
        image = Image.frombytes("RGBA", (self.width, self.height), raw, "raw", "BGRA")
        if crop:
            x, y, w, h = crop
            image = image.crop((x, y, x + w, y + h))
        return image


def save(image: Image.Image, path: Path, size: int | None = None, quality: int = 85) -> None:
    if size and max(image.size) > size:
        image = image.resize((size, round(size * image.height / image.width)), Image.LANCZOS)
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, "WEBP", quality=quality, method=6)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", default="0_5")
    version = parser.parse_args().version
    if not re.fullmatch(r"\d+_\d+", version):
        raise SystemExit(f"invalid tree version: {version}")

    tree = json.loads(fetch(version, "tree.json"))
    sheets: dict[str, Texture] = {}

    def sprite(name: str) -> Image.Image | None:
        for sheet, entries in tree["ddsCoords"].items():
            if name not in entries:
                continue
            entry = entries[name]
            if sheet not in sheets:
                sheets[sheet] = Texture(fetch(version, sheet))
            if isinstance(entry, list):
                x, y, w, h, layer = entry
                return sheets[sheet].layer(layer, (x, y, w, h))
            return sheets[sheet].layer(entry)
        print(f"  missing sprite: {name}", file=sys.stderr)
        return None

    written = 0
    for name, out in FRAMES.items():
        image = sprite(name)
        if image:
            save(image, OUT / "frames" / f"{out}.webp", 160)
            written += 1
    for name, (out, size) in SINGLES.items():
        image = sprite(name)
        if image:
            save(image, OUT / f"{out}.webp", size, 80)
            written += 1
    # Socketed jewels, by base type ("Time-Lost Ruby") or unique name ("Megalomaniac").
    jewel_sheet = next(sheet for sheet in tree["ddsCoords"] if sheet.startswith("jewel-sockets"))
    for name in sorted(tree["ddsCoords"][jewel_sheet]):
        if not SAFE_NAME.fullmatch(slug(name)):
            continue
        image = sprite(name)
        if image:
            save(image, OUT / "jewels" / f"{slug(name)}.webp", 128)
            written += 1

    # Class and ascendancy art: "ClassesSpirit Walker" → classes/spirit-walker.webp.
    # Only playable ones: the sheet also holds blank art for classes not yet released.
    playable = []
    for entry in tree["classes"]:
        playable.append(entry["background"]["image"])
        playable += [asc["background"]["image"] for asc in entry.get("ascendancies", []) if asc.get("background")]
    for name in sorted(set(playable)):
        out = slug(name.removeprefix("Classes"))
        if not name.startswith("Classes") or not SAFE_NAME.fullmatch(out):
            continue
        image = sprite(name)
        if image:
            save(image, OUT / "classes" / f"{out}.webp", CLASS_ART_SIZE, 78)
            written += 1

    total = sum(f.stat().st_size for f in OUT.rglob("*.webp"))
    print(f"PoE2 tree art {version}: {written} images, {total / 1024:.0f} KB in {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
