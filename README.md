# RemoteDesktop Relay

두 PC가 서로 다른 인터넷(CGNAT 포함)에 있어도 연결되도록, 각 PC가 **바깥으로만** 접속해 만나는 WebSocket 릴레이입니다.

- 화면 데이터는 앱에서 **종단간 TLS**로 암호화 → 릴레이는 암호문만 중계(내용 못 봄)
- room(=기기 ID) 기준으로 host/viewer 를 페어링해 바이너리를 그대로 전달
- 포트포워딩/SSH 터널링 불필요

## Render.com 무료 배포 (신용카드 불필요)

1. https://render.com 가입 (GitHub 계정으로 로그인 가능)
2. **New +** → **Web Service**
3. **Public Git repository** 에 이 저장소 URL 입력: `https://github.com/lee775/RemoteDesktop-relay`
   (또는 본인 GitHub 에 fork/clone 후 연결)
4. 설정 확인: Runtime=Node, Build=`npm install`, Start=`node server.js`, Plan=**Free**
5. **Create Web Service** → 배포 완료되면 URL 확인 (예: `https://remotedesktop-relay-xxxx.onrender.com`)

배포 후 그 URL 을 알려주시면 앱이 자동으로 사용하도록 연결합니다.
(앱은 `wss://remotedesktop-relay-xxxx.onrender.com/ws` 형태로 접속합니다)

## 접속 주소 설정 (연결 횟수 제한의 기준)

릴레이는 주소 하나당 10초에 15번까지만 접속을 받습니다. 이때 "주소"를 무엇으로 볼지는 환경변수로 정합니다.

| 환경변수 | 뜻 |
|---|---|
| (없음) | 소켓의 상대 주소. 프록시 없이 직접 접속을 받는 서버용 |
| `CLIENT_IP_HEADER` | 앞단 프록시가 넣어 주는 헤더 이름. 예: `cf-connecting-ip` |
| `TRUST_PROXY_HOPS` | 앞에 있는 프록시 단계 수 N. `X-Forwarded-For` 의 오른쪽에서 N번째 값을 씁니다 |

- `X-Forwarded-For` 의 맨 앞 값은 접속하는 쪽이 마음대로 적어 보낼 수 있어서 쓰지 않습니다.
- Render 에서는 따로 지정하지 않아도 `cf-connecting-ip` 를 씁니다(Render 는 Cloudflare 뒤에 있습니다).
  끄려면 `CLIENT_IP_HEADER` 를 빈 값으로 지정합니다.
- 프록시 뒤인데 아무것도 설정하지 않으면 모든 접속이 프록시 주소 하나로 계산되어, 사용자 전체가 한 한도를 나눠 쓰게 됩니다.
  이 경우 서버 로그에 경고가 한 번 나옵니다.
- 헤더를 지정했는데 요청에 그 헤더가 없으면 그 접속은 소켓 주소로 계산하고, 로그에 경고가 한 번 나옵니다.
  배포한 뒤 이 경고가 보이면 앞단 프록시가 그 헤더를 넣어 주는지 확인하세요.
- 시작할 때 로그에 지금 쓰는 기준이 나옵니다: `접속 주소 기준: 헤더 cf-connecting-ip`

## 로컬 실행(테스트)

```
npm install
node server.js   # 기본 8080 포트
npm test         # 접속 주소 판정 · 횟수 제한 · 방 연결 시험
```

## 참고
- Render 무료 플랜은 유휴 시 슬립 → 첫 접속 시 30~50초 콜드스타트가 있을 수 있습니다.
  공유 중에는 호스트가 상시 연결을 유지하므로 깨어 있습니다.
