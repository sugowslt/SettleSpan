# kotlin-backendgo-workspace

Kotlin 백엔드 실습 내용을 포트폴리오로 정리한 워크스페이스입니다.

처음에는 결제 API 하나로 시작했는데, 진행하다 보니 "API 구현 -> 이벤트 처리 -> 운영 관측" 흐름까지 직접 이어서 보여주는 게 더 설득력 있다고 판단해서 3개 프로젝트로 확장했습니다.

- `project1`: 결제 코어 API + 상태 전이 + 대시보드 시연
- `project2`: Kafka/Redis/MySQL 기반 비동기 이벤트 처리
- `project3`: Prometheus/Grafana 기반 관측성 + 장애 드릴

## 이 저장소를 보는 가장 빠른 방법

### 1) 전체 그림 먼저 보기
1. `project1/dashboard` 실행
2. `Portfolio Showcase` 탭에서 3개 프로젝트 구조 확인
3. 각 프로젝트 README를 순서대로 확인

### 2) 시연까지 할 때
1. `project1`에서 `Payment Live Demo Test` 실행
2. `project2`에서 Kafka UI / Adminer / Redis Commander 확인
3. `project3`에서 Grafana / Prometheus / alert 동작 확인

이 순서대로 보면 흐름이 자연스럽습니다.

- 결제 요청이 어떻게 처리되는지
- 이벤트로 어떻게 확장되는지
- 운영에서는 어떤 지표와 로그를 보는지

## 프로젝트별 핵심 포인트

### project1
- 상태 전이가 명확한 결제 도메인 규칙
- `traceId`로 요청 추적
- Offset vs Cursor 조회 비교
- Vue 대시보드로 외부 시연 가능

주소
- API: `http://localhost:8080`
- Swagger: `http://localhost:8080/swagger-ui.html`
- Dashboard: `http://localhost:5173`

### project2
- 주문 이벤트 발행/소비 POC
- Kafka/Redis/MySQL를 로컬에서 직접 구성
- 성능 실측(반복 측정 + 옵션 비교) 기록

주소
- App: `http://localhost:8080`
- Adminer: `http://localhost:18080`
- Redis Commander: `http://localhost:18081`
- Kafka UI: `http://localhost:18082`

### project3
- Trace ID + 구조화 로그 + 표준 에러 응답
- Prometheus 수집, Grafana 시각화, alert rule 구성
- 드릴 자동화와 오탐률 점검까지 진행

주소
- Health: `http://localhost:8080/actuator/health`
- Prometheus: `http://localhost:19090`
- Grafana: `http://localhost:13000`

## 빠른 실행 메모

### project1
```powershell
cd project1
.\gradlew.bat bootRun

cd dashboard
npm install
npm run dev
```

### project2
```powershell
cd project2
docker compose up -d

cd app
.\gradlew.bat bootRun
```

### project3
```powershell
cd project3

cd app
.\gradlew.bat bootRun

cd ..
docker compose up -d
```

## 내가 이 워크스페이스에서 신경 쓴 부분
- 기능 구현만이 아니라, 실행/검증/문서화를 같이 남기는 것
- 실패 케이스와 트러블슈팅 기록을 숨기지 않는 것
- 프로젝트를 따로따로가 아니라 한 흐름으로 설명할 수 있게 만드는 것

## 세부 문서
- `project1/README.md`
- `project2/README.md`
- `project3/README.md`

## 라이선스
루트 및 각 프로젝트는 MIT License를 따릅니다. 자세한 내용은 각 `LICENSE` 파일을 참고하세요.
