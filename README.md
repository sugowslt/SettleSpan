# Kotlin 백엔드 시리즈

결제 API, Kafka 기반 비동기 정산, 운영 관측을 각각 구현하고 한곳에서 살펴볼 수 있게 묶은 개인 학습 프로젝트입니다.

## 승인 정산 대사

```mermaid
flowchart TD
    Approve["결제 API에서 승인"] --> Expected[("결제 DB · 기대 원장")]
    Approve --> Outbox["정산 아웃박스"]
    Outbox --> Kafka["Kafka · 승인 정산 이벤트"]
    Kafka --> Consumer["정산 서비스에서 소비"]
    Consumer --> Actual[("정산 DB · 실제 원장")]

    Expected -->|"기준일 기대 건 조회"| Report["대사 CLI · 한국 시간 기준일"]
    Actual -->|"기준일 실제 건 조회"| Report
    Expected --> Monitor["승인·부분 취소 자동 대사"]
    Actual --> Monitor
    Monitor --> Alerts["Prometheus 경보 · Grafana"]
    Alerts -->|"기준일과 원장 종류 확인"| Report
    Report --> Result["결제별 상태와 건수·gross·net 차이 표시"]
    Result -->|MISSING| Replay["운영자가 누락 결제 ID로 단건 재처리"]
    Replay -->|"기존 정산 이벤트 재발행"| Outbox
    Replay -.->|반영 후 다시 조회| Report
```

결제 API가 승인과 부분 취소를 기록하면 정산 서비스가 Kafka 이벤트를 받아 원장에 반영합니다. 자동 대사는 두 원장을 비교해 누락과 금액 차이를 알립니다. 운영자는 기준일과 거래 ID를 확인한 뒤 누락된 건만 재처리합니다. [자동 대사와 운영 경보](docs/approval-settlement.md#자동-대사와-운영-경보)

## viewer

각 저장소 루트에 `viewer.html`이 있어 clone 후 브라우저에서 바로 열 수 있습니다.

workspace 전체를 볼 때는 서브모듈까지 함께 clone한 뒤 viewer를 실행합니다.

```bash
git clone --recurse-submodules https://github.com/sugowslt/kotlin-backendgo-workspace.git
cd kotlin-backendgo-workspace
npm run dev
```

별도 빌드나 배포는 필요 없습니다.

## 프로젝트

### [payment-core-api](https://github.com/sugowslt/kotlin-payment-core-api)
결제 생성·조회·승인·부분 취소 API입니다. DB 행 잠금과 멱등키를 최종 기준으로 승인·취소 중복 처리를 막고, Redis는 동시 진입을 빠르게 차단하는 보조 계층으로 사용합니다. 승인 성공 시 정산 원장과 로컬 아웃박스 이벤트를 같은 트랜잭션에 기록합니다.

### [order-settlement-async](https://github.com/sugowslt/kotlin-order-settlement-async)
주문 이벤트를 `202 Accepted`로 받고 Kafka에 발행한 뒤 Consumer가 MySQL 정산 원장을 만드는 프로젝트입니다. Kafka producer 멱등성, DB 유니크 제약, 재시도와 DLT 격리로 중복·실패 경계를 나눴습니다.

### [observability-lab](https://github.com/sugowslt/kotlin-backend-observability-lab)
Spring Actuator 지표를 Prometheus로 수집하고 Grafana 대시보드로 확인하는 프로젝트입니다. 정상·드릴 트래픽을 라벨로 분리하고 histogram 기반 p95, alert rule, 자동 프로비저닝을 구성했습니다.

## 최근 검증 결과

2026-12-10에는 Kafka 3.7.1과 MySQL 8.0.44에서 정상 승인, 소비 지연, 누락 건 복구, 반복 재처리, 금액 불일치 검출을 확인했습니다. 로컬 운영 리허설에서 누락 한 건만 재처리해 건수와 gross·net 차이가 모두 0이 됐습니다. `npm run verify`는 CLI 테스트 8개와 쇼케이스 경로 4개를 확인합니다.

2026-08-22 로컬에서 다음 범위를 다시 확인했습니다.

- payment-core-api: Gradle 테스트 75개 통과, Vite 8 production build 성공, npm audit 취약점 0건
- order-settlement-async: Gradle 테스트 13개 통과
- backend-observability-lab: Gradle 테스트 7개 통과

MySQL·Kafka·Prometheus·Grafana를 포함한 Docker 통합 검증 결과는 각 프로젝트 README에 실행 환경과 함께 기록했습니다.

수치는 해당 날짜의 로컬 검증 결과이며 운영 환경 성능을 의미하지 않습니다.

## 실행 방법

통합 실행은 [정산 대사 운영 안내서](docs/approval-settlement.md)를, 개별 실행은 각 프로젝트 README를 참조하세요.
