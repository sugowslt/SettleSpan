# 로컬 승인 정산 대사

결제 서비스는 승인할 때 기대 원장과 아웃박스를 기록합니다. 정산 서비스는 `payment-approval-settlement.v1`을 소비해 별도 DB에 실제 원장을 기록합니다. 대사일은 `Asia/Seoul` 기준 승인 요청일입니다. `report`는 KRW 승인 건의 gross 금액과 net 정산 금액을 각각 비교합니다. 부분 취소 조정은 `report-adjustments`에서 취소일 기준으로 조회합니다.

## 실행

1. 이 저장소에서 Kafka와 정산 DB를 시작합니다.

   ```powershell
   docker compose -f compose.approval-settlement.yaml up -d --wait
   ```

2. 워크스페이스의 `project2/app`에서 정산 서비스를 시작합니다. 정산 저장소를 개별로 clone했다면 그 저장소의 `app`에서 실행합니다.

   ```powershell
   $env:SPRING_PROFILES_ACTIVE = 'prod,approval-settlement'
   $env:KAFKA_BOOTSTRAP_SERVERS = '127.0.0.1:19092'
   $env:DB_URL = 'jdbc:mysql://127.0.0.1:13307/approval_settlement'
   $env:DB_USERNAME = 'settlement'
   $env:DB_PASSWORD = 'local-settlement'
   .\gradlew.bat bootRun
   ```

3. 새 PowerShell 창에서 워크스페이스의 `project1`로 이동해 결제 API를 시작합니다. 결제 저장소를 개별로 clone했다면 그 저장소 루트에서 실행합니다. 같은 대사 환경을 다시 열 때는 같은 결제 DB 파일과 Compose 볼륨을 사용합니다. 이전 로컬 DB를 연결하면 기존 승인 스냅샷의 `created_at`도 한국 시간으로 해석됩니다.

   ```powershell
   $paymentDbDir = Join-Path (Split-Path -Parent $PWD.Path) '.tmp/approval-settlement-data'
   New-Item -ItemType Directory -Path $paymentDbDir -Force | Out-Null
   $paymentDbFile = (Join-Path $paymentDbDir 'payment').Replace('\', '/')
   $env:SPRING_PROFILES_ACTIVE = 'approval-settlement'
   $env:KAFKA_BOOTSTRAP_SERVERS = '127.0.0.1:19092'
   $env:DB_URL = "jdbc:h2:file:${paymentDbFile};MODE=MySQL"
   $env:PAYMENT_GATEWAY_PROVIDER = 'local'
   $env:PAYMENT_IDEMPOTENCY_REDIS_ENABLED = 'false'
   .\gradlew.bat bootRun
   ```

## 자동 대사와 운영 경보

위의 두 앱에 부분 취소 API가 있어야 합니다. 결제 `dcc69a6`, 정산 `3b36976`부터 지원합니다. 이전 버전에서 조정 조회가 404를 반환하면 수집 실패로 표시합니다. 관측 프로젝트의 Grafana 설정은 `project3/grafana/provisioning`에서 읽습니다.

워크스페이스 루트에서 다음 명령을 실행합니다. Node.js 24와 Docker Desktop에서 확인했습니다. 기본 서비스와 같은 Compose 프로젝트를 사용하고 기존에 별도 프로젝트명을 지정했다면 여기에도 지정합니다.

```powershell
docker compose -f compose.approval-settlement.yaml -f compose.settlement-ops.yaml up -d prometheus grafana
node scripts/settlement-monitor.mjs
```

[대사 지표](http://127.0.0.1:19120/metrics) · [Prometheus 경보](http://127.0.0.1:19190/alerts) · [Grafana 대시보드](http://127.0.0.1:13100/d/settlement-reconciliation)

모니터는 서울 기준 어제와 오늘, 아직 차이가 남은 날짜의 승인·취소 원장을 조회합니다. 조회가 끝나면 30초 뒤 다시 실행합니다. 재시작하면 마지막으로 저장한 날짜와 오늘 사이에 빠진 날짜도 확인합니다. 저장한 날짜가 없으면 어제와 오늘만 조회하므로 이전 날짜는 CLI로 별도 확인하세요.

로컬 `.settlement-dates.json`에는 날짜와 원장별로 승인·취소 건수와 정렬한 ID 목록의 SHA-256 해시를 저장합니다. 원본 ID, 금액, 토큰은 기록하지 않습니다. 날짜만 있는 파일과 건수까지 있는 버전 2 파일도 읽습니다. 버전 3으로 저장하며, 해시가 없는 항목은 처음 수집에 성공한 시점부터 ID를 비교할 기준이 생깁니다. 구버전 모니터와 파일을 공유하지 마세요.

| 상태 | 판단과 조치 |
| --- | --- |
| PENDING | 기본 300초 동안 반영을 기다립니다. 불일치 경보에서 제외합니다. |
| SettlementDiscrepancy | 30초 이상 불일치가 남았습니다. 로그의 날짜와 종류로 아래 `report` 또는 `report-adjustments`를 실행합니다. 원인을 해결한 MISSING만 해당 ID로 재발행합니다. 금액·시각·결제 ID 차이는 원장을 먼저 확인합니다. |
| SettlementMonitorUnhealthy | 수집 실패, 대상 중단 또는 마지막 성공 후 120초 경과 상태가 30초간 유지됐습니다. 두 API와 토큰을 확인합니다. 직전 수치나 경보 소실만으로 복구를 판단하지 않습니다. |

한 번에 최대 32일, API 응답당 2 MiB·10,000행, 한 주기 60초를 넘기면 수집 실패로 처리합니다. 모니터는 조회만 합니다. 외부 알림을 전송하지 않습니다. 재처리 후 수집 정상, 일치 건수 증가, 해당 불일치 0건을 함께 확인합니다.

결제·정산 API는 하루치 원장을 한 번에 반환합니다. 정산 원장 일부만 읽으면 이미 반영한 건도 누락으로 보일 수 있습니다. 반대로 결제 원장 일부만 읽으면 아직 누락된 건이 목록에서 사라질 수 있습니다.

CLI와 모니터는 원장 조회 응답이 `HTTP 200`이고 `Content-Range`가 없을 때만 대사합니다. `206 Partial Content`를 받으면 CLI는 보고서 없이 종료 코드 `1`을 반환합니다. 모니터는 해당 주기 전체를 수집 실패로 표시하고 직전 집계와 미해결 날짜를 유지합니다. 새 차이도 다음 수집이 성공해야 집계됩니다.

두 서비스 모두 승인 내역을 지우지 않고 취소 내역을 추가합니다. 따라서 `HTTP 200`이라도 직전 수집과 같은 날짜·원장·거래 유형에서 건수가 줄거나(`row_count_decreased`), 건수는 같지만 ID 목록이 바뀌면(`id_set_changed`) 수집 실패로 처리하고 직전 집계를 유지합니다. 로그에서 `side=expected`는 결제, `side=actual`은 정산입니다.

응답 순서만 달라지면 정상입니다. 처음부터 빠진 행이나 기존 행이 빠지면서 전체 건수가 늘어난 경우는 이 검사로 알 수 없습니다. CLI 단건 조회는 과거 수집 결과와 비교하지 않습니다.

- 같은 DB라면 원장 조회를 복구한 뒤 같은 파일로 다시 수집하세요. 재시작 직후에는 집계가 0으로 초기화되므로 수집 성공 여부부터 확인하세요. 늦게 들어온 정산까지 일치하면 어제보다 앞선 날짜는 다음 조회에서 빠집니다.
- DB를 초기화하거나 과거 원장을 정리할 때는 먼저 기존 차이를 CLI로 확인하고 해결하세요. 기존 파일은 보관하고 새 데이터셋에는 `SETTLEMENT_STATE_PATH`로 별도 경로를 지정하세요. 한 파일에는 모니터 하나만 기록합니다.

로그에 `date_limit=32`가 남으면 미해결 날짜와 중단 기간을 포함해 대사할 날짜가 총 32일을 넘은 상태입니다. 모니터는 원장을 조회하지 않고 기존 날짜 파일을 유지합니다. 저장된 날짜와 그 이후의 승인·취소를 CLI로 대사하세요. 누락과 불일치를 모두 해결한 뒤 `SETTLEMENT_STATE_PATH`에 새 파일 경로를 지정해 다시 시작하세요.

로컬 검증에서는 새 DB에 결제 아웃박스 자동 발행을 끄고 10,000원 승인과 3,000원 부분 취소를 접수했습니다. 테스트에만 `SETTLEMENT_GRACE_SECONDS=8`, `SETTLEMENT_POLL_SECONDS=2`를 사용했습니다. 두 경보가 발생한 뒤 승인만 재처리하자 취소 경보가 남았습니다. 정산 API를 중단하니 수집 경보가 추가됐고 재시작 후 취소를 재처리하자 두 건이 모두 일치했습니다. 취소 순정산액은 −2,910원 한 건이었습니다.

```powershell
npm run verify
docker compose -f compose.approval-settlement.yaml -f compose.settlement-ops.yaml exec -T -w /etc/prometheus prometheus promtool test rules alerts.test.yml
```

## 승인 확인과 단건 복구

이 저장소에서 아래 명령을 실행합니다. 테스트 결제마다 새 키를 사용합니다. 기본 운영 토큰을 바꿨다면 CLI 창에도 같은 `PAYMENT_WEBHOOK_REPLAY_TOKEN`을 설정합니다.

먼저 같은 PowerShell 창에 대사 조회 함수를 정의합니다. CLI 종료 코드 `2`는 조회가 완료됐고 확인할 차이가 있다는 뜻입니다. 이 함수는 PowerShell의 오류 즉시 중단 설정에서도 조회 결과를 보여주고, 입력 오류나 API 호출 실패는 오류로 처리합니다.

```powershell
function Show-SettlementReport {
    param(
        [Parameter(Mandatory)]
        [string]$BusinessDate,
        [int]$GraceSeconds = 300
    )

    $PSNativeCommandUseErrorActionPreference = $false
    node scripts/approval-settlement.mjs report $BusinessDate $GraceSeconds
    if ($LASTEXITCODE -notin 0, 2) {
        throw "대사 조회 실패 (종료 코드 $LASTEXITCODE)"
    }
}
```

```powershell
$api = 'http://127.0.0.1:8080/api/v1'
$key = [guid]::NewGuid().ToString()
$payment = Invoke-RestMethod -Method Post -Uri "$api/payments" -ContentType 'application/json' -Body (
    @{ orderId = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); idempotencyKey = $key; amount = 100.00; method = 'CARD' } |
        ConvertTo-Json -Compress
)
Invoke-RestMethod -Method Post -Uri "$api/payments/$($payment.id)/approve" -Headers @{ 'Idempotency-Key' = $key }
$date = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9)).ToString('yyyy-MM-dd')
Show-SettlementReport $date
```

`PENDING`은 아직 처리 유예기간에 있는 승인 건입니다. 기본 유예기간은 300초입니다. `Show-SettlementReport`의 두 번째 인수로 초를 지정할 수 있습니다. 유예가 끝나면 `MISSING`으로 표시합니다. `AMOUNT_MISMATCH`에는 양쪽 금액을 표시합니다. 같은 날의 합계 차이가 0이어도 개별 결제의 금액이 다르면 불일치로 남습니다.

단건 복구는 `differences`에서 `MISSING`인 행의 결제 ID를 확인한 뒤 실행합니다.

```powershell
$missingPaymentId = Read-Host '누락된 결제 ID'
node scripts/approval-settlement.mjs replay $missingPaymentId
Show-SettlementReport $date
```

`PUBLISHED`는 Kafka 발행 확인입니다. 실제 원장 반영은 다시 조회해 `differences`가 비어 있고 건수·gross·net 차이가 모두 0인지 확인합니다. 이미 반영된 결제를 반복 재처리하면 정산 서비스가 기존 행을 유지합니다. 같은 결제에서 금액이 다른 이벤트는 `payment-approval-settlement.v1-dlt`로 보냅니다.

## 지연과 누락 재현

- 소비 지연을 보려면 정산 서비스를 `APPROVAL_SETTLEMENT_CONSUMER_ENABLED=false`로 실행한 상태에서 결제를 승인합니다. 아웃박스 발행 후에도 `PENDING`인지 확인합니다. 같은 DB를 사용하는 정산 서비스에서 소비를 다시 활성화하고 차이가 사라지는지 확인합니다.
- 누락을 재현하려면 결제 서비스를 `PAYMENT_OUTBOX_WORKER_ENABLED=false`로 실행한 상태에서 결제를 승인합니다. `Show-SettlementReport $date 0`으로 바로 `MISSING`을 확인합니다. 그 결제 ID만 `replay`한 뒤 같은 조회 명령으로 차이를 다시 확인합니다.
- 중복 반영을 확인하려면 같은 결제 ID를 두 번 더 재처리합니다. 실제 원장의 행 수, gross 합계, net 합계를 비교합니다.
- 금액 불일치를 재현하려면 결제 워커를 끈 상태에서 새 테스트 결제를 승인합니다. 이 결제의 정상 이벤트를 보내기 전에 아래 명령으로 net이 다른 테스트 이벤트를 Kafka에 발행합니다.

  ```powershell
  $paymentId = [string]$payment.id
  $token = if ($env:PAYMENT_WEBHOOK_REPLAY_TOKEN) { $env:PAYMENT_WEBHOOK_REPLAY_TOKEN } else { 'local-dashboard-replay-token' }
  $snapshot = Invoke-RestMethod -Uri "$api/internal/approval-settlements?date=$date" -Headers @{ 'X-Webhook-Replay-Token' = $token } |
      Where-Object paymentId -eq $paymentId
  $topic = 'payment-approval-settlement.v1'
  $payload = @{
      version = 1
      eventType = 'SETTLEMENT_REQUESTED'
      eventId = "${topic}:$paymentId"
      paymentId = $paymentId
      requestedAtEpochMs = $snapshot.requestedAtEpochMs
      currency = 'KRW'
      grossAmount = $snapshot.grossAmount
      settlementAmount = '90.00'
  } | ConvertTo-Json -Compress
  "$paymentId|$payload" | docker compose -f compose.approval-settlement.yaml exec -T kafka /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server kafka:9092 --topic $topic --property parse.key=true --property 'key.separator=|'
  Show-SettlementReport $date 0
  ```

  `AMOUNT_MISMATCH`에서 기대 net 97.00과 실제 net 90.00을 확인합니다. 정상 이벤트를 `replay`한 뒤에도 실제 net은 90.00으로 유지됩니다. 이 단계에는 새 테스트 결제만 사용합니다.

## 다음 날 부분 취소 조정 확인

취소 API가 성공하면 결제 서비스는 취소 이력, 취소 ID별 기대 조정, 아웃박스를 같은 트랜잭션에서 기록합니다. 정산 서비스가 `payment-cancellation-settlement.v1`을 수신하면 별도 원장에 조정을 기록합니다. 날짜는 취소가 성공한 시각을 `Asia/Seoul`로 변환해 정합니다. 승인과 취소는 서로 다른 토픽에서 소비하므로 조정이 먼저 도착할 수 있습니다. 정산 서비스는 도착한 조정을 보관하고, 아직 조회되지 않는 승인은 승인일 대사에 남깁니다.

이 프로젝트는 승인 시 저장한 요율과 소수점 둘째 자리 `HALF_UP`을 취소에도 적용합니다. 이번 취소의 net 조정액은 취소 전까지의 누적 취소 net에서 이번 취소를 포함한 누적 취소 net을 뺀 값입니다. 기본 요율 300bp에서 10,000원 승인 후 3,000원을 취소하면 취소일 gross는 -3,000.00원, net은 -2,910.00원입니다. 이 방식은 프로젝트의 정산 선택입니다. 기능 도입 전에 끝난 취소는 소급 생성하지 않으며, 승인 스냅샷이 없는 이전 결제는 취소 이력만 기록합니다.

새 Compose 프로젝트 이름과 별도의 결제 DB 파일로 시작합니다. 위 예제의 Compose 명령에는 `-p`로 전용 프로젝트 이름을 지정하고, 결제 API 설정의 `DB_URL`에는 이 실행 전용 H2 파일 경로를 지정합니다. 결제 게이트웨이는 `local`을 사용합니다. 서울 시간 D일에 저장소 루트에서 아래 명령을 실행합니다.

```powershell
$api = 'http://127.0.0.1:8080/api/v1'
$key = [guid]::NewGuid().ToString()
$payment = Invoke-RestMethod -Method Post -Uri "$api/payments" -ContentType 'application/json' -Body (
    @{ orderId = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); idempotencyKey = $key; amount = 10000.00; method = 'CARD' } |
        ConvertTo-Json -Compress
)
Invoke-RestMethod -Method Post -Uri "$api/payments/$($payment.id)/approve" -Headers @{ 'Idempotency-Key' = $key }
$approvalDate = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9)).ToString('yyyy-MM-dd')
node scripts/approval-settlement.mjs report $approvalDate 0
```

D+1일에 같은 결제 ID로 3,000원을 취소합니다. 첫 번째 취소만 확인한 뒤 두 번째 취소를 실행합니다.

```powershell
$cancelDate = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(9)).ToString('yyyy-MM-dd')
$cancelUri = "$api/payments/$($payment.id)/cancel"
$firstKey = [guid]::NewGuid().ToString()
Invoke-RestMethod -Method Post -Uri $cancelUri -ContentType 'application/json' `
    -Headers @{ 'Idempotency-Key' = $firstKey } -Body '{"cancelAmount":3000.00}'
node scripts/approval-settlement.mjs report-adjustments $cancelDate 0

Invoke-RestMethod -Method Post -Uri $cancelUri -ContentType 'application/json' `
    -Headers @{ 'Idempotency-Key' = [guid]::NewGuid().ToString() } -Body '{"cancelAmount":2000.00}'
node scripts/approval-settlement.mjs report-adjustments $cancelDate 0
node scripts/approval-settlement.mjs report $approvalDate 0
```

아웃박스 발행과 정산 원장 반영이 끝나면 기대값과 실제값은 다음과 같습니다. 각 보고서의 `expectedMinusActual`은 건수, gross, net이 모두 0입니다.

| 조회 | 건수 | gross 합계 | net 합계 |
| --- | ---: | ---: | ---: |
| D일 승인 | 1 | 10,000.00 | 9,700.00 |
| D+1일 취소 조정, 첫 취소 반영 후 | 1 | -3,000.00 | -2,910.00 |
| D+1일 취소 조정, 두 번째 취소 반영 후 | 2 | -5,000.00 | -4,850.00 |

같은 취소 키로 API를 다시 호출하면 새 조정이 생기지 않습니다. 조정이 `MISSING`이면 `differences`에서 해당 `cancellationId`를 읽어 아래 명령에 전달합니다. 동일 조정 ID가 다시 들어와도 첫 원장 행을 유지합니다. 같은 ID의 내용이 충돌하거나 DB 오류로 소비 재시도를 소진하면 `payment-cancellation-settlement.v1-dlt`를 확인합니다. 원인을 해결한 뒤 해당 취소 ID를 재발행합니다.

```powershell
node scripts/approval-settlement.mjs replay-adjustment $cancellationId
node scripts/approval-settlement.mjs report-adjustments $cancelDate 0
```

자정을 기다리지 않고 경계를 확인하려면 결제 저장소 루트에서 `./gradlew test --tests '*ApprovalSettlementOperationsTest'`, 정산 저장소의 `app`에서 `./gradlew test --tests '*ApprovalSettlementLedgerTest'`를 실행합니다. 두 테스트는 고정 시각과 격리된 H2 DB로 실행합니다. Windows에서는 `./gradlew` 대신 `.\gradlew.bat`을 사용합니다. 이 저장소의 대사 CLI는 `node --test scripts/approval-settlement.test.mjs`로 확인합니다.


### Kafka·MySQL 검증 결과

별도 Compose 프로젝트에서 Kafka 3.7.1과 MySQL 8.0으로 검증했습니다. 결제 DB는 이 실행 전용 H2 파일을 사용했습니다. 결제 API의 테스트용 시계를 서울 자정 1ms 전과 자정으로 옮겨 위 표의 세 합계를 확인했습니다. 같은 취소 키를 다시 보내도 조정은 늘지 않았고, 승인일 원장 행은 바뀌지 않았습니다.

MySQL에서 취소 조정 저장을 의도적으로 실패시켰을 때 해당 이벤트가 DLT에 도착했습니다. 실패 조건을 제거하고 취소 ID를 재발행하자 조정 한 건만 기록됐습니다. 취소 조정이 승인보다 먼저 도착하는 경우에도 두 원장이 각각 반영됐습니다. 기존 승인 누락은 지정한 결제 ID만 재발행해 복구했습니다.
