"""The bridge's own stop of a SynScan mount whose app fell silent (off by default).

A fake SynScan board answers on 127.0.0.1 as the motor controller does (one frame
per datagram, replies to the sender); a fake relay plays the app (its frames reach
the board and the relay's counter grows). The guard runs on a fake clock.
"""
import socket
import threading
import types
import unittest
from unittest import mock

from wifi_bridge import synscan_guard as sg

CPR = 3628800
FREQ = 16000000


def period_for(multiple):
    return round(FREQ / (multiple * CPR / sg.SIDEREAL_SECONDS))


def hex24(value):
    text = '%06X' % value
    return text[4:6] + text[2:4] + text[0:2]


class Clock:
    def __init__(self): self.t = 1000.0
    def __call__(self): return self.t
    def sleep(self, seconds): self.t += seconds


class FakeBoard:
    """Sky-Watcher motor controller over UDP, enough for the guard and the app."""
    def __init__(self, clock, *, knows_i=True, decel_reads=2, ignores_k=False, silent=False):
        self.clock, self.knows_i, self.decel_reads = clock, knows_i, decel_reads
        self.ignores_k, self.silent = ignores_k, silent
        self.axes = {a: {'running': False, 'mode': 1, 'reverse': False, 'period': 0, 'position': 0x800000,
                         'target': 0x800000, 'braking': None, 'at': clock()} for a in (1, 2)}
        self.frames = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(('127.0.0.1', 0))
        self.port = self.sock.getsockname()[1]
        self.stopping = threading.Event()
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def close(self):
        self.stopping.set(); self.sock.close()

    def counts_per_second(self, axis):
        a = self.axes[axis]
        if not a['running'] or a['mode'] in (0, 2) or not a['period']: return 0.0
        ratio = 16 if a['mode'] == 3 else 1
        return FREQ * ratio / a['period'] * (-1 if a['reverse'] else 1)

    def advance(self):
        now = self.clock()
        for axis, a in self.axes.items():
            a['position'] = (a['position'] + round(self.counts_per_second(axis) * (now - a['at']))) & 0xFFFFFF
            a['at'] = now

    def serve(self):
        while not self.stopping.is_set():
            try:
                data, origin = self.sock.recvfrom(64)
            except OSError:
                return
            text = data.decode()
            self.frames.append((origin[1], text))
            if self.silent: continue
            reply = self.answer(text)
            if reply is not None:
                self.sock.sendto(reply.encode(), origin)

    def answer(self, text):
        command, axis, body = text[1], int(text[2]), text[3:-1]
        self.advance()
        a = self.axes[axis]
        if command == 'e': return '=0336C5\r'
        if command == 'a': return '=' + hex24(CPR) + '\r'
        if command == 'b': return '=' + hex24(FREQ) + '\r'
        if command == 'g': return '=10\r'
        if command == 'i': return ('=' + hex24(a['period']) + '\r') if self.knows_i else '!0\r'
        if command == 'j': return '=' + hex24(a['position']) + '\r'
        if command == 'f':
            if a['braking'] is not None:
                if a['braking'] <= 0: a['running'], a['braking'] = False, None
                else: a['braking'] -= 1
            mode = (1 if a['mode'] in (1, 3) else 0) | (2 if a['reverse'] else 0) | (4 if a['mode'] in (0, 3) else 0)
            return '=%X%X1\r' % (mode, 1 if a['running'] else 0)
        if command == 'G':
            if a['running']: return '!2\r'
            a['mode'], a['reverse'] = int(body[0]), body[1] == '1'; return '=\r'
        if command == 'I':
            a['period'] = int(body[4:6] + body[2:4] + body[0:2], 16); return '=\r'
        if command == 'S':
            a['target'] = int(body[4:6] + body[2:4] + body[0:2], 16); return '=\r'
        if command == 'J':
            a['running'] = True; return '=\r'
        if command == 'K':
            if not self.ignores_k and a['running'] and a['braking'] is None: a['braking'] = self.decel_reads
            return '=\r'
        if command == 'L':
            a['running'], a['braking'] = False, None; return '=\r'
        return '!0\r'


class FakeApp:
    """The app behind the relay: its frames reach the board, the counter grows."""
    def __init__(self, board):
        self.board = board
        self.count = 0
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.settimeout(1)

    def send(self, command, axis, data=''):
        self.count += 1
        self.sock.sendto((':%s%d%s\r' % (command, axis, data)).encode(), ('127.0.0.1', self.board.port))
        return self.sock.recvfrom(64)[0].decode()

    def glide(self, axis, multiple, reverse=False):
        high = multiple > 128
        period = period_for(multiple / (16 if high else 1))
        self.send('G', axis, ('3' if high else '1') + ('1' if reverse else '0'))
        self.send('I', axis, hex24(period))
        self.send('J', axis)

    def track(self, axis, multiple):
        self.glide(axis, multiple)

    def goto(self, axis, counts):
        self.send('G', axis, '00')
        self.send('S', axis, hex24(counts))
        self.send('J', axis)

    def poll(self):
        for axis in (1, 2):
            self.send('j', axis); self.send('f', axis)

    def close(self):
        self.sock.close()


class GuardCase(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.logs = []

    def board(self, **kwargs):
        board = FakeBoard(self.clock, **kwargs)
        self.addCleanup(board.close)
        app = FakeApp(board)
        self.addCleanup(app.close)
        return board, app

    def guard(self, board, app):
        exchange = sg.UdpExchange(lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM), '127.0.0.1',
                                  port=board.port, timeout=0.2, attempts=2)
        return sg.MountGuard('mount-a', exchange, clock=self.clock, sleep=self.clock.sleep, log=self.logs.append)

    def guard_frames(self, board, app):
        app_port = app.sock.getsockname()[1]
        return [text for port, text in board.frames if port != app_port]

    def run_for(self, guard, app, seconds, step=0.5, *, app_every=None):
        """Tick every ``step`` s of fake time; the app polls every ``app_every`` s."""
        results = []
        elapsed, last_poll = 0.0, 0.0
        while elapsed < seconds:
            if app_every is not None and elapsed - last_poll >= app_every:
                app.poll(); last_poll = elapsed
            result = guard.tick(app.count, current=lambda: app.count)
            if result: results.append(result)
            self.clock.sleep(step); elapsed += step
        return results

    def stops(self, board, app):
        return [f for f in self.guard_frames(board, app) if f[1] in 'KL']


class Classification(unittest.TestCase):
    def test_tracking_rates_are_never_fast(self):
        running = {'running': True, 'continuous': True, 'high_speed': False}
        for multiple in (1.0, 0.9661, 0.9973, 1.0027, 32.0, 64.0):
            self.assertNotEqual(sg.classify(running, multiple), 'fast', multiple)
        for multiple in (64.1, 90.5, 128, 800, 1000):
            self.assertEqual(sg.classify(running, multiple), 'fast', multiple)
        self.assertEqual(sg.classify(dict(running, high_speed=True), None), 'fast')
        self.assertEqual(sg.classify(dict(running, continuous=False), 1000), 'goto')
        self.assertEqual(sg.classify(dict(running, running=False), 1000), 'stopped')
        self.assertEqual(sg.classify(running, None), 'undetermined')

    def test_speed_from_period_and_positions(self):
        self.assertAlmostEqual(sg.multiple_from_period(period_for(1), CPR, FREQ), 1, places=2)
        self.assertAlmostEqual(sg.multiple_from_period(period_for(128), CPR, FREQ), 128, delta=0.5)
        per_second = 1000 * CPR / sg.SIDEREAL_SECONDS
        self.assertAlmostEqual(sg.multiple_from_positions(0xFFFFF0, (0xFFFFF0 + round(per_second)) & 0xFFFFFF, 1, CPR), 1000, delta=1)
        self.assertAlmostEqual(sg.multiple_from_positions(10, (10 - round(per_second)) & 0xFFFFFF, 1, CPR), 1000, delta=1)

    def test_status_bits(self):
        self.assertEqual(sg.parse_status('511'), {'continuous': True, 'reverse': False, 'high_speed': True,
                                                  'running': True, 'blocked': False, 'initialised': True})
        self.assertFalse(sg.parse_status('101')['running'])


class Switch(unittest.TestCase):
    def test_on_unless_set_false(self):
        for config in ({}, {'auto_policy': {}}, {'auto_policy': {'synscan_stop_on_silence': True}}, None):
            self.assertTrue(sg.enabled(config))
        self.assertFalse(sg.enabled({'auto_policy': {'synscan_stop_on_silence': False}}))

    def test_controller_does_nothing_while_off(self):
        from wifi_bridge.controller import Controller
        fake = types.SimpleNamespace(demo=False)
        links = {'m': {'device': {'name': 'wlan2'}, 'address': '192.168.4.2/24', 'target': '192.168.4.1', 'isolated': False}}
        with mock.patch('wifi_bridge.network.run', side_effect=AssertionError('no command while off')), \
             mock.patch('socket.socket', side_effect=AssertionError('no socket while off')), \
             mock.patch('threading.Thread', side_effect=AssertionError('no thread while off')):
            Controller._synscan_guard_sync(fake, {'auto_policy': {'synscan_stop_on_silence': False}}, links)
            # On by default, but nothing either while no SynScan mount is linked.
            Controller._synscan_guard_sync(fake, {}, {})
            Controller._synscan_guard_sync(fake, {'auto_policy': {}}, {})
        self.assertFalse(hasattr(fake, 'synscan_guard'))
        self.assertEqual(vars(fake), {'demo': False})

    def test_controller_switch_on_then_off(self):
        from wifi_bridge.controller import Controller
        calls = []
        fake = types.SimpleNamespace(demo=False, net=types.SimpleNamespace())
        links = {'m': {'device': {'name': 'wlan2'}, 'address': '192.168.4.2/24', 'target': '192.168.4.1', 'isolated': False}}
        with mock.patch('wifi_bridge.network.run', side_effect=lambda args, **kw: calls.append((args, kw.get('input')))), \
             mock.patch.object(sg.SynscanStopGuard, 'start', lambda self: self):
            Controller._synscan_guard_sync(fake, {'auto_policy': {'synscan_stop_on_silence': True}}, links)
            self.assertIsNotNone(fake.synscan_guard)
            self.assertEqual(calls[0][0], ['nft', '-f', '-'])
            self.assertIn('ip daddr 192.168.4.1 udp dport 11880 counter name', calls[0][1])
            Controller._synscan_guard_sync(fake, {'auto_policy': {'synscan_stop_on_silence': True}}, links)
            self.assertEqual(len(calls), 1)  # unchanged plan, table untouched
            Controller._synscan_guard_sync(fake, {'auto_policy': {'synscan_stop_on_silence': False}}, links)
            self.assertIsNone(fake.synscan_guard)
            Controller._synscan_guard_sync(fake, {}, links)  # absent switch: on
            self.assertIsNotNone(fake.synscan_guard)
            Controller._synscan_guard_sync(fake, {}, {})  # last SynScan mount unlinked
            self.assertIsNone(fake.synscan_guard)
            self.assertEqual(calls[-1][0], ['nft', 'delete', 'table', 'ip', sg.TABLE])

    def test_firewall_table_only_counts(self):
        script = sg.nft_script({'m': ('wlan2', '192.168.4.1')})
        self.assertIn('policy accept;', script)
        body = script.split('chain forward', 1)[1]
        for verdict in (' drop', ' reject', ' dnat', ' snat', ' masquerade', ' queue'):
            self.assertNotIn(verdict, body)
        self.assertIn('oifname "wlan2" ip daddr 192.168.4.1 udp dport 11880 counter name ' + sg.counter_name('m'), script)
        with self.assertRaises(ValueError):
            sg.nft_script({'m': ('wlan2"; drop', '192.168.4.1')})

    def test_config_accepts_the_switch_and_keeps_it_absent(self):
        from wifi_bridge.config import validated_auto_policy, auto_policy, Invalid
        self.assertNotIn('synscan_stop_on_silence', auto_policy({}))
        self.assertTrue(validated_auto_policy({'auto_policy': {'synscan_stop_on_silence': True}}, {})['synscan_stop_on_silence'])
        with self.assertRaises(Invalid):
            validated_auto_policy({'auto_policy': {'synscan_stop_on_silence': 'yes'}}, {})


class Silence(GuardCase):
    def test_fast_glide_then_silence_is_stopped_within_the_delay(self):
        for multiple in (1000, 800, 256, 128):
            with self.subTest(multiple=multiple):
                self.clock = Clock(); self.logs = []
                board, app = self.board()
                guard = self.guard(board, app)
                app.glide(1, multiple)
                guard.tick(app.count)
                self.run_for(guard, app, 2.5)
                self.assertEqual(self.guard_frames(board, app), [], 'nothing sent before the delay')
                results = self.run_for(guard, app, 1.0)
                self.assertEqual(results[0]['stopped'], [1])
                self.assertTrue(results[0]['confirmed'])
                self.assertFalse(board.axes[1]['running'])
                self.assertEqual(self.stops(board, app)[0], ':K1\r')
                self.assertEqual(guard.public()['last_stop']['axes'], [1])
                self.assertIn('stop sent to axis 1, confirmed', self.logs[-1])

    def test_tracking_is_never_stopped(self):
        rates = {'sidereal': 1.0, 'lunar': 0.9661, 'solar': 0.9973, 'king': 1.0027, 'alt-az near zenith': 32.0}
        for name, multiple in rates.items():
            with self.subTest(rate=name):
                self.clock = Clock(); self.logs = []
                board, app = self.board()
                guard = self.guard(board, app)
                app.track(1, multiple)
                app.track(2, multiple / 3)
                guard.tick(app.count)
                self.run_for(guard, app, 3600, step=1.0)
                self.assertEqual(self.stops(board, app), [])
                self.assertTrue(board.axes[1]['running'] and board.axes[2]['running'])
                # One read-only check per silence, never more.
                self.assertTrue(all(f[1] in 'fai' or f[1] == 'b' for f in self.guard_frames(board, app)))
                self.assertEqual(guard.public()['state'], 'checked')

    def test_tracking_resumed_by_the_app_after_a_silence_is_checked_again_never_stopped(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.track(1, 1.0)
        for _ in range(5):
            self.run_for(guard, app, 10)
            app.poll()
        self.assertEqual(self.stops(board, app), [])
        self.assertTrue(board.axes[1]['running'])

    def test_goto_under_way_is_left_to_end(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.goto(1, 0x900000)
        app.goto(2, 0x700000)
        guard.tick(app.count)
        self.run_for(guard, app, 30)
        self.assertEqual(self.stops(board, app), [])
        self.assertTrue(board.axes[1]['running'])
        self.assertIn('axis 1 goto', self.logs[-1])

    def test_app_back_before_the_delay_means_nothing_sent(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 1000)
        guard.tick(app.count)
        self.run_for(guard, app, 60, app_every=2.0)
        self.assertEqual(self.guard_frames(board, app), [])
        self.assertTrue(board.axes[1]['running'])

    def test_short_network_hiccup_means_nothing_sent(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 1000)
        guard.tick(app.count)
        for gap in (0.5, 1.0, 2.0, 2.5):
            self.run_for(guard, app, gap)
            app.poll()
        self.assertEqual(self.guard_frames(board, app), [])

    def test_app_back_between_check_and_stop_means_no_stop(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 1000)
        guard.tick(app.count)
        self.clock.sleep(3.5)
        result = guard.tick(app.count, current=lambda: app.count + 1)
        self.assertIsNone(result)
        self.assertEqual(self.stops(board, app), [])

    def test_bridge_restarted_during_a_glide(self):
        board, app = self.board()
        app.glide(2, 1000, reverse=True)
        # A new service: no memory, the counter read for the first time.
        guard = self.guard(board, app)
        self.run_for(guard, app, 4.0)
        self.assertFalse(board.axes[2]['running'])
        self.assertEqual(self.stops(board, app)[0], ':K2\r')

    def test_two_axes_fast_both_stopped(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 707); app.glide(2, 707, reverse=True)
        guard.tick(app.count)
        results = self.run_for(guard, app, 4.0)
        self.assertEqual(results[0]['stopped'], [1, 2])
        self.assertFalse(board.axes[1]['running'] or board.axes[2]['running'])

    def test_fast_axis_stopped_tracking_axis_kept(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.track(1, 1.0); app.glide(2, 800)
        guard.tick(app.count)
        results = self.run_for(guard, app, 4.0)
        self.assertEqual(results[0]['stopped'], [2])
        self.assertTrue(board.axes[1]['running'])
        self.assertNotIn(':K1\r', self.stops(board, app))
        self.assertNotIn(':L1\r', self.stops(board, app))

    def test_board_without_step_period_inquiry_measures_by_positions(self):
        board, app = self.board(knows_i=False)
        guard = self.guard(board, app)
        app.glide(1, 128); app.track(2, 1.0)
        guard.tick(app.count)
        results = self.run_for(guard, app, 6.0)
        self.assertEqual(results[0]['stopped'], [1])
        self.assertTrue(board.axes[2]['running'])

    def test_stop_repeated_then_instant_stop_when_the_axis_keeps_turning(self):
        board, app = self.board(ignores_k=True)
        guard = self.guard(board, app)
        app.glide(1, 1000)
        guard.tick(app.count)
        results = self.run_for(guard, app, 4.0)
        self.assertTrue(results[0]['confirmed'])
        stops = self.stops(board, app)
        self.assertGreaterEqual(stops.count(':K1\r'), 3)
        self.assertIn(':L1\r', stops)
        self.assertTrue(guard.public()['last_stop']['instant_stop'])

    def test_mount_not_answering_is_retried_without_error(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 1000)
        guard.tick(app.count)
        board.silent = True
        self.run_for(guard, app, 6.0)
        self.assertEqual(guard.public()['reason'], 'MOUNT_NOT_ANSWERING')
        board.silent = False
        self.run_for(guard, app, 4.0)
        self.assertFalse(board.axes[1]['running'])

    def test_unknown_counter_never_acts(self):
        board, app = self.board()
        guard = self.guard(board, app)
        app.glide(1, 1000)
        for _ in range(20):
            guard.tick(None); self.clock.sleep(1)
        self.assertEqual(self.guard_frames(board, app), [])
        self.assertEqual(guard.public()['reason'], 'COUNTER_UNAVAILABLE')

    def test_counts_parsing(self):
        raw = ('{"nftables": [{"metainfo": {}}, {"counter": {"family": "ip", "name": "%s", "table": "%s", '
               '"handle": 3, "packets": 42, "bytes": 900}}]}' % (sg.counter_name('m'), sg.TABLE))
        self.assertEqual(sg.parse_nft_counters(raw, ['m', 'other']), {'m': 42, 'other': None})


if __name__ == '__main__':
    unittest.main()


class JournalTests(unittest.TestCase):
    def test_guard_lines_reach_the_service_log_at_once(self):
        # Bench rc2: "stop sent" lines stayed in the stdout buffer of the service.
        self.assertIs(sg.MountGuard('m', None).log, sg.journal)
        self.assertIs(sg.SynscanStopGuard(dict, None).log, sg.journal)
        with mock.patch('builtins.print') as printed:
            sg.journal('wifi-bridge: line')
        printed.assert_called_once_with('wifi-bridge: line', flush=True)

    def test_services_run_python_unbuffered(self):
        import pathlib
        root = pathlib.Path(__file__).resolve().parents[1]
        if not (root / 'image/pi5/wifi-bridge').exists():
            self.skipTest('service files are not part of this tree')
        self.assertIn('command_args="-u -m wifi_bridge', (root / 'image/pi5/wifi-bridge').read_text())
        self.assertIn('command_args="-u -m wifi_bridge"', (root / 'image/alpine/openrc/wifi-bridge').read_text())
        self.assertIn('ExecStart=/usr/bin/python3 -u -m wifi_bridge\n', (root / 'systemd/wifi-bridge.service').read_text())
