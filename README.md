# Kotlin 백엔드 시리즈

결제 API, Kafka 이벤트, 운영 관측까지 한 흐름으로 정리한 개인 사이드 프로젝트입니다.

## 빠른 감각

```
payment-core-api → order-settlement-async → observability-lab
   결제/상태전이      이벤트 기반 처리          운영 관측/드릴
```

세부 구현은 각 프로젝트 README로, 구조는 아래 viewer로 바로 확인할 수 있습니다.

## viewer

각 레포 루트에 `viewer.html`을 넣어뒀어요. clone만 해도 브라우저에서 바로 열면 됩니다.

workspace 전체를 볼 때는 아래처럼 실행하면 됩니다.

```bash
npm run dev
```

```bash
git clone git@github.com:sugowslt/kotlin-payment-core-api.git
open kotlin-payment-core-api/viewer.html

git clone git@github.com:sugowslt/kotlin-order-settlement-async.git
open kotlin-order-settlement-async/viewer.html

git clone git@github.com:sugowslt/kotlin-backend-observability-lab.git
open kotlin-backend-observability-lab/viewer.html
```

별도 빌드나 배포는 필요 없습니다.

## 프로젝트

### payment-core-api
결제 생성/조회/승인/취소 API. 상태 전이 규칙으로 invalid 상태 이동을 막고, Offset vs Cursor 조회를 비교했어요. traceId 추적도 들어가 있고, 테스트 코드도 있습니다. 로컬에서 `./gradlew bootRun`으로 실행합니다.

### order-settlement-async
주문 이벤트를 Kafka로 발행/소비하는 비동기 처리 프로젝트. MySQL, Redis, Kafka까지 docker-compose로 로컬 인프라를 재현했어요. throughput 반복 측정 기록이 있고, `docker compose up`으로 실행합니다.

### observability-lab
Spring Actuator + Prometheus + Grafana 운영 파이프라인. alert 드릴, false positive 점검, TTD 기록까지 있습니다. 로컬에서 `docker compose up`으로 대시보드를 띄울 수 있습니다.

## 실행 방법

각 레포 README의 실행 섹션을 참조하세요.
