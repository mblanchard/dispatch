# ============================================================================
# Phase 1 Manual Verification Script (PowerShell)
#
# This script performs end-to-end testing of the Dispatch service using curl.
# It tests the REST API endpoints and verifies the complete flow.
#
# Prerequisites:
# - Dispatch server running on port 3001
# - A git repository to test with
#
# Usage:
#   .\scripts\manual-test.ps1 [-RepoPath <path>]
#
# If RepoPath is not provided, the script will create a temporary test repo.
# ============================================================================

param(
    [string]$RepoPath = "",
    [string]$BaseUrl = "http://localhost:3001"
)

$ErrorActionPreference = "Stop"

# Configuration
$TempRepo = ""

# Helper functions
function Write-Info {
    param([string]$Message)
    Write-Host "[INFO] $Message" -ForegroundColor Blue
}

function Write-Success {
    param([string]$Message)
    Write-Host "[PASS] $Message" -ForegroundColor Green
}

function Write-Fail {
    param([string]$Message)
    Write-Host "[FAIL] $Message" -ForegroundColor Red
}

function Write-Warning {
    param([string]$Message)
    Write-Host "[WARN] $Message" -ForegroundColor Yellow
}

# Check if server is running
function Test-Server {
    Write-Info "Checking if Dispatch server is running at $BaseUrl..."

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/health" -Method Get -TimeoutSec 5
        Write-Success "Server is running"
        return $true
    }
    catch {
        Write-Fail "Server is not running at $BaseUrl"
        Write-Host ""
        Write-Host "Start the server with: npm run dev"
        return $false
    }
}

# Create temporary test repo if needed
function Initialize-Repo {
    if ($RepoPath -ne "") {
        if (-not (Test-Path "$RepoPath\.git")) {
            Write-Fail "Not a git repository: $RepoPath"
            exit 1
        }
        Write-Info "Using existing repo: $RepoPath"
    }
    else {
        $script:TempRepo = Join-Path $env:TEMP "dispatch-test-$(Get-Date -Format 'yyyyMMddHHmmss')"
        $script:RepoPath = $TempRepo

        Write-Info "Creating temporary test repo at $TempRepo..."

        New-Item -ItemType Directory -Path $TempRepo -Force | Out-Null
        Push-Location $TempRepo
        try {
            git init 2>$null | Out-Null
            git config user.email "test@test.com"
            git config user.name "Test User"
            "# Test Repository" | Out-File -FilePath "README.md" -Encoding utf8
            git add -A 2>$null
            git commit -m "Initial commit" 2>$null | Out-Null
        }
        finally {
            Pop-Location
        }

        Write-Success "Created temporary repo"
    }
}

# Cleanup
function Remove-TempRepo {
    if ($TempRepo -ne "" -and (Test-Path $TempRepo)) {
        Write-Info "Cleaning up temporary repo..."
        Remove-Item -Path $TempRepo -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ============================================================================
# Test Cases
# ============================================================================

function Test-HealthEndpoint {
    Write-Info "Testing GET /health..."

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/health" -Method Get
        if ($response.status -eq "healthy") {
            Write-Success "Health check passed"
            Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
        }
        else {
            Write-Fail "Health check failed"
            Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
        }
    }
    catch {
        Write-Fail "Health endpoint failed: $_"
    }
}

function Test-QueueEndpoint {
    Write-Info "Testing GET /queue..."

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/queue" -Method Get
        Write-Success "Queue endpoint working"
        Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
    }
    catch {
        Write-Fail "Queue endpoint failed: $_"
    }
}

function Test-SubmitValidWork {
    Write-Info "Testing POST /work with valid contract..."

    $taskId = "test-$(Get-Date -Format 'yyyyMMddHHmmss')"

    $contract = @{
        task_id = $taskId
        mode = "automated"
        kind = "implement"
        repo = $RepoPath
        input = @{
            prompt = "Create a simple test file with Hello World"
        }
    }

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/work" -Method Post -Body ($contract | ConvertTo-Json -Depth 10) -ContentType "application/json"

        if ($response.session_id) {
            Write-Success "Work submitted successfully"
            Write-Host "  Session ID: $($response.session_id)"
            return $response.session_id
        }
        else {
            Write-Fail "Work submission failed"
            Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
            return $null
        }
    }
    catch {
        Write-Fail "Work submission failed: $_"
        return $null
    }
}

function Test-SubmitInvalidWork {
    Write-Info "Testing POST /work with invalid contract (missing task_id)..."

    $contract = @{
        mode = "automated"
        kind = "implement"
        repo = $RepoPath
        input = @{
            prompt = "Test"
        }
    }

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/work" -Method Post -Body ($contract | ConvertTo-Json -Depth 10) -ContentType "application/json"
        Write-Fail "Expected 400 error but got success"
        Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
    }
    catch {
        $statusCode = $_.Exception.Response.StatusCode.value__
        if ($statusCode -eq 400) {
            Write-Success "Validation error returned correctly (400)"
            $errorBody = $_.ErrorDetails.Message
            Write-Host "  Response: $errorBody"
        }
        else {
            Write-Fail "Expected 400, got $statusCode"
        }
    }
}

function Get-SessionStatus {
    param([string]$SessionId)

    Write-Info "Testing GET /work/$SessionId..."

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/work/$SessionId" -Method Get
        Write-Success "Session status retrieved: $($response.status)"
        Write-Host "  Response: $($response | ConvertTo-Json -Compress)"
        return $response.status
    }
    catch {
        Write-Fail "Failed to get session status: $_"
        return $null
    }
}

function Test-GetNonexistentSession {
    Write-Info "Testing GET /work/nonexistent-id..."

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/work/00000000-0000-0000-0000-000000000000" -Method Get
        Write-Fail "Expected 404 error but got success"
    }
    catch {
        $statusCode = $_.Exception.Response.StatusCode.value__
        if ($statusCode -eq 404) {
            Write-Success "404 returned correctly for non-existent session"
            $errorBody = $_.ErrorDetails.Message
            Write-Host "  Response: $errorBody"
        }
        else {
            Write-Fail "Expected 404, got $statusCode"
        }
    }
}

function Test-CancelSession {
    Write-Info "Testing session cancellation..."

    $taskId = "cancel-test-$(Get-Date -Format 'yyyyMMddHHmmss')"

    $contract = @{
        task_id = $taskId
        mode = "automated"
        kind = "implement"
        repo = $RepoPath
        input = @{
            prompt = "Long running task for cancellation test"
        }
    }

    try {
        $response = Invoke-RestMethod -Uri "$BaseUrl/work" -Method Post -Body ($contract | ConvertTo-Json -Depth 10) -ContentType "application/json"
        $sessionId = $response.session_id

        if (-not $sessionId) {
            Write-Fail "Failed to submit work for cancellation test"
            return
        }

        Write-Info "  Submitted session: $sessionId"

        # Try to cancel
        $cancelResponse = Invoke-RestMethod -Uri "$BaseUrl/work/$sessionId" -Method Delete

        if ($cancelResponse.success) {
            Write-Success "Session cancelled successfully"
            Write-Host "  Response: $($cancelResponse | ConvertTo-Json -Compress)"
        }
        else {
            Write-Warning "Cancellation may have failed (session might have already completed)"
            Write-Host "  Response: $($cancelResponse | ConvertTo-Json -Compress)"
        }
    }
    catch {
        Write-Warning "Cancellation failed: $_"
    }
}

function Wait-ForCompletion {
    param(
        [string]$SessionId,
        [int]$MaxAttempts = 30,
        [int]$IntervalSeconds = 2
    )

    Write-Info "Polling for session completion (max $MaxAttempts attempts, ${IntervalSeconds}s interval)..."

    for ($i = 1; $i -le $MaxAttempts; $i++) {
        try {
            $response = Invoke-RestMethod -Uri "$BaseUrl/work/$SessionId" -Method Get
            $status = $response.status

            switch ($status) {
                "completed" {
                    Write-Success "Session completed successfully!"
                    Write-Host "  Final response: $($response | ConvertTo-Json -Compress)"
                    return $true
                }
                "failed" {
                    Write-Warning "Session failed"
                    Write-Host "  Final response: $($response | ConvertTo-Json -Compress)"
                    return $true
                }
                "cancelled" {
                    Write-Warning "Session was cancelled"
                    Write-Host "  Final response: $($response | ConvertTo-Json -Compress)"
                    return $true
                }
                { $_ -in "running", "queued" } {
                    Write-Host "  Attempt $i/$MaxAttempts : Status is $status"
                    Start-Sleep -Seconds $IntervalSeconds
                }
                default {
                    Write-Fail "Unknown status: $status"
                    return $false
                }
            }
        }
        catch {
            Write-Fail "Error polling status: $_"
            return $false
        }
    }

    Write-Warning "Timeout waiting for completion"
    return $false
}

function Test-SqliteDatabase {
    Write-Info "Checking SQLite database..."

    $dbPath = ".\data\dispatch.db"

    if (-not (Test-Path $dbPath)) {
        Write-Warning "Database file not found at $dbPath"
        return
    }

    if (Get-Command sqlite3 -ErrorAction SilentlyContinue) {
        Write-Host "  Sessions in database:"
        & sqlite3 $dbPath "SELECT id, task_id, status, created_at FROM sessions ORDER BY created_at DESC LIMIT 5;"
        Write-Host ""
        Write-Host "  Queue depth:"
        & sqlite3 $dbPath "SELECT COUNT(*) FROM work_queue;"
        Write-Success "Database inspection complete"
    }
    else {
        Write-Warning "sqlite3 not installed, skipping database inspection"
    }
}

function Test-Worktrees {
    Write-Info "Checking for orphaned worktrees..."

    $worktreesPath = ".\data\worktrees"

    if (Test-Path $worktreesPath) {
        $worktrees = Get-ChildItem $worktreesPath -ErrorAction SilentlyContinue
        $count = ($worktrees | Measure-Object).Count
        Write-Host "  Worktrees in data directory: $count"

        if ($count -gt 0) {
            $worktrees | Format-Table Name, LastWriteTime
        }
    }
    else {
        Write-Host "  No worktrees directory found"
    }
}

# ============================================================================
# Main
# ============================================================================

function Main {
    Write-Host ""
    Write-Host "============================================"
    Write-Host "  Dispatch Phase 1 Manual Verification"
    Write-Host "============================================"
    Write-Host ""

    # Setup
    if (-not (Test-Server)) {
        exit 1
    }
    Initialize-Repo

    Write-Host ""
    Write-Host "--- Basic Endpoint Tests ---"
    Write-Host ""

    Test-HealthEndpoint
    Test-QueueEndpoint

    Write-Host ""
    Write-Host "--- Work Submission Tests ---"
    Write-Host ""

    $sessionId = Test-SubmitValidWork
    Test-SubmitInvalidWork

    Write-Host ""
    Write-Host "--- Session Status Tests ---"
    Write-Host ""

    if ($sessionId) {
        Get-SessionStatus -SessionId $sessionId
    }

    Test-GetNonexistentSession

    Write-Host ""
    Write-Host "--- Cancellation Tests ---"
    Write-Host ""

    Test-CancelSession

    Write-Host ""
    Write-Host "--- Completion Polling ---"
    Write-Host ""

    if ($sessionId) {
        Wait-ForCompletion -SessionId $sessionId -MaxAttempts 10 -IntervalSeconds 1
    }

    Write-Host ""
    Write-Host "--- Database & Worktree Inspection ---"
    Write-Host ""

    Test-SqliteDatabase
    Test-Worktrees

    Write-Host ""
    Write-Host "============================================"
    Write-Host "  Manual Verification Complete"
    Write-Host "============================================"
    Write-Host ""

    # Cleanup
    Remove-TempRepo
}

# Run main
Main
