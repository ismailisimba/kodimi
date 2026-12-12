# Cloud Run Deployment Script for Kodimi (Dual-Service Architecture)
Write-Host "Deploying Kodimi Services to Google Cloud Run (project: ismizo, region: europe-west4)..."

$PROJECT_ID = "ismizo"
$REGION = "europe-west4"
$BUCKET_NAME = "torrentz"
$WORKER_URL = "https://kodimi-worker-902784200253.europe-west4.run.app"

# Ensure gcloud project is set
gcloud config set project $PROJECT_ID

$workerEnvYaml = @"
NODE_ENV: "production"
IS_WORKER: "true"
GCS_BUCKET_NAME: "$BUCKET_NAME"
GCP_PROJECT_ID: "$PROJECT_ID"
SERVICE_URL: "$WORKER_URL"
GEMINI_MODEL: "gemini-4-neon"
GEMINI_FALLBACK_MODELS: "gemini-4-hydrogen,gemini-3.8-flash"
"@

$webEnvYaml = @"
NODE_ENV: "production"
IS_WORKER: "false"
WORKER_SERVICE_URL: "$WORKER_URL"
GCS_BUCKET_NAME: "$BUCKET_NAME"
GCP_PROJECT_ID: "$PROJECT_ID"
SERVICE_URL: "https://kodimi.mnembo.com"
GEMINI_MODEL: "gemini-4-neon"
GEMINI_FALLBACK_MODELS: "gemini-4-hydrogen,gemini-3.8-flash"
"@

$tmpWorkerEnv = [System.IO.Path]::ChangeExtension([System.IO.Path]::GetTempFileName(), ".yaml")
$tmpWebEnv = [System.IO.Path]::ChangeExtension([System.IO.Path]::GetTempFileName(), ".yaml")
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($tmpWorkerEnv, $workerEnvYaml, $utf8NoBom)
[System.IO.File]::WriteAllText($tmpWebEnv, $webEnvYaml, $utf8NoBom)

try {
  Write-Host "1. Deploying Dedicated Torrent Downloader Worker (kodimi-worker: 4Gi RAM, 2 vCPU, min-instances 0)..."

  gcloud run deploy kodimi-worker `
    --source . `
    --region $REGION `
    --platform managed `
    --allow-unauthenticated `
    --memory 4Gi `
    --cpu 2 `
    --min-instances 0 `
    --max-instances 1 `
    --concurrency 80 `
    --no-cpu-throttling `
    --timeout 3600 `
    --env-vars-file $tmpWorkerEnv `
    --set-secrets "ADMIN_PASSWORD=KODIMI_ADMIN_PASSWORD:latest,PRIVATE_PIN=KODIMI_PRIVATE_PIN:latest,MONGO_URI=KODIMI_MONGO_URI:latest,GEMINI_API_KEY=KODIMI_GEMINI_API_KEY:latest,JWT_SECRET=KODIMI_JWT_SECRET:latest,YT_DLP_COOKIES_B64=KODIMI_YT_DLP_COOKIES_B64:latest"

  Write-Host "2. Deploying Streaming Service (kodimi: 2Gi RAM, 2 vCPU, min-instances 0, max-instances 6)..."

  gcloud run deploy kodimi `
    --source . `
    --region $REGION `
    --platform managed `
    --allow-unauthenticated `
    --memory 2Gi `
    --cpu 2 `
    --min-instances 0 `
    --max-instances 6 `
    --concurrency 80 `
    --session-affinity `
    --cpu-throttling `
    --timeout 3600 `
    --env-vars-file $tmpWebEnv `
    --set-secrets "ADMIN_PASSWORD=KODIMI_ADMIN_PASSWORD:latest,PRIVATE_PIN=KODIMI_PRIVATE_PIN:latest,MONGO_URI=KODIMI_MONGO_URI:latest,GEMINI_API_KEY=KODIMI_GEMINI_API_KEY:latest,JWT_SECRET=KODIMI_JWT_SECRET:latest,YT_DLP_COOKIES_B64=KODIMI_YT_DLP_COOKIES_B64:latest"
} finally {
  if (Test-Path $tmpWorkerEnv) { Remove-Item $tmpWorkerEnv -Force }
  if (Test-Path $tmpWebEnv) { Remove-Item $tmpWebEnv -Force }
}

Write-Host "Dual-Service Deployment completed!"
