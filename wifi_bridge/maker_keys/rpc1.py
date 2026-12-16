"""The Seestar's encrypted session « rpc1 », in pure Python (no crypto package
on the appliance).

The firmware installed with the maker's app 3.5.0 (30/11/2026; S50 Pro
firmware 10.03) joins a `key_envelope` to the result of `verify_client`. The
envelope opens with the owner key (RSA-OAEP, SHA-256 for the hash and for
MGF1, label `"seestar-rpc-envelope-v1:" + challenge`) into 48 bytes: an id of
16 bytes and a secret of 32. Two directional keys follow (HKDF-SHA256, one
block: `PRK = HMAC(id, secret)`, then
`HMAC(PRK, "seestar-rpc-v1/json/" + "c2s" | "s2c" + 0x01)`, first 20 bytes):
AES-128 key = bytes 0 to 15, nonce salt = bytes 16 to 19.

From `pi_is_verified` on, every line travels as `rpc1:` + Base64 of
`id (16) | sequence (8, big-endian) | nonce (12) | AES-128-GCM text | tag (16)`,
the nonce being `salt | sequence` and the associated data
`"seestar-field-v1" | direction (0 from the client, 1 from the telescope) |
the 36 header bytes | 00 04 | "json" | six zero bytes`. The sent sequence
starts at 1; a received one must grow.

Transcribed from OmnAstro's `seestar_rpc_session.dart`, itself checked on a
real S50 Pro on 01/12/2026. A firmware that joins no envelope keeps the clear
exchange. Nothing here is logged or put in an exception's text.
"""
import base64
import binascii
import hashlib
import hmac

PREFIX = b'rpc1:'
MAX_FRAME = 64 * 1024


class Failure(ValueError):
    """One word, no content: envelope, unwrap, material, frame, replay, tag, text."""
    def __init__(self, reason): super().__init__(reason); self.reason = reason


# --- AES-128, encryption only (GCM never decrypts a block) -----------------

def _xtime(a): return ((a << 1) ^ 0x1b) & 0xff if a & 0x80 else a << 1


def _gf(a, b):
    out = 0
    while b:
        if b & 1: out ^= a
        a, b = _xtime(a), b >> 1
    return out


def _sbox():
    box = bytearray(256)
    for x in range(256):
        inverse = next((y for y in range(1, 256) if _gf(x, y) == 1), 0)
        rotl = lambda v, n: (v << n | v >> (8-n)) & 0xff
        box[x] = inverse ^ rotl(inverse, 1) ^ rotl(inverse, 2) ^ rotl(inverse, 3) ^ rotl(inverse, 4) ^ 0x63
    return bytes(box)


SBOX = _sbox()
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36)


def _expand(key):
    if len(key) != 16: raise Failure('material')
    words = [list(key[i:i+4]) for i in range(0, 16, 4)]
    for i in range(4, 44):
        word = list(words[i-1])
        if i % 4 == 0:
            word = [SBOX[b] for b in word[1:] + word[:1]]
            word[0] ^= _RCON[i//4-1]
        words.append([a ^ b for a, b in zip(words[i-4], word)])
    return [sum(words[r*4:r*4+4], []) for r in range(11)]


def _encrypt_block(rounds, block):
    s = [a ^ b for a, b in zip(block, rounds[0])]
    for r in range(1, 11):
        s = [SBOX[b] for b in s]
        s = [s[(i + 4*(i % 4)) % 16] for i in range(16)]  # ShiftRows (column-major)
        if r != 10:
            mixed = []
            for c in range(4):
                a = s[c*4:c*4+4]; t = a[0] ^ a[1] ^ a[2] ^ a[3]
                mixed += [a[i] ^ t ^ _xtime(a[i] ^ a[(i+1) % 4]) for i in range(4)]
            s = mixed
        s = [a ^ b for a, b in zip(s, rounds[r])]
    return bytes(s)


# --- GCM -------------------------------------------------------------------

_R = 0xe1 << 120


def _gmul(x, y):
    z, v = 0, y
    for i in range(127, -1, -1):
        if x >> i & 1: z ^= v
        v = (v >> 1) ^ _R if v & 1 else v >> 1
    return z


def _ghash(h, aad, text):
    def blocks(data):
        for i in range(0, len(data), 16):
            yield int.from_bytes(data[i:i+16].ljust(16, b'\0'))
    y = 0
    for block in blocks(aad): y = _gmul(y ^ block, h)
    for block in blocks(text): y = _gmul(y ^ block, h)
    return _gmul(y ^ (len(aad)*8 << 64 | len(text)*8), h)


def _ctr(rounds, counter, data):
    out = bytearray()
    for i in range(0, len(data), 16):
        counter = counter[:12] + ((int.from_bytes(counter[12:])+1) & 0xffffffff).to_bytes(4)
        stream = _encrypt_block(rounds, counter)
        out += bytes(a ^ b for a, b in zip(data[i:i+16], stream))
    return bytes(out)


def gcm_seal(key, nonce, aad, plain):
    rounds = _expand(key)
    h = int.from_bytes(_encrypt_block(rounds, bytes(16)))
    j0 = nonce + b'\0\0\0\1'
    text = _ctr(rounds, j0, plain)
    tag = (_ghash(h, aad, text) ^ int.from_bytes(_encrypt_block(rounds, j0))).to_bytes(16)
    return text + tag


def gcm_open(key, nonce, aad, sealed):
    if len(sealed) < 16: raise Failure('tag')
    rounds = _expand(key)
    h = int.from_bytes(_encrypt_block(rounds, bytes(16)))
    j0 = nonce + b'\0\0\0\1'
    text, tag = sealed[:-16], sealed[-16:]
    expected = (_ghash(h, aad, text) ^ int.from_bytes(_encrypt_block(rounds, j0))).to_bytes(16)
    if not hmac.compare_digest(expected, tag): raise Failure('tag')
    return _ctr(rounds, j0, text)


# --- RSA-OAEP (SHA-256, MGF1-SHA-256) --------------------------------------

def _mgf1(seed, size):
    out = b''
    for counter in range((size+31)//32): out += hashlib.sha256(seed + counter.to_bytes(4)).digest()
    return out[:size]


def oaep_decrypt(key, data, label):
    size = (key.n.bit_length()+7)//8
    if len(data) != size or size < 2*32+2: raise Failure('unwrap')
    c = int.from_bytes(data)
    if c >= key.n: raise Failure('unwrap')
    left, right = pow(c, key.dp, key.p), pow(c, key.dq, key.q)
    m = right + key.q*((left-right)*key.qi % key.p)
    if pow(m, key.e, key.n) != c: raise Failure('unwrap')
    em = m.to_bytes(size)
    masked_seed, masked_db = em[1:33], em[33:]
    seed = bytes(a ^ b for a, b in zip(masked_seed, _mgf1(masked_db, 32)))
    db = bytes(a ^ b for a, b in zip(masked_db, _mgf1(seed, size-33)))
    rest = db[32:].lstrip(b'\0')
    # One combined check so a bad padding and a bad label look alike.
    if not (em[0] == 0 and hmac.compare_digest(db[:32], hashlib.sha256(label).digest()) and rest[:1] == b'\1'):
        raise Failure('unwrap')
    return rest[1:]


def oaep_encrypt(n, e, message, label, seed):
    """The telescope's side, for tests only."""
    size = (n.bit_length()+7)//8
    db = hashlib.sha256(label).digest() + b'\0'*(size-len(message)-66) + b'\1' + message
    masked_db = bytes(a ^ b for a, b in zip(db, _mgf1(seed, size-33)))
    masked_seed = bytes(a ^ b for a, b in zip(seed, _mgf1(masked_db, 32)))
    return pow(int.from_bytes(b'\0' + masked_seed + masked_db), e, n).to_bytes(size)


# --- The session -----------------------------------------------------------

ENVELOPE = {'version': 1, 'wrap': 'RSA-OAEP-SHA256', 'kdf': 'HKDF-SHA256', 'cipher': 'AES-128-GCM', 'msg_fmt': 'rpc1'}


def associated_data(direction, header):
    return b'seestar-field-v1' + bytes((direction,)) + bytes(header) + b'\0\4json' + bytes(6)


class Session:
    def __init__(self, material, device=False):
        if len(material) != 48: raise Failure('material')
        self.id = bytes(material[:16])
        prk = hmac.digest(self.id, bytes(material[16:]), 'sha256')
        def derive(label): return hmac.digest(prk, b'seestar-rpc-v1/json/' + label + b'\1', 'sha256')[:20]
        c2s, s2c = derive(b'c2s'), derive(b's2c')
        self._out, self._in, self._direction = (s2c, c2s, 1) if device else (c2s, s2c, 0)
        self.sent = self.received = 0

    @classmethod
    def from_envelope(cls, key, envelope, challenge):
        if not isinstance(envelope, dict) or any(envelope.get(k) != v for k, v in ENVELOPE.items()):
            raise Failure('envelope')
        data = envelope.get('data')
        if not isinstance(data, str) or len(data) > 2048: raise Failure('envelope')
        try: wrapped = base64.b64decode(data, validate=True)
        except (ValueError, binascii.Error): raise Failure('envelope') from None
        material = bytearray(oaep_decrypt(key, wrapped, b'seestar-rpc-envelope-v1:' + challenge.encode('utf-8')))
        try: return cls(material)
        finally: material[:] = bytes(len(material))

    def encode(self, line):
        """One JSON line (bytes, no line end) as an encrypted line, no line end."""
        self.sent += 1
        sequence = self.sent.to_bytes(8)
        nonce = self._out[16:20] + sequence
        header = self.id + sequence + nonce
        sealed = gcm_seal(self._out[:16], nonce, associated_data(self._direction, header), bytes(line))
        return PREFIX + base64.b64encode(header + sealed)

    def decode(self, line):
        """The JSON bytes of an encrypted line; a refused frame changes nothing."""
        if len(line) > MAX_FRAME or not bytes(line[:5]) == PREFIX: raise Failure('frame')
        try: raw = base64.b64decode(bytes(line[5:]).strip(), validate=True)
        except (ValueError, binascii.Error): raise Failure('frame') from None
        if len(raw) < 52 or not hmac.compare_digest(raw[:16], self.id): raise Failure('frame')
        sequence = int.from_bytes(raw[16:24])
        if sequence <= self.received: raise Failure('replay')
        if not hmac.compare_digest(raw[24:36], self._in[16:20] + raw[16:24]): raise Failure('frame')
        plain = gcm_open(self._in[:16], raw[24:36], associated_data(1-self._direction, raw[:36]), raw[36:])
        if b'\0' in plain: raise Failure('text')
        try: plain.decode('utf-8')
        except UnicodeDecodeError: raise Failure('text') from None
        self.received = sequence
        return plain
