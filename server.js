// RemoteDesktop 릴레이 서버
// 두 피어(host/viewer)가 각자 바깥으로 WebSocket 접속 → room 기준 페어링 → 바이너리 파이프.
// 화면 데이터는 앱에서 종단간 TLS 로 암호화되므로 릴레이는 암호문만 중계(내용 못 봄).
//
// 프로토콜:
//   ws(s)://<host>/ws?room=<deviceId>&role=host    → 호스트: 뷰어를 기다림(대기 등록)
//   ws(s)://<host>/ws?room=<deviceId>&role=viewer  → 뷰어: 대기 중인 호스트와 페어링
// 페어링되면 이후 모든 바이너리 프레임을 상대에게 그대로 전달(순수 파이프).
//
// 보안/견고성:
//   - room 은 추측 불가한 GUID(기기 ID). 릴레이는 암호문만 중계하므로 내용 접근 불가.
//   - 주소별 연결 횟수 제한 (플러딩/플래핑 DoS 완화)
//   - ping/pong heartbeat 로 좀비 소켓 정리
//   - 백프레셔(bufferedAmount 상한)로 메모리 고갈 방지
//
// 접속한 쪽의 주소를 무엇으로 볼 것인가 (연결 횟수 제한의 기준):
//   기본은 소켓의 상대 주소만 쓴다. X-Forwarded-For 같은 요청 헤더는 접속하는 쪽이 마음대로 적어 보낼 수 있어서,
//   그대로 믿으면 값을 바꿔 가며 제한을 피하거나 남의 주소를 적어 그 사람을 막을 수 있다.
//   프록시 뒤에서 돌리면 모든 접속이 프록시 주소로 보이므로 아래 중 하나를 설정한다:
//     CLIENT_IP_HEADER  프록시가 덮어써서 넣어 주는 헤더 이름 (예: Cloudflare 의 cf-connecting-ip)
//     TRUST_PROXY_HOPS  앞에 있는 믿을 수 있는 프록시 단계 수 N → X-Forwarded-For 의 오른쪽에서 N번째 값을 쓴다
//   Render 에서는(환경변수 RENDER) 따로 지정하지 않으면 cf-connecting-ip 를 쓴다.

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PAYLOAD = 4 * 1024 * 1024;      // TLS 레코드는 ≤~16KB, 여유롭게 4MB 상한
const BUFFER_LIMIT = 8 * 1024 * 1024;     // 상대 송신 버퍼 8MB 초과 시 세션 종료(느린 소비자 격리)
const RATE_WINDOW_MS = 10000;
const RATE_MAX = 15;                       // 주소당 10초 15연결 초과 시 거절

/** 환경변수에서 주소 판정 설정을 읽는다. */
function readConfig(env = process.env) {
  const hops = Number.parseInt(env.TRUST_PROXY_HOPS || '', 10);
  let header = env.CLIENT_IP_HEADER;
  if (header === undefined && env.RENDER) header = 'cf-connecting-ip';
  return {
    clientIpHeader: String(header || '').trim().toLowerCase(),
    trustProxyHops: Number.isInteger(hops) && hops > 0 ? hops : 0,
  };
}

/** 쉼표로 이어진 헤더 값을 목록으로. */
function headerList(value) {
  const text = Array.isArray(value) ? value.join(',') : String(value || '');
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

/** 접속한 쪽의 주소. 설정으로 믿기로 한 헤더만 보고, 그 밖에는 소켓 주소를 쓴다. */
function clientIp(req, config) {
  const socketIp = (req.socket && req.socket.remoteAddress) || '';
  if (config.clientIpHeader) {
    // 같은 헤더가 겹쳐 오면 맨 뒤가 가장 가까운 프록시가 넣은 값이다
    const values = headerList(req.headers[config.clientIpHeader]);
    if (values.length > 0) return values[values.length - 1];
  }
  if (config.trustProxyHops > 0) {
    const chain = headerList(req.headers['x-forwarded-for']);
    // 프록시는 값을 오른쪽에 덧붙인다 → 믿는 단계 수만큼만 오른쪽에서 센다. 모자라면 헤더를 믿지 않는다.
    if (chain.length >= config.trustProxyHops) return chain[chain.length - config.trustProxyHops];
  }
  return socketIp;
}

function describeConfig(config) {
  if (config.clientIpHeader) return `헤더 ${config.clientIpHeader}`;
  if (config.trustProxyHops > 0) return `x-forwarded-for 오른쪽에서 ${config.trustProxyHops}번째`;
  return '소켓 주소';
}

/**
 * 릴레이 서버를 만든다(아직 listen 하지 않는다).
 * options: clientIpHeader, trustProxyHops (없으면 환경변수), rateMax, rateWindowMs (시험용)
 */
function createRelay(options = {}) {
  const config = { ...readConfig(), ...options };
  const rateMax = options.rateMax ?? RATE_MAX;
  const rateWindowMs = options.rateWindowMs ?? RATE_WINDOW_MS;

  const waitingHosts = new Map();  // room -> host ws
  const rate = new Map();          // 주소 -> [timestamps]
  let warnedProxy = false;
  let warnedMissingHeader = false;

  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('RemoteDesktop relay OK');
    } else { res.writeHead(404); res.end(); }
  });

  const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD });

  function rateLimited(ip) {
    const now = Date.now();
    let arr = rate.get(ip) || [];
    arr = arr.filter((t) => now - t < rateWindowMs);
    arr.push(now);
    rate.set(ip, arr);
    return arr.length > rateMax;
  }

  wss.on('connection', (ws, req) => {
    if (!warnedProxy && !config.clientIpHeader && config.trustProxyHops === 0 && req.headers['x-forwarded-for']) {
      warnedProxy = true;
      console.warn('X-Forwarded-For 헤더가 보입니다. 프록시 뒤라면 CLIENT_IP_HEADER 또는 TRUST_PROXY_HOPS 를 설정하세요 '
        + '(지금은 프록시를 거친 접속이 모두 같은 주소로 계산됩니다).');
    }

    if (!warnedMissingHeader && config.clientIpHeader && !req.headers[config.clientIpHeader]) {
      warnedMissingHeader = true;
      console.warn('요청에 ' + config.clientIpHeader + ' 헤더가 없습니다. 이런 접속은 소켓 주소로 계산됩니다 '
        + '(프록시 뒤라면 모두 같은 주소가 됩니다). CLIENT_IP_HEADER 설정을 확인하세요.');
    }

    const ip = clientIp(req, config);
    if (rateLimited(ip)) { try { ws.close(1013, 'rate_limited'); } catch {} return; }

    let room, role;
    try {
      const u = new URL(req.url, 'http://x');
      room = u.searchParams.get('room');
      role = u.searchParams.get('role');
    } catch { ws.close(); return; }

    if (!room || (role !== 'host' && role !== 'viewer')) { ws.close(); return; }
    ws.binaryType = 'nodebuffer';
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    if (role === 'host') {
      const prev = waitingHosts.get(room);
      if (prev && prev !== ws) { try { prev.close(); } catch {} }
      waitingHosts.set(room, ws);
      ws.on('close', () => { if (waitingHosts.get(room) === ws) waitingHosts.delete(room); });
      return;
    }

    // viewer
    const host = waitingHosts.get(room);
    if (!host || host.readyState !== 1) { try { ws.close(1013, 'host_unavailable'); } catch {} return; }
    waitingHosts.delete(room);
    pair(host, ws);
  });

  // ping/pong heartbeat: 30초마다, pong 미응답 소켓 강제 종료(좀비 정리)
  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) { try { ws.terminate(); } catch {} return; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    });
    // rate 맵 청소
    const now = Date.now();
    for (const [ip, arr] of rate) {
      const f = arr.filter((t) => now - t < rateWindowMs);
      if (f.length === 0) rate.delete(ip); else rate.set(ip, f);
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  /** 모든 연결을 끊고 서버를 닫는다. */
  function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
    return new Promise((resolve) => wss.close(() => server.close(() => resolve())));
  }

  return { server, wss, config, close };
}

function pair(a, b) {
  const relay = (from, to) => (data) => {
    if (to.readyState !== 1) return;
    // 백프레셔: 상대 송신 버퍼가 임계 초과면 세션 종료(메모리 고갈 방지)
    if (to.bufferedAmount > BUFFER_LIMIT) { try { a.close(); } catch {} try { b.close(); } catch {} return; }
    to.send(data);
  };
  const aToB = relay(a, b);
  const bToA = relay(b, a);
  a.on('message', aToB);
  b.on('message', bToA);
  const closeBoth = () => { try { a.close(); } catch {} try { b.close(); } catch {} };
  a.on('close', closeBoth); b.on('close', closeBoth);
  a.on('error', closeBoth); b.on('error', closeBoth);
}

if (require.main === module) {
  const relay = createRelay();
  relay.server.listen(PORT, () => {
    console.log('RemoteDesktop relay listening on ' + PORT + ' (접속 주소 기준: ' + describeConfig(relay.config) + ')');
  });
}

module.exports = { createRelay, clientIp, readConfig };
