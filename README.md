![Rhyza logo](https://github.com/user-attachments/assets/716d3d7e-5c07-4836-b175-53af9e347ec5)

# Rhyza

## What is Rhyza?

Rhyza is a free, open source solution that enables financial service providers to extend their existing financial infrastructure with Interledger and offer Open Payments enabled accounts. Rhyza is an evolution of the [Rafiki](https://github.com/interledger/rafiki/) project.

You can find the documentation for Rhyza at [docs.rhyza.dev](https://docs.rhyza.dev).

## New to Interledger?

Never heard of Interledger before or would you like to learn more? Here are some excellent places to start:

- [Interledger Website](https://interledger.org/)
- [Open Payments](https://openpayments.dev/)

## Contributing

Please read the [contribution guidelines](.github/contributing.md) before submitting contributions. All contributions must adhere to our [code of conduct](.github/code_of_conduct.md).

## Community Calls

Our Rhyza community calls are open to our community members. We have them every third Tuesday at 14:30 UTC, via Google Meet.

**Google Meet joining info**

Video call link: https://meet.google.com/sms-fwny-ezc

Or dial: (GB) +44 20 3956 0467 PIN: 140 111 239#

More phone numbers: https://tel.meet/sms-fwny-ezc?pin=5321780226087

[Add to Google Calendar](https://calendar.google.com/calendar/event?action=TEMPLATE&tmeid=c2Uyc21oaGNla3M5cDFsbTgwcWR2a2x2bGRfMjAyNjA3MjFUMTQzMDAwWiBjX2NqMDI3Z21oc3VqazkxZXZpMjRkOXB2bXQ0QGc&tmsrc=c_cj027gmhsujk91evi24d9pvmt4%40group.calendar.google.com&scp=ALL)

## Local development environment

### Prerequisites

- [Node.js](https://nodejs.org/) (use [nvm](https://github.com/nvm-sh/nvm) for version management)
- [pnpm](https://pnpm.io/)
- [Docker](https://www.docker.com/)

### Installation and build

1. **Set up Node version**:

   ```shell
   nvm install
   nvm use
   ```

2. **Initialize git submodule**:
   This repository uses a git submodule for Open Payments specifications located at `open-payments-specifications/`.

   ```shell
   git submodule update --init --recursive
   ```

3. **Enable corepack and install dependencies**:

   ```shell
   corepack enable
   pnpm install
   ```

4. **Build the project**:
   ```shell
   pnpm -r build
   ```

### Running Tests

Tests in each package live under `test/`, split into tiers by folder:

- **Unit:** `test/unit/`. No external services needed. CI runs these on every PR.
- **Integration:** `test/integration/`. Needs Docker. Runs one file at a time. Some tests start their own containers via testcontainers; the client-lib tests currently need the local stack running (`pnpm docker:up`).
- **E2E:** the full end-to-end suite in `packages/tests-e2e`.

A `*.test.ts` anywhere else under `test/` is not run; `pnpm check:test-layout` (part of `pnpm checks`, which CI runs) fails on one.

| Use case                                      | Command                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- |
| All unit tests                                | `pnpm test:unit`                                                                            |
| All integration tests                         | `pnpm test:integration`                                                                     |
| Unit and integration                          | `pnpm test`                                                                                 |
| E2E suite                                     | `pnpm test:e2e`                                                                             |
| Type-check source and tests                   | `pnpm typecheck`                                                                            |
| One package, all tiers                        | `pnpm --filter payments-api-service test`                                                   |
| One package, one tier                         | `pnpm --filter payments-api-service test:unit`                                              |
| One package and everything that depends on it | `pnpm --filter ...payments-domain-lib test:unit`                                            |
| One file                                      | `pnpm --filter payments-api-service exec node --import tsx --test test/unit/cursor.test.ts` |

## Running with Docker Compose

The easiest way to run the entire stack is using Docker Compose.

```shell
pnpm docker up -d --build
```

### Monitoring & Dashboards

Once the services are running, you can monitor them at:

- **Grafana**: [http://localhost:4501](http://localhost:4501)
- **Redpanda (Kafka Console)**: [http://localhost:8080](http://localhost:8080)

### Cleanup

To stop and remove all containers, volumes, and images:

```shell
pnpm docker down --volumes --rmi all
```

## Project Architecture

The project follows a modular architecture based on **Domain-Driven Design (DDD)**, where each **Bounded Context (BC)** is split into several packages to ensure a separation of concerns.

- [Project Structure & Guidelines](./dev-docs/Structure%20&%20Guidelines.md)
- [Project Structure Diagram](./dev-docs/diagrams/structure.png)
- [Architecture Diagram](./dev-docs/diagrams/architecture.png)
- [Sequence Diagrams](./dev-docs/sequence-diagrams/)
