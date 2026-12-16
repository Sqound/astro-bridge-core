"""The Seestar's rpc1 session (firmware of 30/11/2026): primitives on public
vectors, the session's frames, and a synthetic firmware end to end."""
import base64
import json
import socket
import threading
import time
import unittest
from unittest.mock import patch

from helpers.maker_keys import pem
from wifi_bridge.maker_keys import rpc1
from wifi_bridge.maker_keys.rsa import parse
from wifi_bridge.maker_keys.verify import Handshake, read_line
from wifi_bridge.telemetry.adapters.seestar_events import Client, READINGS
from wifi_bridge.telemetry.engineio import Budget

MATERIAL = bytes((i*37+11) & 0xff for i in range(48))


class PrimitiveTests(unittest.TestCase):
    def test_aes_and_gcm_public_vectors(self):
        key = bytes.fromhex('000102030405060708090a0b0c0d0e0f')
        self.assertEqual(rpc1._encrypt_block(rpc1._expand(key), bytes.fromhex('00112233445566778899aabbccddeeff')).hex(),
                         '69c4e0d86a7b0430d8cdb78070b4c55a')  # FIPS-197 C.1
        zero = bytes(16)
        self.assertEqual(rpc1.gcm_seal(zero, bytes(12), b'', b'').hex(), '58e2fccefa7e3061367f1d57a4e7455a')
        self.assertEqual(rpc1.gcm_seal(zero, bytes(12), b'', zero).hex(),
                         '0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf')
        key = bytes.fromhex('feffe9928665731c6d6a8f9467308308'); nonce = bytes.fromhex('cafebabefacedbaddecaf888')
        plain = bytes.fromhex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39')
        aad = bytes.fromhex('feedfacedeadbeeffeedfacedeadbeefabaddad2')
        sealed = rpc1.gcm_seal(key, nonce, aad, plain)
        self.assertEqual(sealed.hex(), '42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e'
                         '21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e0915bc94fbc3221a5db94fae95ae7121a47')
        self.assertEqual(rpc1.gcm_open(key, nonce, aad, sealed), plain)
        with self.assertRaises(rpc1.Failure): rpc1.gcm_open(key, nonce, aad+b'x', sealed)
        with self.assertRaises(rpc1.Failure): rpc1.gcm_open(key, nonce, aad, sealed[:-1]+bytes((sealed[-1]^1,)))

    def test_oaep_round_trip_and_label_bound(self):
        key = parse(pem())
        wrapped = rpc1.oaep_encrypt(key.n, key.e, MATERIAL, b'seestar-rpc-envelope-v1:abc', bytes(range(32)))
        self.assertEqual(rpc1.oaep_decrypt(key, wrapped, b'seestar-rpc-envelope-v1:abc'), MATERIAL)
        for label in (b'seestar-rpc-envelope-v1:abd', b''):
            with self.assertRaises(rpc1.Failure): rpc1.oaep_decrypt(key, wrapped, label)


def envelope(key, challenge, material=MATERIAL, **changes):
    data = rpc1.oaep_encrypt(key.n, key.e, material, b'seestar-rpc-envelope-v1:'+challenge.encode(), bytes(range(32)))
    return dict(rpc1.ENVELOPE, data=base64.b64encode(data).decode(), **changes)


class SessionTests(unittest.TestCase):
    def test_frame_layout_like_the_app(self):
        app = rpc1.Session(MATERIAL)
        for sequence in (1, 2):
            line = app.encode(b'{"id":%d}' % sequence)
            self.assertTrue(line.startswith(b'rpc1:'))
            raw = base64.b64decode(line[5:])
            self.assertEqual(raw[:16], MATERIAL[:16])
            self.assertEqual(int.from_bytes(raw[16:24]), sequence)
            self.assertEqual(raw[24:28], app._out[16:20]); self.assertEqual(raw[28:36], raw[16:24])
            self.assertEqual(len(raw), 36+len(b'{"id":%d}' % sequence)+16)
        self.assertEqual(rpc1.associated_data(0, bytes([7]*36)), b'seestar-field-v1\0'+bytes([7]*36)+b'\0\4json'+bytes(6))

    def test_both_sides_replay_tamper_and_foreign_session(self):
        app, scope = rpc1.Session(MATERIAL), rpc1.Session(MATERIAL, device=True)
        self.assertEqual(scope.decode(app.encode(b'{"id":1}')), b'{"id":1}')
        first = scope.encode(b'{"id":1,"code":0}')
        self.assertEqual(app.decode(first), b'{"id":1,"code":0}')
        with self.assertRaises(rpc1.Failure) as refused: app.decode(first)
        self.assertEqual(refused.exception.reason, 'replay')
        raw = bytearray(base64.b64decode(scope.encode(b'{"id":2}')[5:])); raw[-1] ^= 1
        with self.assertRaises(rpc1.Failure): app.decode(b'rpc1:'+base64.b64encode(raw))
        other = rpc1.Session(bytes(48), device=True)
        with self.assertRaises(rpc1.Failure): app.decode(other.encode(b'{}'))
        with self.assertRaises(rpc1.Failure): app.decode(app.encode(b'{}'))  # its own direction
        self.assertEqual(app.decode(scope.encode(b'{"id":3}')), b'{"id":3}')
        self.assertIsNone(read_line(bytearray(b'{"Event":"PiStatus"}'), app))
        self.assertEqual(read_line(bytearray(scope.encode(b'{"Event":"PiStatus","temp":20}')), app), {'Event':'PiStatus','temp':20})

    def test_envelope_checks(self):
        key = parse(pem())
        self.assertEqual(rpc1.Session.from_envelope(key, envelope(key, 'abc'), 'abc').id, MATERIAL[:16])
        for bad in (envelope(key, 'abc', version=2), envelope(key, 'abc', msg_fmt='rpc2'), {'data':'x'}, 'text'):
            with self.assertRaises(rpc1.Failure) as refused: rpc1.Session.from_envelope(key, bad, 'abc')
            self.assertEqual(refused.exception.reason, 'envelope')
        with self.assertRaises(rpc1.Failure) as refused: rpc1.Session.from_envelope(key, envelope(key, 'abc'), 'abd')
        self.assertEqual(refused.exception.reason, 'unwrap')


class Firmware:
    """A Seestar of 30/11/2026: clear challenge and verify_client (with an
    envelope), then rpc1 both ways; a clear line after that is refused."""
    def __init__(self, reads=0, wrong_material=False):
        self.listener = socket.socket(); self.listener.bind(('127.0.0.1', 0)); self.listener.listen(1); self.listener.settimeout(3)
        self.port = self.listener.getsockname()[1]; self.wire = []; self.methods = []; self.clear_refused = 0; self.errors = []
        key = parse(pem())
        def serve():
            try:
                connection, _ = self.listener.accept(); connection.settimeout(3)
                with connection, connection.makefile('rb') as stream:
                    line = stream.readline(16385); self.wire.append(line); value = json.loads(line); self.methods.append(value['method'])
                    connection.sendall(json.dumps({'id':value['id'],'code':0,'result':{'str':'challenge-1'}}).encode()+b'\r\n')
                    line = stream.readline(16385); self.wire.append(line); value = json.loads(line); self.methods.append(value['method'])
                    material = bytes(48) if wrong_material else MATERIAL
                    connection.sendall(json.dumps({'id':value['id'],'code':0,'result':{'key_envelope':envelope(key, 'challenge-1', material)}}).encode()+b'\r\n')
                    scope = rpc1.Session(MATERIAL, device=True)
                    for _ in range(1+reads):
                        line = stream.readline(65536).rstrip(b'\r\n'); self.wire.append(line)
                        if not line.startswith(b'rpc1:'): self.clear_refused += 1; return
                        value = json.loads(scope.decode(line)); self.methods.append((value['method'], value['params']))
                        if value['method'] == 'pi_is_verified':
                            connection.sendall(scope.encode(json.dumps({'id':value['id'],'code':0}).encode())+b'\r\n')
                            # A clear event is dropped, an encrypted one is received.
                            connection.sendall(b'{"Event":"PiStatus","temp":99}\n')
                            connection.sendall(scope.encode(b'{"Event":"PiStatus","temp":21,"battery_capacity":80}')+b'\r\n')
                        elif value['method'] == 'get_focuser_position':
                            connection.sendall(scope.encode(json.dumps({'id':value['id'],'code':0,'result':966}).encode())+b'\r\n')
                        else:
                            connection.sendall(scope.encode(json.dumps({'id':value['id'],'code':109,'error':'synthetic'}).encode())+b'\r\n')
            except (OSError, ValueError, rpc1.Failure) as error: self.errors.append(repr(error))
        self.thread = threading.Thread(target=serve, daemon=True); self.thread.start()
    def factory(self, kind):
        port = self.port
        class Mapped:
            def __init__(self): self.stream = socket.socket(socket.AF_INET, kind)
            def __getattr__(self, name): return getattr(self.stream, name)
            def connect(self, address): self.stream.connect(('127.0.0.1', port))
        return Mapped()
    def close(self): self.listener.close(); self.thread.join(3)


class FirmwareTests(unittest.TestCase):
    def client(self, firmware):
        return Client('127.0.0.1/8', 'test0', '127.0.0.2', factory=firmware.factory, budget=Budget(), clock=time.monotonic)

    def test_encrypted_session_events_and_reads(self):
        firmware = Firmware(reads=len(READINGS)); self.addCleanup(firmware.close)
        client = self.client(firmware); events = []; readings = []
        with patch('wifi_bridge.telemetry.adapters.seestar_events.READ_FIRST', 0):
            verdict = client.listen(pem(), events.append, lambda: True, read=readings.append)
        self.assertEqual(verdict, 'verified'); self.assertFalse(firmware.errors)
        self.assertEqual(firmware.clear_refused, 0)
        self.assertTrue(client.encrypted)
        self.assertTrue(firmware.wire[0].startswith(b'{')); self.assertTrue(firmware.wire[1].startswith(b'{'))
        self.assertTrue(all(line.startswith(b'rpc1:') for line in firmware.wire[2:]))
        self.assertEqual(firmware.methods[:3], ['get_verify_str', 'verify_client', ('pi_is_verified', 'verify')])
        self.assertEqual(firmware.methods[3:], list(READINGS))
        self.assertEqual(events, [{'Event':'PiStatus','temp':21,'battery_capacity':80}])
        self.assertEqual(readings, [{'focuser.position_steps':966}])

    def test_wrong_envelope_is_refused_before_anything_else_is_sent(self):
        firmware = Firmware(wrong_material=True); self.addCleanup(firmware.close)
        key = parse(pem())
        with patch.object(rpc1.Session, 'from_envelope', side_effect=rpc1.Failure('unwrap')):
            verdict = self.client(firmware).listen(pem(), lambda _: None, lambda: True)
        self.assertEqual(verdict, 'refused')
        self.assertEqual(firmware.methods, ['get_verify_str', 'verify_client'])


if __name__ == '__main__':
    unittest.main()
