"""Bounded, dependency-free checks for the animated NWS KNQA radar product."""

from io import BytesIO
from struct import unpack


MAX_BYTES = 4 * 1024 * 1024
CANVAS = (600, 550)
MAX_FRAMES = 64


def _check_pixels(stream, bits, colors, pixels):
    """Decode GIF LZW lengths and validate every palette index without rasterizing."""
    if not 2 <= bits <= 8:
        raise ValueError("invalid LZW minimum size")
    clear = 1 << bits
    # A dictionary string only combines previously validated literals. Keep
    # lengths instead of expanding strings, including the next-code special case.
    lengths = [1] * clear + [0] * (4096 - clear)
    width = bits + 1
    next_code = clear + 2
    previous = None
    reservoir = available = cursor = 0
    while True:
        while available < width:
            if cursor == len(stream):
                raise ValueError("missing LZW end code")
            reservoir |= stream[cursor] << available
            available += 8
            cursor += 1
        code = reservoir & ((1 << width) - 1)
        reservoir >>= width
        available -= width
        if code == clear:
            width, next_code, previous = bits + 1, clear + 2, 0
            continue
        if previous is None:
            raise ValueError("missing initial LZW clear")
        if code == clear + 1:
            if pixels or cursor != len(stream):
                raise ValueError("wrong frame pixel count or trailing data")
            return
        if code > next_code or (code == next_code and not previous) or colors <= code < clear:
            raise ValueError("invalid LZW reference or color")
        length = previous + 1 if code == next_code else lengths[code]
        pixels -= length
        if pixels < 0:
            raise ValueError("too many pixels")
        if previous and next_code < 4096:
            lengths[next_code] = previous + 1
            next_code += 1
            if next_code == 1 << width and width < 12:
                width += 1
        previous = length


def validate_radar_gif(data):
    """Require the complete loop, including optimized partial-frame updates."""
    if not 1000 <= len(data) <= MAX_BYTES or not data.startswith(b"GIF89a"):
        raise ValueError("bad GIF size or signature")
    source = BytesIO(data)
    source.seek(6)

    def take(count):
        block = source.read(count)
        if len(block) != count:
            raise ValueError("truncated GIF")
        return block

    def palette(flags):
        if not flags & 128:
            return 0
        count = 2 << (flags & 7)
        take(count * 3)
        return count

    def subblocks():
        payload = bytearray()
        while size := take(1)[0]:
            payload.extend(take(size))
        return payload

    width, height, flags, background, _ = unpack("<HHBBB", take(7))
    if (width, height) != CANVAS:
        raise ValueError("unexpected radar dimensions")
    global_colors = palette(flags)
    if global_colors and background >= global_colors:
        raise ValueError("invalid GIF background")
    looping = False
    control = None
    frame = 0
    while True:
        marker = take(1)
        if marker == b";":
            if not looping or frame < 2 or control or source.read(1):
                raise ValueError("incomplete loop or trailing data")
            return
        if marker == b"!":
            label = take(1)
            if label == b"\xf9":
                if control or take(1) != b"\x04":
                    raise ValueError("bad graphic control block")
                control = unpack("<BHB", take(4))
                if take(1) != b"\0" or control[0] & 0xf0:
                    raise ValueError("invalid frame disposal or flags")
            elif label == b"\xff":
                if (looping or frame or take(1) != b"\x0b"
                        or take(11) not in (b"NETSCAPE2.0", b"ANIMEXTS1.0")
                        or take(5) != b"\x03\x01\0\0\0"):
                    raise ValueError("bad radar loop extension")
                looping = True
            elif label == b"\xfe":
                subblocks()  # Comment
            else:
                raise ValueError("unexpected radar GIF extension")
            continue
        if marker != b"," or frame >= MAX_FRAMES or not control or not control[1]:
            raise ValueError("missing or unexpected radar frame or delay")
        x, y, w, h, packed = unpack("<HHHHB", take(9))
        if not w or not h or x + w > width or y + h > height or packed & 0x18:
            raise ValueError("invalid frame bounds or flags")
        colors = palette(packed) or global_colors
        if not colors or (control[0] & 1 and control[2] >= colors):
            raise ValueError("invalid frame colors")
        bits = take(1)[0]
        _check_pixels(subblocks(), bits, colors, w * h)
        frame += 1
        control = None
