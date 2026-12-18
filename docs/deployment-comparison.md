# PayLink — One-Page Deployment Comparison

This page compares PayLink's current **Local Docker Compose Deployment** against two production cloud architectures—**Cloud Virtual Machine (VM + Managed DB)** and **Managed Container Service (ECS Fargate / Cloud Run + Managed Services)**—across **Cost**, **Scaling**, and **Operational Risk**.

---

## Side-by-Side Comparison Matrix

| Dimension | Option 1: Local Docker Compose *(Current)* | Option 2: Cloud VM (e.g., AWS EC2 / DigitalOcean Droplet + Managed Postgres) | Option 3: Managed Container Service (e.g., AWS ECS Fargate + RDS Multi-AZ + MSK / Cloud Run + Cloud SQL) |
| --- | --- | --- | --- |
| **Topology** | Single laptop/self-hosted runner running `app`, `postgres:16`, `kafka:3.9` KRaft, `mock-billers` | 1–2 Linux VMs (`4 vCPU / 8 GB RAM`) running Docker Compose + Managed PostgreSQL 16 + single-node Kafka or Managed Kafka | Serverless/managed `app` & `notifications` containers behind ALB + Multi-AZ Managed PostgreSQL + Managed Kafka (MSK/Confluent) |
| **Est. Monthly Cost (USD)** | **\$0 / mo** *(existing team hardware + electricity)* | **~\$95 – \$180 / mo** *(VM \$48 + Managed PG \$50 + backups/egress \$20–\$80)* | **~\$450 – \$950 / mo** *(Fargate tasks \$120 + Multi-AZ RDS \$180 + MSK \$150–\$500 + ALB/logs \$50)* |
| **Horizontal Scaling** | **None** (bound to 1 host CPU/RAM; max ~100–200 TPS locally) | **Manual / Vertical** (resize VM with brief downtime; add 2nd VM + Nginx manually) | **Automatic Horizontal** (auto-scale API replicas on CPU/RPS + Kafka consumer group partition scaling up to 1,000+ TPS) |
| **Availability & SLA** | **No SLA** (single laptop/power/ISP failure = total outage) | **~99.5% – 99.9%** (managed DB survives VM crash, but single VM reboot causes downtime) | **99.95% – 99.99%** (Multi-AZ failover, zero-downtime rolling/blue-green deploys, automated health replacement) |
| **Data Durability & Backups** | Local Docker volumes (`pgdata`, `kafkadata`); high data-loss risk on disk failure | Automated daily snapshots + point-in-time recovery (PITR) on Managed Postgres | Multi-AZ synchronous replication, encrypted automated PITR, cross-region snapshots |
| **Security & Regulatory Risk** | **High for real money** — local secrets, no WAF/VPC isolation, unhardened host OS | **Medium** — requires manual OS patching, SSH hardening, TLS renewal, firewall rules | **Low** — private VPC subnets, IAM roles, KMS/Secrets Manager, managed TLS & WAF, immutable audit retention |
| **Deployment & Rollback** | `docker compose up -d --build` + local `:previous` image tag rollback (~30s) | SSH/CI deploy script + Docker image tag rollback (~1–2 min) | Built-in ECS/Cloud Run revision rollback & circuit breaker on failed `/health` (~30s, zero downtime) |
| **Operational Effort** | Very low (two-command setup) | Medium (OS patches, monitoring, log shipping, cert rotation) | Low runtime ops; higher initial Terraform/IaC setup |

---

## Recommendation by PayLink Stage

1. **Phase 1–2 (Development, CI & Academic Demo — Now):** **Local Docker Compose** is ideal. It provides zero cloud spend, identical PostgreSQL 16 + Kafka KRaft + mock-biller fidelity, and deterministic two-command onboarding (`docker compose up --build`).
2. **Pilot / Early Commercial Launch (< 50k users):** **Cloud VM + Managed PostgreSQL** offers the best cost-to-reliability ratio (~\$120/mo), offloading ledger/audit durability to Managed PostgreSQL while keeping Docker Compose deployment simplicity.
3. **Production Scale & Central Bank / Regulatory Compliance (Millions of Customers, ≥ 100 TPS Peak):** **Managed Container Service (ECS Fargate + Multi-AZ RDS + MSK)** is mandatory. PayLink custodies customer funds and faces regulatory penalties for downtime or data loss; Multi-AZ failover, automated zero-downtime rollbacks, private VPC isolation, and horizontal auto-scaling justify the \$450–\$950/mo baseline.
