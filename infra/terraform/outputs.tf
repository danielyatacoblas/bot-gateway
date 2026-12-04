output "url" {
  description = "Public URL. Webhook endpoints: <url>/webhooks/<channel>."
  value       = google_cloud_run_v2_service.gateway.uri
}
