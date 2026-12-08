"""Owner switch, on by default: the bridge stops a SynScan mount's fast motion
when the app that drives it falls silent.

The relay of a SynScan mount carries the app's frames untouched (UDP 11880); the
bridge never reads them. Unless the switch auto_policy.synscan_stop_on_silence is
false, the bridge only counts the datagrams relayed towards the mount. When none
has passed for SILENCE_SECONDS after the app was heard (or after the bridge
started), it asks the mount itself, on its own socket, what each axis does:

* ``:f`` (status) on each axis: running or not, GoTo or continuous mode, high
  speed bit;
* for a running axis in the continuous mode at low speed, its speed: ``:a``
  (counts per turn), ``:b`` (timer frequency) and ``:i`` (step period); when the
  board refuses ``:i``, two ``:j`` readings one second apart.

Only an axis turning in the continuous mode faster than THRESHOLD_MULTIPLE
times the sidereal rate (or in the high-speed mode) is stopped: ``:K`` (the
board decelerates), repeated every 0.5 s until ``:f`` reads it standing, then
``:L`` (instant stop) after ESCALATE_SECONDS. A tracking (sidereal, lunar,
solar: about 1x on an equatorial mount, at most 32x as PlanAstro writes it) is
never touched, nor a GoTo, which the board ends by itself. No tracking is
restored afterwards: the app halts the tracking before a glide (the same axis
cannot do both) and does not restore it after one either.

Nothing is sent while the app's datagrams flow, and nothing at all while the
switch is off: no thread, no firewall table, no socket.
"""
import contextlib
import hashlib
import ipaddress
import re
import socket
import threading
import time

PORT = 11880
SIDEREAL_SECONDS = 86164.0905

# PlanAstro's foreground poll is 2 s (mountDefaultPollInterval): 3 s of silence
# is that poll plus a Wi-Fi hiccup, never one missed reply.
SILENCE_SECONDS = 3.0
# Tracking as PlanAstro writes it is at most 32x (lunar or solar near the zenith
# of an alt-azimuth mount); its continuous glides start at 128x (90x per axis on
# a diagonal). Anything at 64x or less is left alone.
THRESHOLD_MULTIPLE = 64.0
TICK_SECONDS = 1.0
RETRY_SECONDS = 2.0
GIVE_UP_SECONDS = 600.0
REPLY_SECONDS = 0.4
ATTEMPTS = 3
RESEND_SECONDS = 0.5
ESCALATE_SECONDS = 3.0
STOP_DEADLINE_SECONDS = 10.0
SPEED_SAMPLE_SECONDS = 1.0

POLICY_FLAG = 'synscan_stop_on_silence'


def journal(text):
    """One line in the bridge log, written at once: the service's stdout is a pipe."""
    print(text, flush=True)


def enabled(config):
    """On unless the owner set the switch to false; an absent switch is on."""
    return (config or {}).get('auto_policy', {}).get(POLICY_FLAG) is not False


class BoardRefused(Exception):
    """The board answered ``!`` (unknown command, motor not stopped, ...)."""


def parse_status(data):
    if not re.fullmatch('[0-9A-Fa-f]{3}', data or ''):
        raise ValueError('Invalid SynScan status')
    mode, motion, init = (int(c, 16) for c in data)
    return {'continuous': bool(mode & 1), 'reverse': bool(mode & 2), 'high_speed': bool(mode & 4),
            'running': bool(motion & 1), 'blocked': bool(motion & 2), 'initialised': bool(init & 1)}


def parse_uint24(data):
    if not re.fullmatch('[0-9A-Fa-f]{6}', data or ''):
        raise ValueError('Invalid SynScan number')
    return int(data[4:6] + data[2:4] + data[0:2], 16)


def multiple_from_period(period, cpr, frequency):
    """Low-speed mode: the board steps once per ``period`` ticks of ``frequency``."""
    if period <= 0 or cpr <= 0 or frequency <= 0:
        return None
    return frequency / period * SIDEREAL_SECONDS / cpr


def multiple_from_positions(first, second, seconds, cpr):
    if seconds <= 0 or cpr <= 0:
        return None
    delta = (second - first) & 0xFFFFFF
    if delta >= 0x800000:
        delta -= 0x1000000
    return abs(delta) / seconds * SIDEREAL_SECONDS / cpr


def classify(status, multiple, threshold=THRESHOLD_MULTIPLE):
    """stopped, goto, slow, fast or undetermined; only ``fast`` is ever stopped."""
    if not status['running']:
        return 'stopped'
    if not status['continuous']:
        return 'goto'
    if status['high_speed']:
        return 'fast'
    if multiple is None:
        return 'undetermined'
    return 'fast' if multiple > threshold else 'slow'


class UdpExchange:
    """One frame, one fresh socket: a late reply can never answer the next frame.

    ``open_socket`` returns a UDP socket already bound where the bridge reaches
    the mount (its interface and address, or inside the isolated namespace).
    Frames go one at a time: the AZ-GTiX takes only the first of frames sent
    together.
    """
    def __init__(self, open_socket, target, port=PORT, timeout=REPLY_SECONDS, attempts=ATTEMPTS):
        # target: an address, or a callable read at each frame (a profile edited meanwhile).
        self.open_socket, self.target, self.port = open_socket, target, port
        self.timeout, self.attempts = timeout, attempts

    def request(self, command, axis, data='', length=0):
        frame = (':' + command + str(axis) + data + '\r').encode('ascii')
        target = str(ipaddress.IPv4Address(self.target() if callable(self.target) else self.target))
        for _ in range(self.attempts):
            with contextlib.closing(self.open_socket()) as stream:
                stream.settimeout(self.timeout)
                stream.sendto(frame, (target, self.port))
                try:
                    while True:
                        reply, origin = stream.recvfrom(64)
                        if origin == (target, self.port):
                            break
                except socket.timeout:
                    continue
            text = reply.decode('ascii', 'replace')
            if re.fullmatch(r'![0-9A-Fa-f]{1,2}\r', text):
                raise BoardRefused(command)
            if re.fullmatch(r'=[0-9A-Fa-f]{%d}\r' % length, text):
                return text[1:-1]
            raise ValueError('Malformed SynScan reply')
        raise TimeoutError('SynScan mount did not answer')


class MountGuard:
    """One SynScan mount: the silence of its app, one check per silence, the stop."""
    def __init__(self, ident, exchange, *, clock=time.monotonic, sleep=time.sleep, log=journal,
                 silence=SILENCE_SECONDS, threshold=THRESHOLD_MULTIPLE):
        self.ident, self.exchange = ident, exchange
        self.clock, self.sleep, self.log = clock, sleep, log
        self.silence, self.threshold = silence, threshold
        self.label = 'synscan-' + hashlib.sha256(ident.encode()).hexdigest()[:8]
        self.count = None
        self.last_heard = None
        self.episode = 'listening'
        self.next_try = 0.0
        self.reason = 'WARMING_UP'
        self.last_stop = None
        self.failures = 0

    def heard(self, count, now):
        """``count``: datagrams relayed towards the mount so far, or None (unknown)."""
        if count is None:
            self.reason = 'COUNTER_UNAVAILABLE'
            return False
        if self.count is None or count != self.count:
            # The first reading (bridge just started, switch just set, mount just
            # linked) counts as heard now: a motion left by a lost app is still
            # checked once, SILENCE_SECONDS later.
            self.count, self.last_heard = count, now
            self.episode, self.next_try, self.failures = 'listening', 0.0, 0
            self.reason = 'CLIENT_ACTIVE'
            return True
        return False

    def tick(self, count, now=None, current=None):
        """One pass. ``current`` re-reads the counter just before a stop."""
        now = self.clock() if now is None else now
        if self.heard(count, now) or count is None:
            return None
        if self.episode != 'listening':
            return None
        quiet = now - self.last_heard
        if quiet < self.silence or now < self.next_try:
            return None
        if quiet > GIVE_UP_SECONDS:
            self.episode, self.reason = 'gave_up', 'MOUNT_NOT_ANSWERING'
            self.log('wifi-bridge: %s client silent, mount never answered the check; given up' % self.label)
            return None
        try:
            result = self.check_and_stop(current)
        except (OSError, ValueError, BoardRefused) as error:
            self.failures += 1
            self.next_try = now + RETRY_SECONDS
            self.reason = 'MOUNT_NOT_ANSWERING'
            if self.failures == 1:
                self.log('wifi-bridge: %s client silent, mount check failed (%s); retrying'
                         % (self.label, type(error).__name__))
            return None
        return result

    def axis(self, axis):
        status = parse_status(self.exchange.request('f', axis, length=3))
        multiple = None
        if status['running'] and status['continuous'] and not status['high_speed']:
            cpr = parse_uint24(self.exchange.request('a', axis, length=6))
            try:
                period = parse_uint24(self.exchange.request('i', axis, length=6))
                frequency = parse_uint24(self.exchange.request('b', axis, length=6))
                multiple = multiple_from_period(period, cpr, frequency)
            except (BoardRefused, ValueError):
                first = parse_uint24(self.exchange.request('j', axis, length=6)); started = self.clock()
                self.sleep(SPEED_SAMPLE_SECONDS)
                second = parse_uint24(self.exchange.request('j', axis, length=6))
                multiple = multiple_from_positions(first, second, self.clock() - started, cpr)
                # The axis may have stopped meanwhile: read it again.
                status = parse_status(self.exchange.request('f', axis, length=3))
        return status, multiple

    def check_and_stop(self, current=None):
        found = {}
        for axis in (1, 2):
            status, multiple = self.axis(axis)
            found[axis] = (classify(status, multiple, self.threshold), multiple)
        fast = [axis for axis, (kind, _) in found.items() if kind == 'fast']
        words = ', '.join('axis %d %s%s' % (axis, kind, '' if multiple is None else ' (%.0fx)' % multiple)
                          for axis, (kind, multiple) in found.items())
        if not fast:
            self.episode, self.reason = 'checked', 'NOTHING_TO_STOP'
            if any(kind == 'undetermined' for kind, _ in found.values()):
                self.reason = 'SPEED_UNDETERMINED'
            self.log('wifi-bridge: %s client silent, %s: nothing stopped' % (self.label, words))
            return {'stopped': [], 'found': {a: k for a, (k, _) in found.items()}}
        if current is not None and current() != self.count:
            # The app spoke again meanwhile: it is there, it drives.
            self.reason = 'CLIENT_ACTIVE'
            self.log('wifi-bridge: %s client back before the stop, nothing sent' % self.label)
            return None
        confirmed, escalated, elapsed = self.stop(fast)
        # Not confirmed: the next check (RETRY_SECONDS later) reads it again and
        # stops again whatever still turns fast.
        self.episode = 'stopped' if confirmed else 'listening'
        if not confirmed:
            self.next_try = self.clock() + RETRY_SECONDS
        self.reason = 'STOPPED' if confirmed else 'STOP_UNCONFIRMED'
        self.last_stop = {'axes': fast, 'confirmed': confirmed, 'reason': 'CLIENT_SILENT',
                          'at': self.clock(), 'instant_stop': escalated}
        self.log('wifi-bridge: %s client silent %.1f s, %s: stop sent to axis %s, %s in %.1f s%s'
                 % (self.label, self.clock() - self.last_heard, words, ' and '.join(map(str, fast)),
                    'confirmed' if confirmed else 'NOT confirmed', elapsed,
                    ', instant stop needed' if escalated else ''))
        return {'stopped': fast, 'confirmed': confirmed, 'found': {a: k for a, (k, _) in found.items()}}

    def stop(self, axes):
        started = self.clock()
        sent = {}
        for axis in axes:
            self.send_stop(axis, 'K')
            sent[axis] = self.clock()
        standing, escalated = set(), False
        while True:
            for axis in axes:
                if axis in standing:
                    continue
                try:
                    if not parse_status(self.exchange.request('f', axis, length=3))['running']:
                        standing.add(axis)
                except (OSError, ValueError, BoardRefused):
                    pass
            now = self.clock()
            if len(standing) == len(axes) or now - started >= STOP_DEADLINE_SECONDS:
                return len(standing) == len(axes), escalated, now - started
            for axis in axes:
                if axis in standing:
                    continue
                if not escalated and now - started >= ESCALATE_SECONDS:
                    self.send_stop(axis, 'L')
                    sent[axis] = now
                elif now - sent[axis] >= RESEND_SECONDS:
                    self.send_stop(axis, 'L' if escalated else 'K')
                    sent[axis] = now
            if not escalated and now - started >= ESCALATE_SECONDS:
                escalated = True
            self.sleep(0.05)

    def send_stop(self, axis, command):
        try:
            self.exchange.request(command, axis)
        except (OSError, ValueError, BoardRefused):
            pass  # The status read says whether it took.

    def public(self, now=None):
        now = self.clock() if now is None else now
        last = None
        if self.last_stop:
            last = {key: self.last_stop[key] for key in ('axes', 'confirmed', 'reason', 'instant_stop')}
            last['age_seconds'] = max(0, int(now - self.last_stop['at']))
        return {'state': self.episode, 'reason': self.reason,
                'client_silent_seconds': None if self.last_heard is None else max(0, int(now - self.last_heard)),
                'last_stop': last}


class SynscanStopGuard:
    """The mounts to watch, one thread while the switch is on and a mount is linked.

    ``read_counts()`` returns {ident: datagrams towards the mount, or None};
    ``exchange_for(ident)`` the UdpExchange of a watched mount.
    """
    def __init__(self, read_counts, exchange_for, *, clock=time.monotonic, sleep=time.sleep, log=journal):
        self.read_counts, self.exchange_for = read_counts, exchange_for
        self.clock, self.sleep, self.log = clock, sleep, log
        self.mounts = {}
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.thread = None

    def watch(self, idents):
        with self.lock:
            for ident in set(self.mounts) - set(idents):
                self.mounts.pop(ident)
            for ident in idents:
                if ident not in self.mounts:
                    self.mounts[ident] = MountGuard(ident, self.exchange_for(ident), clock=self.clock,
                                                    sleep=self.sleep, log=self.log)

    def tick(self):
        with self.lock:
            mounts = dict(self.mounts)
        if not mounts:
            return {}
        try:
            counts = self.read_counts()
        except Exception:
            counts = {}
        results = {}
        for ident, guard in mounts.items():
            current = (lambda ident=ident: self._current(ident))
            results[ident] = guard.tick(counts.get(ident), current=current)
        return results

    def _current(self, ident):
        try:
            return self.read_counts().get(ident)
        except Exception:
            return None

    def start(self):
        if self.thread is None:
            self.thread = threading.Thread(target=self._loop, name='synscan-stop-guard', daemon=True)
            self.thread.start()
        return self

    def _loop(self):
        while not self.stopping.wait(TICK_SECONDS):
            try:
                self.tick()
            except Exception as error:
                print('wifi-bridge: synscan guard error ' + type(error).__name__, flush=True)

    def close(self):
        self.stopping.set()
        if self.thread is not None:
            # A stop under way finishes in its daemon thread; never hold the cycle.
            self.thread.join(timeout=1.0)

    def public(self):
        with self.lock:
            mounts = dict(self.mounts)
        return {'enabled': True, 'silence_seconds': SILENCE_SECONDS, 'threshold_multiple': THRESHOLD_MULTIPLE,
                'mounts': {ident: guard.public() for ident, guard in mounts.items()}}


# --- What the controller binds: counters of relayed datagrams, the mount's socket.

TABLE = 'wifi_bridge_synscan_guard'


def counter_name(ident):
    return 'g_' + hashlib.sha256(ident.encode()).hexdigest()[:16]


def nft_script(targets):
    """Count, never filter: datagrams forwarded towards each watched mount's 11880.

    ``targets``: {ident: (interface, target address)}. The DNAT of the relay runs
    in prerouting, so a forwarded datagram already names the mount here.
    """
    lines = ['table ip %s {' % TABLE]
    for ident in sorted(targets):
        lines.append('counter %s { }' % counter_name(ident))
    lines.append('chain forward { type filter hook forward priority -30; policy accept;')
    for ident, (interface, target) in sorted(targets.items()):
        if not re.fullmatch('[a-zA-Z0-9_.:-]{1,15}', interface):
            raise ValueError('Invalid interface name')
        lines.append('oifname "%s" ip daddr %s udp dport %d counter name %s'
                     % (interface, ipaddress.IPv4Address(target), PORT, counter_name(ident)))
    lines.append('}')
    lines.append('}')
    return 'add table ip %s\ndelete table ip %s\n' % (TABLE, TABLE) + '\n'.join(lines) + '\n'


def parse_nft_counters(raw, idents):
    import json
    data = json.loads(raw)
    found = {}
    for row in data.get('nftables', []):
        counter = row.get('counter') if isinstance(row, dict) else None
        if isinstance(counter, dict) and counter.get('table') == TABLE and type(counter.get('packets')) is int:
            found[counter.get('name')] = counter['packets']
    return {ident: found.get(counter_name(ident)) for ident in idents}


class ForwardedCounts:
    """The firewall side: one owned table, written only when the watched set changes."""
    def __init__(self, run, read):
        self.run, self.read = run, read
        self.targets = None

    def apply(self, targets):
        if targets == self.targets:
            return
        if targets:
            self.run(['nft', '-f', '-'], input=nft_script(targets))
        else:
            self.remove()
        self.targets = dict(targets)

    def remove(self):
        self.run(['nft', 'delete', 'table', 'ip', TABLE], check=False)
        self.targets = None

    def counts(self):
        idents = list(self.targets or ())
        if not idents:
            return {}
        try:
            raw = self.read(['nft', '-j', 'list', 'counters', 'table', 'ip', TABLE])
            return parse_nft_counters(raw, idents)
        except Exception:
            return {ident: None for ident in idents}


def bound_socket(interface, address):
    """A UDP socket that leaves by the mount's own radio, as the readiness probe's."""
    def open_socket():
        stream = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            stream.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, interface.encode() + b'\0')
            stream.bind((str(ipaddress.IPv4Interface(address).ip), 0))
        except BaseException:
            stream.close()
            raise
        return stream
    return open_socket
