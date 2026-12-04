variable "project_id" {
  description = "GCP project that will own the service."
  type        = string
}

variable "region" {
  description = "Cloud Run region."
  type        = string
  default     = "us-central1"
}

variable "image" {
  description = "Container image built from infra/Dockerfile (Artifact Registry)."
  type        = string
}

variable "llm_provider" {
  description = "fake | ollama | http. Paid providers stay off in this template."
  type        = string
  default     = "fake"
  validation {
    condition     = contains(["fake", "ollama", "http"], var.llm_provider)
    error_message = "Paid providers are not enabled by this template."
  }
}

variable "web_allowed_origins" {
  description = "Exact origins allowed to embed the web widget. Never *."
  type        = list(string)
  default     = []
}

variable "budget_per_day_usd" {
  description = "Daily LLM spend cap enforced by the gateway."
  type        = number
  default     = 1
}

variable "enable_secrets" {
  description = "Wire Secret Manager secrets (they must exist beforehand)."
  type        = bool
  default     = true
}
