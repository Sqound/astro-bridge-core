"""Browser admin sessions survive restarts for a few days (owner decision, 16/12/2026)."""
import http.client
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from wifi_bridge.admin_sessions import LIFETIME, SessionTable, digest
from test_bridge import Fixture


class Clock:
    def __init__(self, mono=1000.0, wall=1_790_000_000.0):
        self.mono, self.wall_now = mono, wall

    def monotonic(self): return self.mono

    def wall(self): return self.wall_now


class SessionTableTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.clock = Clock()

    def tearDown(self):
        self.tmp.cleanup()

    def table(self, clock=None):
        clock = clock or self.clock
        return SessionTable(self.dir, monotonic=clock.monotonic, wall=clock.wall)

    def test_only_a_digest_reaches_the_disk_and_a_restart_restores_the_same_session(self):
        first = self.table()
        value = first.browser('cookie-token', 'http', None)
        text = (self.dir / 'admin-sessions.json').read_text()
        self.assertNotIn('cookie-token', text)
        self.assertNotIn(value['csrf'], text)
        self.assertIn(digest('cookie-token'), text)
        self.assertEqual(oct(os.stat(self.dir / 'admin-sessions.json').st_mode & 0o777), '0o600')
        self.assertEqual(oct(os.stat(self.dir / 'admin-session-key').st_mode & 0o777), '0o600')
        # A reboot: new process, monotonic clock from zero.
        restarted = self.table(Clock(mono=5.0, wall=self.clock.wall_now + 120))
        self.assertIsNone(restarted.get('cookie-token'))
        restored = restarted.restore('cookie-token')
        self.assertEqual(restored['csrf'], value['csrf'])
        self.assertEqual(restored['scopes'], ['admin'])
        self.assertEqual(restored['kind'], 'browser')
        self.assertIsNone(restarted.restore('another-token'))

    def test_sign_out_and_password_changes_clear_the_disk_too(self):
        first = self.table()
        first.browser('one', 'http', None);first.browser('two', 'https', 'identity')
        first.clear()
        self.assertFalse((self.dir / 'admin-sessions.json').exists())
        self.assertIsNone(self.table().restore('one'))
        first.browser('three', 'http', None);first.pop('three')
        self.assertIsNone(self.table().restore('three'))
        first.browser('four', 'http', None);first.replace({})
        self.assertIsNone(self.table().restore('four'))

    def test_lifetime_counts_running_time_across_reboots(self):
        first = self.table()
        first.browser('token', 'http', None)
        self.clock.mono += 3 * 24 * 3600
        first.save()
        # Power off for a month with no real-time clock: the wall clock is not set at boot.
        restarted = self.table(Clock(mono=1.0, wall=0))
        value = restarted.restore('token')
        self.assertIsNotNone(value)
        self.assertAlmostEqual(value['expires'] - 1.0, LIFETIME - 3 * 24 * 3600, delta=2)
        restarted.monotonic = lambda: 1.0 + LIFETIME
        self.assertIsNone(restarted.restore('token'))

    def test_a_set_wall_clock_also_caps_the_lifetime(self):
        first = self.table()
        first.browser('token', 'http', None)
        later = self.table(Clock(mono=1.0, wall=self.clock.wall_now + LIFETIME + 60))
        self.assertIsNone(later.restore('token'))

    def test_a_new_key_makes_stored_sessions_unusable(self):
        first = self.table()
        first.browser('token', 'http', None)
        (self.dir / 'admin-session-key').write_text('not a key')
        self.assertIsNone(self.table().restore('token'))


class WebRestartTests(Fixture):
    def serve(self):
        from wifi_bridge.web import WebServer
        server = WebServer(('127.0.0.1', 0), self.controller)
        worker = threading.Thread(target=server.serve_forever, daemon=True);worker.start()
        return server, worker

    def stop(self, server, worker):
        server.shutdown();server.server_close();worker.join(timeout=2)

    def request(self, server, method, path, body=None, cookie=None, csrf=None):
        client = http.client.HTTPConnection('127.0.0.1', server.server_port)
        authority = 'management.example:' + str(server.server_port)
        headers = {'Host': authority, 'Origin': 'http://' + authority, 'Content-Type': 'application/json'}
        if cookie: headers['Cookie'] = cookie
        if csrf: headers['X-CSRF-Token'] = csrf
        client.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = client.getresponse();data = response.read()
        result = (response.status, response.getheader('Set-Cookie'), json.loads(data) if data else {})
        client.close()
        return result

    def test_a_browser_stays_signed_in_after_a_restart_until_it_signs_out(self):
        self.controller.demo = False
        self.controller.management_hosts = frozenset({'management.example'})
        with patch.dict(os.environ, {'ASTRO_BRIDGE_PLATFORM': 'native'}):
            server, worker = self.serve()
            try:
                status, cookie, body = self.request(server, 'POST', '/api/login', {'password': 'bootstrap-test-code'})
                self.assertEqual(status, 200)
                self.assertIn('Max-Age=' + str(LIFETIME), cookie)
                cookie = cookie.split(';')[0];csrf = body['csrf']
            finally:
                self.stop(server, worker)
            server, worker = self.serve()  # the service restarted
            try:
                status, _, body = self.request(server, 'GET', '/api/status', cookie=cookie)
                self.assertEqual(status, 200)
                self.assertEqual(body['csrf'], csrf)
                status, _, _ = self.request(server, 'POST', '/api/logout', {}, cookie=cookie, csrf=csrf)
                self.assertEqual(status, 200)
            finally:
                self.stop(server, worker)
            server, worker = self.serve()
            try:
                status, _, _ = self.request(server, 'GET', '/api/status', cookie=cookie)
                self.assertEqual(status, 401)
            finally:
                self.stop(server, worker)


if __name__ == '__main__':
    unittest.main()
