"""Browser admin sessions that survive a restart of the service or of the bridge.

Owner decision, 16/12/2026: a phone stays signed in for a few days, even after a reboot.
Only a SHA-256 digest of each cookie token reaches the disk; the CSRF token is
derived from the cookie token with a private key, so neither can be read back
from the file. App (bearer) tokens stay in memory only.

The Pi has no real-time clock and may boot in 1970: the lifetime is counted in
bridge running time, and also capped by the wall clock when that clock is set.
Callers hold the shared auth lock.
"""
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path

from .config import atomic_json

LIFETIME = 7 * 24 * 3600
SAVE_EVERY = 600
LIMIT = 32
CLOCK_SET = 1_767_225_600  # 2026-01-01 UTC: before it, the wall clock is not set


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


class SessionTable(dict):
    """token -> session, as before; browser sessions also kept, hashed, on disk."""

    def __init__(self, directory=None, monotonic=time.monotonic, wall=time.time):
        super().__init__()
        self.path = Path(directory) / 'admin-sessions.json' if directory else None
        self.key_path = Path(directory) / 'admin-session-key' if directory else None
        self.monotonic, self.wall = monotonic, wall
        self.saved_at = None
        self.stored = {}
        self.key = None
        if self.path:
            self.key = self._load_key()
            self.stored = self._load()

    # --- private files -------------------------------------------------------
    def _load_key(self):
        try:
            value = bytes.fromhex(self.key_path.read_text().strip())
            if len(value) == 32:
                return value
        except (OSError, ValueError):
            pass
        value = secrets.token_bytes(32)
        self.key_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.key_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as stream:
            stream.write(value.hex())
        # A new key makes any older stored session unusable.
        try:
            self.path.unlink()
        except OSError:
            pass
        return value

    def _load(self):
        try:
            data = json.loads(self.path.read_text())
            rows = data.get('sessions', []) if data.get('version') == 1 else []
        except (OSError, ValueError, AttributeError):
            return {}
        now, wall = self.monotonic(), self.wall()
        stored = {}
        for row in rows[:LIMIT]:
            try:
                ident, remaining, issued = row['token_sha256'], float(row['remaining']), float(row['issued_wall'])
                if len(ident) != 64 or int(ident, 16) < 0 or remaining <= 0: continue
                if row.get('transport') not in ('http', 'https'): continue
                if self._wall_expired(issued, wall): continue
                stored[ident] = {'expires': now + min(remaining, LIFETIME), 'issued_wall': issued,
                                 'transport': row['transport'], 'tls_identity': row.get('tls_identity')}
            except (KeyError, TypeError, ValueError):
                continue
        return stored

    @staticmethod
    def _wall_expired(issued, wall):
        return issued >= CLOCK_SET and wall >= CLOCK_SET and wall - issued > LIFETIME

    def save(self, force=True):
        if not self.path: return
        now = self.monotonic()
        if not force and self.saved_at is not None and now - self.saved_at < SAVE_EVERY: return
        self.stored = {k: v for k, v in self.stored.items() if v['expires'] > now}
        rows = [{'token_sha256': k, 'remaining': round(v['expires'] - now), 'issued_wall': v['issued_wall'],
                 'transport': v['transport'], 'tls_identity': v['tls_identity']} for k, v in self.stored.items()]
        try:
            if rows:
                atomic_json(self.path, {'version': 1, 'sessions': rows})
            else:
                self.path.unlink(missing_ok=True)
        except OSError:
            return  # Kept in memory; tried again at the next change.
        self.saved_at = now

    # --- session values ------------------------------------------------------
    def csrf(self, token):
        if self.key is None:
            return secrets.token_urlsafe(32)
        return hmac.new(self.key, b'csrf:' + token.encode(), hashlib.sha256).hexdigest()

    def browser(self, token, transport, tls_identity):
        """A new browser admin session: in memory, and hashed on disk."""
        now = self.monotonic()
        value = {'csrf': self.csrf(token), 'expires': now + LIFETIME, 'kind': 'browser', 'scopes': ['admin'],
                 'client_id': None, 'transport': transport, 'tls_identity': tls_identity}
        dict.__setitem__(self, token, value)
        if self.path:
            self.stored[digest(token)] = {'expires': value['expires'], 'issued_wall': self.wall(),
                                          'transport': transport, 'tls_identity': tls_identity}
            while len(self.stored) > LIMIT:
                del self.stored[min(self.stored, key=lambda k: self.stored[k]['expires'])]
            self.save()
        return value

    def restore(self, token):
        """The session of a cookie issued before a restart, or None."""
        if not token or not self.path: return None
        ident = digest(token)
        row = self.stored.get(ident)
        now = self.monotonic()
        if not row or row['expires'] <= now or self._wall_expired(row['issued_wall'], self.wall()):
            if row:
                del self.stored[ident]
                self.save()
            return None
        value = {'csrf': self.csrf(token), 'expires': row['expires'], 'kind': 'browser', 'scopes': ['admin'],
                 'client_id': None, 'transport': row['transport'], 'tls_identity': row['tls_identity']}
        dict.__setitem__(self, token, value)
        return value

    def touch(self):
        """Keep the remaining lifetime on disk close to the truth (at most every 10 min)."""
        self.save(force=False)

    # --- every removal also reaches the disk ---------------------------------
    def replace(self, values):
        """Assignment of a filtered table: removed tokens leave the disk too."""
        removed = [token for token in self if token not in values]
        dict.clear(self)
        dict.update(self, values)
        if self.path and removed:
            changed = False
            for token in removed:
                if self.stored.pop(digest(token), None) is not None: changed = True
            if changed: self.save()

    def clear(self):
        dict.clear(self)
        if self.path and self.stored:
            self.stored = {}
            self.save()

    def pop(self, token, *default):
        value = dict.pop(self, token, *default)
        if self.path and isinstance(token, str) and self.stored.pop(digest(token), None) is not None:
            self.save()
        return value

    def __delitem__(self, token):
        self.pop(token)

    def active(self):
        """Every live session count, the stored ones not yet seen since the restart included."""
        now = self.monotonic()
        return len(self) + sum(1 for k, v in self.stored.items() if v['expires'] > now
                               and not any(digest(t) == k for t in self))
