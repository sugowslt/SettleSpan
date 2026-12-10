# 로컬 승인 정산 대사

결제 서비스는 승인할 때 기대 원장과 아웃박스를 기록합니다. 정산 서비스는 `payment-approval-settlement.v1`을 소비해 별도 DB에 실제 원장을 기록합니다. 대사일은 `Asia/Seoul` 기준 승인 요청일입니다. `report`는 KRW 승인 건의 gross 금액과 net 정산 금액을 각각 비교합니다. 취소는 이 절차의 범위 밖입니다.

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
