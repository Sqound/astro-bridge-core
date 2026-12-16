"""Fresh, bounded Seestar authentication, then only the reviewed read-only diagnostics."""
import json
import socket
import threading
import time

from ..telemetry.alpaca import Transport
from .rsa import parse
from . import rpc1


AUTH_METHODS = frozenset(('get_verify_str', 'verify_client', 'pi_is_verified'))
# This reviewed list may be populated after hardware review; no heartbeat is currently authorized.
KEEPALIVE_METHODS = frozenset()
# Read-only diagnostics proven at the bench of 10/12/2026 (S50 Pro, firmware
# 10.03), each with the only parameter it may carry. Nothing here commands
# the device; `get_setting` is read for `heater_enable` alone.
READ_METHODS = {
    'get_control_value': ({'name': 'Temperature'},),
    'get_setting': (None,),
    'get_disk_volume': (None,),
    'get_focuser_position': (None,),
    'get_camera_state': (None,),
}


def send(stream, ident, method, params, *, keepalive=False, session=None):
    allowed = KEEPALIVE_METHODS if keepalive else AUTH_METHODS
    if method not in allowed: raise ValueError('Seestar method refused')
    _write(stream, ident, method, params, session)


def send_read(stream, ident, method, params, session=None):
    """Send one reviewed read-only diagnostic, with its reviewed parameter only."""
    if method not in READ_METHODS or not any(params == allowed for allowed in READ_METHODS[method]):
        raise ValueError('Seestar method refused')
    _write(stream, ident, method, params, session)


def _write(stream, ident, method, params, session=None):
    payload = bytearray(json.dumps({'id':ident,'method':method,'params':params},ensure_ascii=False,separators=(',',':')).encode())
    sealed = None
    try:
        # Once the firmware opened an rpc1 session, nothing leaves in clear.
        if session is not None: sealed = bytearray(session.encode(payload))
        stream.sendall((sealed if sealed is not None else payload)+b'\r\n')
    finally:
        payload[:] = b'\0'*len(payload)
        if sealed is not None: sealed[:] = b'\0'*len(sealed)


def read_line(line, session):
    """The JSON value of one received line: clear before an rpc1 session,
    encrypted after it (a clear line is then dropped). None when unusable."""
    plain = None
    try:
        if session is not None:
            if not bytes(line[:5]) == rpc1.PREFIX: return None
            try: plain = bytearray(session.decode(line))
            except rpc1.Failure: return None
            return json.loads(plain)
        return json.loads(line)
    except (ValueError, UnicodeError, RecursionError): return None
    finally:
        if plain is not None: plain[:] = b'\0'*len(plain)


class Handshake:
    def __init__(self, address, interface, target, *, factory=None, permission=None):
        self.transport = Transport(address,interface,factory,target=target,permission=permission)
        self.target = target

    def close(self): self.transport.close()

    def run(self, pem, current=lambda: True, *, listener=None):
        stream = None
        session = None
        pending = bytearray()
        try:
            key = parse(pem)
            self.transport.allow([(self.target,4700)])
            stream = self.transport.stream(socket.SOCK_STREAM)
            watchdog = threading.Timer(8,self.transport.interrupt,args=(stream,));watchdog.daemon=True
            watchdog.start()
            deadline = time.monotonic()+8
            try:
                if not current(): return 'unverified'
                stream.connect((self.target,4700))
                def request(ident,method,params):
                    if not current() or time.monotonic() >= deadline: raise OSError()
                    send(stream, ident, method, params, session=session)
                    for _ in range(32):
                        while b'\n' not in pending:
                            if len(pending) >= 16384 or not current() or time.monotonic() >= deadline: raise OSError()
                            chunk = stream.recv(min(4096,16384-len(pending)))
                            if not chunk: raise OSError()
                            pending.extend(chunk)
                        at = pending.index(10)
                        line = pending[:at]; del pending[:at+1]
                        try: value = read_line(line, session)
                        finally: line[:] = b'\0'*len(line)
                        if isinstance(value,dict) and type(value.get('id')) is int and value['id'] == ident:
                            return value
                    raise OSError()
                challenge = request(1,'get_verify_str','verify').get('result',{})
                challenge = challenge.get('str') if isinstance(challenge,dict) else None
                if not isinstance(challenge,str) or not 1 <= len(challenge.encode('utf-8')) <= 4096: return 'unverified'
                accepted = request(2,'verify_client',{'sign':key.sign(challenge),'data':challenge})
                if type(accepted.get('code')) is not int: return 'unverified'
                if accepted['code'] != 0: return 'refused'
                # Firmware of 30/11/2026 (S50 Pro 10.03): an envelope opens the
                # rpc1 session; everything after verify_client is encrypted.
                result = accepted.get('result')
                envelope = result.get('key_envelope') if isinstance(result,dict) else None
                if envelope is not None:
                    try: session = rpc1.Session.from_envelope(key, envelope, challenge)
                    except rpc1.Failure as failure: return 'refused' if failure.reason == 'unwrap' else 'unverified'
                confirmed = request(3,'pi_is_verified','verify')
                if type(confirmed.get('code')) is not int: return 'unverified'
                if confirmed['code'] != 0: return 'refused'
                watchdog.cancel()
                key = challenge = accepted = confirmed = result = envelope = None
                # Authentication deadline must not terminate the listening phase.
                # Pass any coalesced post-verification event bytes exactly once.
                if listener is not None and current(): listener(stream, pending, session)
                return 'verified'
            finally: watchdog.cancel()
        except (OSError, ValueError, UnicodeError, RecursionError): return 'unverified'
        finally:
            pending[:] = b'\0'*len(pending)
            if stream is not None: self.transport.release(stream)
            self.close()
