import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickLanAddress } from '../src/util.js';

test('pickLanAddress：优先真实 Wi-Fi/有线私网地址，跳过虚拟网卡与 Tailscale 100.x', () => {
  const ifaces = {
    'vEthernet (Default Switch)': [{ family: 'IPv4', internal: false, address: '172.17.16.1' }],
    'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv4', internal: false, address: '172.22.192.1' }],
    Tailscale: [{ family: 'IPv4', internal: false, address: '100.64.1.2' }],
    'WLAN 2': [{ family: 'IPv4', internal: false, address: '10.0.0.38' }],
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  };
  assert.equal(pickLanAddress(ifaces), '10.0.0.38');
  // 只有虚拟网卡时仍返回可用私网地址兜底
  assert.equal(
    pickLanAddress({ 'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.22.192.1' }] }),
    '172.22.192.1',
  );
  assert.equal(pickLanAddress({}), '127.0.0.1');
});
