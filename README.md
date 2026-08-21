# Kotlin 백엔드 시리즈

결제 API, Kafka 기반 비동기 정산, 운영 관측을 각각 구현하고 한곳에서 살펴볼 수 있게 묶은 개인 학습 프로젝트입니다.

## 빠른 감각

```
payment-core-api → order-settlement-async → observability-lab
   결제/상태전이      이벤트 기반 처리          운영 관측/드릴
```

세부 구현은 각 프로젝트 README로, 구조는 아래 viewer로 바로 확인할 수 있습니다.

## viewer

각 저장소 루트에 `viewer.html`이 있어 clone 후 브라우저에서 바로 열 수 있습니다.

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
결제 생성·조회·승인·부분 취소 API입니다. DB 행 잠금과 멱등키를 최종 기준으로 승인·취소 중복 처리를 막고, Redis는 동시 진입을 빠르게 차단하는 보조 계층으로 사용합니다. 승인 성공 시 정산 원장과 로컬 아웃박스 이벤트를 같은 트랜잭션에 기록합니다.

### order-settlement-async
주문 이벤트를 `202 Accepted`로 받고 Kafka에 발행한 뒤 Consumer가 MySQL 정산 원장을 만드는 프로젝트입니다. Kafka producer 멱등성, DB 유니크 제약, 재시도와 DLT 격리로 중복·실패 경계를 나눴습니다.

### observability-lab
Spring Actuator 지표를 Prometheus로 수집하고 Grafana 대시보드로 확인하는 프로젝트입니다. 정상·드릴 트래픽을 라벨로 분리하고 histogram 기반 p95, alert rule, 자동 프로비저닝을 구성했습니다.

## 최근 검증 결과

2026-08-21 로컬에서 다음 범위를 다시 확인했습니다.

- payment-core-api: Gradle 테스트 75개 통과, Vue/Vite production build 성공, Compose MySQL·Redis 환경에서 같은 승인 키 재요청 `200`과 다른 키 재요청 `409` 확인
- order-settlement-async: Gradle 테스트 13개 통과, MySQL·Kafka 환경에서 정상 정산·중복 방지·재시도 후 DLT 이동 확인
- backend-observability-lab: Gradle 테스트 7개 통과, Prometheus rule 3개와 Grafana 자동 프로비저닝 확인, 정상 요청 100건 동안 false positive 0건 확인

수치는 해당 날짜의 로컬 검증 결과이며 운영 환경 성능을 의미하지 않습니다.

## 실행 방법

각 레포 README의 실행 섹션을 참조하세요.
