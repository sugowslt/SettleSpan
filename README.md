# Kotlin Portfolio — 백엔드 시리즈

결제 API → Kafka 이벤트 → 운영 관측성 한 흐름으로 정리한 Kotlin 백엔드 포트폴리오입니다.

## 빠른 감각

```
payment-core-api → order-settlement-async → observability-lab
   결제/상태전이      이벤트 기반 처리          운영 관측/드릴
```

한눈에 보려면 `docs/showcase.html`을, 세부 구현은 각 프로젝트 README로 이동합니다.

## 프로젝트

### payment-core-api
결제 생성/조회/승인/취소를 상태 전이 규칙으로 제한하고, Offset vs Cursor 조회, traceId 추적, Vue 대시보드까지 연결한 API입니다.

### order-settlement-async
주문 이벤트를 Kafka로 발행/소비하는 비동기 처리 POC입니다. Redis, MySQL, Kafka UI, Adminer, Redis Commander까지 로컬 인프라를 재현하고 성능을 반복 측정했습니다.

### observability-lab
traceId 기반 추적, 구조화 로그, Prometheus/Grafana 수집, alert 드릴, 정상 구간 false positive 점검까지 운영 관측성 전체 흐름을 다룹니다.

## 관련 링크

- 각 프로젝트별 README로 이동해 실행 방법과 시연 순서를 확인할 수 있습니다.

## 라이선스

MIT
