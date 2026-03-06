# kotlin-backendgo-workspace

Kotlin 백엔드 포트폴리오를 하나의 워크스페이스로 묶어 정리한 저장소입니다.

이 워크스페이스는 서로 성격이 다른 3개의 프로젝트를 한 흐름으로 보여주는 것이 목적입니다.

- `project1`: 결제 코어 API와 상태 전이, traceId, 대시보드 시연
- `project2`: Kafka/Redis/MySQL 기반 비동기 주문·정산 이벤트 처리
- `project3`: Prometheus/Grafana 기반 운영 관측성과 장애 드릴

## 1) 왜 이렇게 구성했는가
단일 프로젝트 하나만으로는 보여주기 어려운 내용을,
각 프로젝트가 서로 다른 주제를 담당하도록 나누어 포트폴리오 전체 밀도를 높였습니다.

- `project1`은 API 설계와 도메인 규칙
- `project2`는 비동기 이벤트 처리와 인프라 이해
- `project3`는 운영, 관측, 경보, 드릴

즉,
"API를 만들 수 있는가"에서 끝나지 않고
"비동기로 확장할 수 있는가", "운영 중 무엇을 봐야 하는가"까지 이어서 설명할 수 있도록 구성했습니다.

## 2) 프로젝트 구성

### 2-1. project1 - Payment Core API
- 결제 생성, 조회, 승인, 취소 API
- 상태 전이 규칙 검증
- Offset / Cursor 페이지네이션 비교
- `traceId` 기반 요청 추적
- Vue 기반 `Portfolio Showcase` / `Payment Live Demo Test` 제공

대표 확인 주소
- API: `http://localhost:8080`
- Swagger UI: `http://localhost:8080/swagger-ui.html`
- Dashboard: `http://localhost:5173`

### 2-2. project2 - Order Settlement Async
- 주문 이벤트 발행/소비 POC
- Kafka, Redis, MySQL, Docker Compose 기반 로컬 환경
- Adminer / Redis Commander / Kafka UI 제공
- 성능 실측 및 옵션 비교 실험 정리

대표 확인 주소
- App: `http://localhost:8080`
- Adminer: `http://localhost:18080`
- Redis Commander: `http://localhost:18081`
- Kafka UI: `http://localhost:18082`

### 2-3. project3 - Backend Observability Lab
- `traceId`, 구조화 로그, 표준 에러 응답
- Micrometer + Prometheus + Grafana 구성
- Alert rule, 드릴 자동화, TTD 측정
- `traffic_type` 라벨 분리와 오탐률 점검

대표 확인 주소
- App health: `http://localhost:8080/actuator/health`
- Prometheus: `http://localhost:19090`
- Grafana: `http://localhost:13000`

## 3) 가장 추천하는 보는 순서

### 3-1. 빠르게 전체 그림만 볼 때
1. `project1/dashboard` 실행
2. `Portfolio Showcase`에서 3개 프로젝트 전체 구조 확인
3. 각 프로젝트 README를 순서대로 읽기

### 3-2. 시연까지 포함해서 볼 때
1. `project1` 실행 후 `Payment Live Demo Test` 시연
2. `project2` 인프라를 띄우고 Kafka UI / Adminer / Redis Commander 확인
3. `project3`에서 Grafana / Prometheus / Alert rule / 드릴 결과 확인

이 순서대로 보면
요청 처리 -> 이벤트 처리 -> 운영 관측 흐름이 자연스럽게 이어집니다.

## 4) 공통 실행 메모

### 4-1. project1
```powershell
cd project1
.\gradlew.bat bootRun

cd dashboard
npm install
npm run dev
```

### 4-2. project2
```powershell
cd project2
docker compose up -d

cd app
.\gradlew.bat bootRun
```

### 4-3. project3
```powershell
cd project3

cd app
.\gradlew.bat bootRun

cd ..
docker compose up -d
```

## 5) 포트폴리오에서 특히 강조한 점
- 기능 구현만이 아니라 문서화까지 함께 남김
- README에 실행 방법, 검증 포인트, 성능 결과, 트러블슈팅을 같이 기록
- 단발성 데모가 아니라 재현 가능한 시나리오를 남김
- 각 프로젝트가 따로 노는 것이 아니라 서로 연결되도록 구성

## 6) 각 화면에서 무엇을 보면 되는가

### 6-1. project1 대시보드
- 세 프로젝트의 역할과 연결 관계
- 결제 API 실시간 호출 결과
- 상태 전이와 `traceId` 흐름

### 6-2. Kafka UI / Adminer / Redis Commander
- Kafka UI: 이벤트가 어떻게 발행되고 흐르는지
- Adminer: 저장된 데이터 상태
- Redis Commander: 캐시 키와 캐시 상태

### 6-3. Grafana / Prometheus
- Grafana: 메트릭 추이와 경보 흐름
- Prometheus: 타깃 수집 상태, rule, query 결과

## 7) 어떤 사람에게 보여주기 좋은가
- Kotlin / Spring Boot 기반 백엔드 포트폴리오를 보고 싶은 사람
- CRUD 이후 다음 단계로 무엇을 했는지 궁금한 사람
- 비동기 처리, 운영 관측, 장애 대응까지 확장한 흐름을 보고 싶은 사람

## 8) 세부 README
- `project1/README.md`
- `project2/README.md`
- `project3/README.md`

각 프로젝트 README에는 실행 방법, 시연 포인트, 검증 결과, 트러블슈팅이 더 자세히 정리되어 있습니다.

## 9) 라이선스
루트 및 각 프로젝트는 MIT License 기준으로 정리되어 있습니다. 자세한 내용은 각 디렉터리의 `LICENSE` 파일을 참고하세요.
