# Cloud Run template for bot-gateway. Documented, NOT applied: the demo runs at $0 locally.
# Applying it creates billable resources in your own GCP project.

terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

resource "google_service_account" "gateway" {
  account_id   = "bot-gateway"
  display_name = "bot-gateway runtime"
}

# Secrets are created out of band (gcloud secrets create ...) and only referenced here.
locals {
  secret_env = {
    SIM_WEBHOOK_SECRET      = "bot-gateway-sim-webhook-secret"
    WEB_SESSION_SECRET      = "bot-gateway-web-session-secret"
    PANEL_PASSWORD          = "bot-gateway-panel-password"
    TELEGRAM_BOT_TOKEN      = "bot-gateway-telegram-bot-token"
    TELEGRAM_WEBHOOK_SECRET = "bot-gateway-telegram-webhook-secret"
  }
}

resource "google_secret_manager_secret_iam_member" "access" {
  for_each  = var.enable_secrets ? local.secret_env : {}
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gateway.email}"
}

resource "google_cloud_run_v2_service" "gateway" {
  name                = "bot-gateway"
  location            = var.region
  deletion_protection = false
  ingress             = "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.gateway.email

    # v0.1 keeps state in SQLite inside one process: exactly one instance.
    # Scale to zero when idle. Data is ephemeral (demo); use Postgres for production.
    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.image

      ports {
        container_port = 8787
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }

      env {
        name  = "LLM_PROVIDER"
        value = var.llm_provider
      }
      env {
        name  = "ALLOW_PAID_LLM"
        value = "false"
      }
      env {
        name  = "TRUST_PROXY"
        value = "true"
      }
      env {
        name  = "WEB_ALLOWED_ORIGINS"
        value = join(",", var.web_allowed_origins)
      }
      env {
        name  = "BUDGET_PER_DAY_USD"
        value = tostring(var.budget_per_day_usd)
      }

      dynamic "env" {
        for_each = var.enable_secrets ? local.secret_env : {}
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/health"
        }
      }
    }
  }
}

# Webhooks come from the platforms, so the service is public; every request is
# still verified by its channel signature.
resource "google_cloud_run_v2_service_iam_member" "public" {
  name     = google_cloud_run_v2_service.gateway.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}
