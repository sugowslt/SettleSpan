# SettleSpan

결제 승인과 부분 취소가 정산 원장에 어떻게 반영되고, 누락이 생기면 어떻게 찾아 복구하는지 확인할 수 있는 Kotlin·Spring Boot 백엔드 프로젝트입니다. 결제 API와 정산 서비스를 Kafka로 연결하고, Prometheus와 Grafana에서 원장 차이와 서비스 장애를 확인합니다.

## 같은 취소가 두 번 전달되면

1만 원 결제를 3천 원과 7천 원으로 나눠 취소한 뒤 마지막 이벤트를 다시 보냈습니다. Kafka에서 세 건을 소비했지만 MySQL에는 취소 ID별로 한 건씩만 남았습니다. 수수료 3%를 뺀 승인액 9,700원에서 2,910원과 6,790원을 차감한 합계와 대사 차이는 모두 0원이었습니다.

- [통합 검사](scripts/check-cancellation.mjs): [CI](.github/workflows/ci.yml)처럼 두 서비스의 `bootJar`와 Kafka·MySQL 이미지를 준비한 뒤 `node scripts/check-cancellation.mjs`를 실행합니다. 결제 API는 로컬 승인과 H2, 정산은 Kafka와 MySQL을 사용합니다.
- [동시 소비 테스트](https://github.com/sugowslt/kotlin-order-settlement-async/blob/0b1e259825aba952bd953a19f3175ca169c532ad/app/src/test/kotlin/com/sugowslt/ordersettlementasync/approval/ApprovalSettlementLedgerTest.kt): H2에서 같은 결제의 취소 두 건을 각각 세 번씩 동시에 처리합니다. Kafka를 통한 재전송과는 별개입니다.
- [대사 모니터](scripts/settlement-monitor.test.mjs): `npm run verify`로 건수가 줄거나 같은 건수에서 ID가 교체될 때 직전 집계를 유지하는지 확인합니다.

## 프로젝트 저장소

| 저장소 | 하는 일 |
| --- | --- |
| [Payment Core API](https://github.com/sugowslt/kotlin-payment-core-api) | 결제 생성·조회·승인·부분 취소를 처리합니다. 멱등키와 DB 행 잠금으로 중복 처리와 상태 충돌을 막고, 정산에 보낼 이벤트를 결제 내역과 같은 트랜잭션에 기록합니다. Redis는 동시 요청을 거르는 보조 계층입니다. |
| [Order Settlement Async](https://github.com/sugowslt/kotlin-order-settlement-async) | Kafka 이벤트를 읽어 MySQL 정산 원장에 반영합니다. 부분 취소는 원래 승인일 내역을 바꾸지 않고 취소일에 별도로 기록합니다. 처리가 계속 실패하면 DLT에 보관한 뒤 누락된 건만 재처리합니다. |
| [Observability Lab](https://github.com/sugowslt/kotlin-backend-observability-lab) | Spring Actuator 지표를 Prometheus로 수집하고 Grafana에서 응답 지연과 오류를 확인합니다. 정상 요청과 장애 실험 요청을 분리해 경보가 울리고 해제되는 과정을 검증합니다. |

[Workspace Meta](https://github.com/sugowslt/workspace-meta)는 프로젝트 초기화와 서브모듈 동기화에 쓰는 보조 저장소입니다.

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
git clone --recurse-submodules https://github.com/sugowslt/SettleSpan.git
cd SettleSpan
npm run dev
```

별도 빌드나 배포는 필요 없습니다.

## 최근 검증 결과

2026-12-10에는 Kafka 3.7.1과 MySQL 8.0.44에서 정상 승인, 소비 지연, 누락 건 복구, 반복 재처리, 금액 불일치 검출을 확인했습니다. 로컬 운영 리허설에서 누락 한 건만 재처리해 건수와 gross·net 차이가 모두 0이 됐습니다. `npm run verify`는 CLI와 모니터 테스트, 쇼케이스 경로 4개를 확인합니다.

2026-08-22 로컬에서 다음 범위를 다시 확인했습니다.

- payment-core-api: Gradle 테스트 75개 통과, Vite 8 production build 성공, npm audit 취약점 0건
- order-settlement-async: Gradle 테스트 13개 통과
- backend-observability-lab: Gradle 테스트 7개 통과

MySQL·Kafka·Prometheus·Grafana를 포함한 Docker 통합 검증 결과는 각 프로젝트 README에 실행 환경과 함께 기록했습니다.

수치는 해당 날짜의 로컬 검증 결과이며 운영 환경 성능을 의미하지 않습니다.

## 실행 방법

통합 실행은 [정산 대사 운영 안내서](docs/approval-settlement.md)를, 개별 실행은 각 프로젝트 README를 참조하세요.
