import { expect, it, vi } from 'vitest';
import dgram from 'node:dgram';
import os from 'node:os';
import { startMdns } from '../src/mdns';

it.each(['DEVICE_GATEWAY_WINDOWS_LINK', 'DEVICE_GATEWAY_LINK_HOST'])('discovers the first LAN after offline start and drops stale memberships (%s)', flag => {
  vi.useFakeTimers();
  vi.stubEnv(flag, '1');
  try {
    let ip = '';
    const socket = {
      on: vi.fn(), bind: (_port: number, ready: () => void) => { setTimeout(ready, 0); },
      setMulticastTTL: vi.fn(), setMulticastInterface: vi.fn(), send: vi.fn(),
      addMembership: vi.fn(), dropMembership: vi.fn(), close: vi.fn(),
    };
    vi.spyOn(dgram, 'createSocket').mockReturnValue(socket as unknown as dgram.Socket);
    vi.spyOn(os, 'networkInterfaces').mockImplementation(() => ip ? {
      lan: [{ family: 'IPv4', internal: false, address: ip } as os.NetworkInterfaceInfo],
    } : {});
    const service = startMdns({ instance: 'test', port: 1234, txt: {} });
    vi.advanceTimersByTime(1);
    expect(socket.send).not.toHaveBeenCalled();
    ip = '192.168.1.5';
    service.update({});
    expect(socket.addMembership).toHaveBeenCalledWith('224.0.0.251', ip);
    ip = '192.168.2.8';
    service.update({});
    expect(socket.dropMembership).toHaveBeenCalledWith('224.0.0.251', '192.168.1.5');
    expect(socket.setMulticastInterface).toHaveBeenLastCalledWith(ip);
    const sends = socket.send.mock.calls.length;
    service.stop();
    service.update({});
    vi.advanceTimersByTime(65_000);
    expect(socket.send).toHaveBeenCalledTimes(sends);
    service.stop();
    expect(socket.close).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});
