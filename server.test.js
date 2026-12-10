// 릴레이 서버 시험. 실행: npm test  (node --test server.test.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createRelay, clientIp, readConfig } = require('./server');

const request = (headers, remoteAddress = '10.0.0.1') => ({ headers, socket: { remoteAddress } });
const NO_PROXY = { clientIpHeader: '', trustProxyHops: 0 };

// ── 접속 주소 판정 ──

test('기본 설정은 요청 헤더를 믿지 않고 소켓 주소를 쓴다', () => {
  const req = request({ 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' });
  assert.equal(clientIp(req, NO_PROXY), '10.0.0.1');
});

test('믿는 프록시 단계 수만큼 X-Forwarded-For 의 오른쪽에서 센다', () => {
  const req = request({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 172.16.0.1' });
  assert.equal(clientIp(req, { clientIpHeader: '', trustProxyHops: 1 }), '172.16.0.1');
  assert.equal(clientIp(req, { clientIpHeader: '', trustProxyHops: 2 }), '203.0.113.7');
});

test('X-Forwarded-For 가 믿는 단계 수보다 짧으면 소켓 주소를 쓴다', () => {
  const config = { clientIpHeader: '', trustProxyHops: 2 };
  assert.equal(clientIp(request({ 'x-forwarded-for': '203.0.113.7' }), config), '10.0.0.1');
  assert.equal(clientIp(request({}), config), '10.0.0.1');
});

test('지정한 헤더가 있으면 그 값을, 없으면 소켓 주소를 쓴다', () => {
  const config = { clientIpHeader: 'cf-connecting-ip', trustProxyHops: 0 };
  assert.equal(clientIp(request({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' }), config), '203.0.113.7');
  assert.equal(clientIp(request({ 'x-forwarded-for': '6.6.6.6' }), config), '10.0.0.1');
});

test('환경변수로 설정을 읽는다', () => {
  assert.deepEqual(readConfig({}), { clientIpHeader: '', trustProxyHops: 0 });
  assert.deepEqual(readConfig({ RENDER: 'true' }), { clientIpHeader: 'cf-connecting-ip', trustProxyHops: 0 });
  assert.deepEqual(readConfig({ RENDER: 'true', CLIENT_IP_HEADER: '' }), { clientIpHeader: '', trustProxyHops: 0 });
  assert.deepEqual(readConfig({ CLIENT_IP_HEADER: ' X-Real-IP ' }), { clientIpHeader: 'x-real-ip', trustProxyHops: 0 });
  assert.deepEqual(readConfig({ TRUST_PROXY_HOPS: '2' }), { clientIpHeader: '', trustProxyHops: 2 });
  assert.deepEqual(readConfig({ TRUST_PROXY_HOPS: 'many' }), { clientIpHeader: '', trustProxyHops: 0 });
  assert.deepEqual(readConfig({ TRUST_PROXY_HOPS: '-1' }), { clientIpHeader: '', trustProxyHops: 0 });
});

// ── 실제 접속 ──

async function start(t, options) {
  const relay = createRelay(options);
  await new Promise((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  t.after(() => relay.close());
  const port = relay.server.address().port;
  return (query) => `ws://127.0.0.1:${port}/ws?${query}`;
}

/** 접속해 보고 받아들여졌는지 알려 준다. 받아들여진 연결은 ping 에 답하고, 거절된 연결은 답 없이 닫힌다. */
function connect(t, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    t.after(() => ws.terminate());
    ws.on('open', () => ws.ping());
    ws.on('pong', () => resolve({ ws, accepted: true }));
    ws.on('close', (code, reason) => resolve({ ws, accepted: false, code, reason: reason.toString() }));
    ws.on('error', reject);
  });
}

let roomSeq = 0;
const hostUrl = (url) => url(`room=room-${++roomSeq}&role=host`);

test('X-Forwarded-For 를 바꿔 가며 접속해도 횟수 제한을 피하지 못한다', async (t) => {
  const url = await start(t, { ...NO_PROXY, rateMax: 3 });

  const results = [];
  for (let i = 1; i <= 5; i++) results.push(await connect(t, hostUrl(url), { 'x-forwarded-for': `198.51.100.${i}` }));

  assert.deepEqual(results.map((r) => r.accepted), [true, true, true, false, false]);
  assert.equal(results[3].code, 1013);
  assert.equal(results[3].reason, 'rate_limited');
});

test('프록시 한 단계를 믿으면 프록시가 붙인 값으로 세고, 접속자가 적어 보낸 값은 무시한다', async (t) => {
  const url = await start(t, { clientIpHeader: '', trustProxyHops: 1, rateMax: 2 });
  const viaProxy = (claimed, real) => ({ 'x-forwarded-for': `${claimed}, ${real}` });

  assert.equal((await connect(t, hostUrl(url), viaProxy('1.1.1.1', '203.0.113.7'))).accepted, true);
  assert.equal((await connect(t, hostUrl(url), viaProxy('2.2.2.2', '203.0.113.7'))).accepted, true);
  assert.equal((await connect(t, hostUrl(url), viaProxy('3.3.3.3', '203.0.113.7'))).accepted, false);

  // 다른 주소에서 온 접속은 따로 센다
  assert.equal((await connect(t, hostUrl(url), viaProxy('1.1.1.1', '203.0.113.8'))).accepted, true);
});

test('지정한 헤더로 접속자를 구분한다', async (t) => {
  const url = await start(t, { clientIpHeader: 'cf-connecting-ip', trustProxyHops: 0, rateMax: 2 });
  const from = (ip, claimed) => ({ 'cf-connecting-ip': ip, 'x-forwarded-for': claimed });

  assert.equal((await connect(t, hostUrl(url), from('203.0.113.7', '1.1.1.1'))).accepted, true);
  assert.equal((await connect(t, hostUrl(url), from('203.0.113.7', '2.2.2.2'))).accepted, true);
  assert.equal((await connect(t, hostUrl(url), from('203.0.113.7', '3.3.3.3'))).accepted, false);
  assert.equal((await connect(t, hostUrl(url), from('203.0.113.8', '1.1.1.1'))).accepted, true);
});

test('호스트와 뷰어가 같은 방에서 만나면 양쪽으로 그대로 전달된다', async (t) => {
  const url = await start(t, NO_PROXY);
  const host = await connect(t, url('room=pair&role=host'));
  const viewer = await connect(t, url('room=pair&role=viewer'));
  assert.equal(host.accepted && viewer.accepted, true);

  const received = (ws) => new Promise((resolve) => ws.once('message', (data) => resolve(Buffer.from(data))));

  const toHost = received(host.ws);
  viewer.ws.send(Buffer.from([1, 2, 3, 250]));
  assert.deepEqual([...await toHost], [1, 2, 3, 250]);

  const toViewer = received(viewer.ws);
  host.ws.send(Buffer.from([9, 8, 7]));
  assert.deepEqual([...await toViewer], [9, 8, 7]);
});

test('기다리는 호스트가 없는 방에 온 뷰어는 바로 돌려보낸다', async (t) => {
  const url = await start(t, NO_PROXY);
  const viewer = await connect(t, url('room=nobody&role=viewer'));

  assert.equal(viewer.accepted, false);
  assert.equal(viewer.code, 1013);
  assert.equal(viewer.reason, 'host_unavailable');
});
