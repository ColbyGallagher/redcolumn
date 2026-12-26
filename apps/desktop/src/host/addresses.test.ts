import assert from 'node:assert/strict';
import type os from 'node:os';
import { test } from 'node:test';
import { candidateAddresses } from './addresses';

const card = (address: string, internal = false) => ({ address, internal, family: 'IPv4' }) as os.NetworkInterfaceInfo;

test('names first, then private addresses of real adapters', () => {
  const interfaces = {
    Ethernet: [card('192.168.1.20'), { ...card('fe80::1'), family: 'IPv6' } as os.NetworkInterfaceInfo],
    'Wi-Fi': [card('10.0.0.4'), card('169.254.9.9'), card('100.64.0.2'), card('203.0.113.5')],
    'vEthernet (WSL)': [card('172.20.0.1')],
    'Loopback Pseudo-Interface 1': [card('127.0.0.1', true)],
  };
  assert.deepEqual(candidateAddresses('Studio-PC', interfaces), ['studio-pc', 'studio-pc.local', '192.168.1.20', '10.0.0.4']);
});

test('leaves out what a link would refuse, and keeps at most eight', () => {
  assert.deepEqual(candidateAddresses('host.example.com', {}), []);
  assert.deepEqual(candidateAddresses('bad name', {}), []);
  const many = { Ethernet: Array.from({ length: 12 }, (_, i) => card(`10.0.0.${i + 1}`)) };
  assert.equal(candidateAddresses('pc', many).length, 8);
});
