#!/bin/bash

# ============================================================================
# Phase 1 Manual Verification Script
#
# This script performs end-to-end testing of the Dispatch service using curl.
# It tests the REST API endpoints and verifies the complete flow.
#
# Prerequisites:
# - Dispatch server running on port 3001
# - A git repository to test with
# - jq installed for JSON parsing (optional but recommended)
#
# Usage:
#   ./scripts/manual-test.sh [repo_path]
#
# If repo_path is not provided, the script will create a temporary test repo.
# ============================================================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Configuration
BASE_URL="${DISPATCH_URL:-http://localhost:3001}"
REPO_PATH="${1:-}"
TEMP_REPO=""

# Helper functions
log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[PASS]${NC} $1"
}

log_error() {
    echo -e "${RED}[FAIL]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

# Check if server is running
check_server() {
    log_info "Checking if Dispatch server is running at $BASE_URL..."

    if ! curl -s "$BASE_URL/health" > /dev/null 2>&1; then
        log_error "Server is not running at $BASE_URL"
        echo ""
        echo "Start the server with: npm run dev"
        exit 1
    fi

    log_success "Server is running"
}

# Create temporary test repo if needed
setup_repo() {
    if [ -n "$REPO_PATH" ]; then
        if [ ! -d "$REPO_PATH/.git" ]; then
            log_error "Not a git repository: $REPO_PATH"
            exit 1
        fi
        log_info "Using existing repo: $REPO_PATH"
    else
        TEMP_REPO=$(mktemp -d)
        REPO_PATH="$TEMP_REPO"

        log_info "Creating temporary test repo at $REPO_PATH..."

        cd "$REPO_PATH"
        git init > /dev/null 2>&1
        git config user.email "test@test.com"
        git config user.name "Test User"
        echo "# Test Repository" > README.md
        git add -A
        git commit -m "Initial commit" > /dev/null 2>&1
        cd - > /dev/null

        log_success "Created temporary repo"
    fi
}

# Cleanup
cleanup() {
    if [ -n "$TEMP_REPO" ] && [ -d "$TEMP_REPO" ]; then
        log_info "Cleaning up temporary repo..."
        rm -rf "$TEMP_REPO"
    fi
}

trap cleanup EXIT

# ============================================================================
# Test Cases
# ============================================================================

test_health_endpoint() {
    log_info "Testing GET /health..."

    response=$(curl -s "$BASE_URL/health")
    status=$(echo "$response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 || echo "")

    if [ "$status" = "healthy" ]; then
        log_success "Health check passed"
        echo "  Response: $response"
    else
        log_error "Health check failed"
        echo "  Response: $response"
        return 1
    fi
}

test_queue_endpoint() {
    log_info "Testing GET /queue..."

    response=$(curl -s "$BASE_URL/queue")

    if echo "$response" | grep -q '"depth"'; then
        log_success "Queue endpoint working"
        echo "  Response: $response"
    else
        log_error "Queue endpoint failed"
        echo "  Response: $response"
        return 1
    fi
}

test_submit_valid_work() {
    log_info "Testing POST /work with valid contract..."

    task_id="test-$(date +%s)"

    response=$(curl -s -X POST "$BASE_URL/work" \
        -H "Content-Type: application/json" \
        -d "{
            \"task_id\": \"$task_id\",
            \"mode\": \"automated\",
            \"kind\": \"implement\",
            \"repo\": \"$REPO_PATH\",
            \"input\": {
                \"prompt\": \"Create a simple test file with Hello World\"
            }
        }")

    session_id=$(echo "$response" | grep -o '"session_id":"[^"]*"' | cut -d'"' -f4 || echo "")

    if [ -n "$session_id" ]; then
        log_success "Work submitted successfully"
        echo "  Session ID: $session_id"
        echo "$session_id"  # Return for use in other tests
    else
        log_error "Work submission failed"
        echo "  Response: $response"
        return 1
    fi
}

test_submit_invalid_work() {
    log_info "Testing POST /work with invalid contract (missing task_id)..."

    response=$(curl -s -w "\n%{http_code}" -X POST "$BASE_URL/work" \
        -H "Content-Type: application/json" \
        -d "{
            \"mode\": \"automated\",
            \"kind\": \"implement\",
            \"repo\": \"$REPO_PATH\",
            \"input\": {
                \"prompt\": \"Test\"
            }
        }")

    http_code=$(echo "$response" | tail -1)
    body=$(echo "$response" | sed '$d')

    if [ "$http_code" = "400" ]; then
        log_success "Validation error returned correctly (400)"
        echo "  Response: $body"
    else
        log_error "Expected 400, got $http_code"
        echo "  Response: $body"
        return 1
    fi
}

test_get_session_status() {
    local session_id="$1"

    log_info "Testing GET /work/$session_id..."

    response=$(curl -s "$BASE_URL/work/$session_id")
    status=$(echo "$response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 || echo "")

    if [ -n "$status" ]; then
        log_success "Session status retrieved: $status"
        echo "  Response: $response"
        echo "$status"
    else
        log_error "Failed to get session status"
        echo "  Response: $response"
        return 1
    fi
}

test_get_nonexistent_session() {
    log_info "Testing GET /work/nonexistent-id..."

    response=$(curl -s -w "\n%{http_code}" "$BASE_URL/work/00000000-0000-0000-0000-000000000000")

    http_code=$(echo "$response" | tail -1)
    body=$(echo "$response" | sed '$d')

    if [ "$http_code" = "404" ]; then
        log_success "404 returned correctly for non-existent session"
        echo "  Response: $body"
    else
        log_error "Expected 404, got $http_code"
        echo "  Response: $body"
        return 1
    fi
}

test_cancel_session() {
    log_info "Testing session cancellation..."

    # Submit a work item
    task_id="cancel-test-$(date +%s)"

    response=$(curl -s -X POST "$BASE_URL/work" \
        -H "Content-Type: application/json" \
        -d "{
            \"task_id\": \"$task_id\",
            \"mode\": \"automated\",
            \"kind\": \"implement\",
            \"repo\": \"$REPO_PATH\",
            \"input\": {
                \"prompt\": \"Long running task for cancellation test\"
            }
        }")

    session_id=$(echo "$response" | grep -o '"session_id":"[^"]*"' | cut -d'"' -f4 || echo "")

    if [ -z "$session_id" ]; then
        log_error "Failed to submit work for cancellation test"
        return 1
    fi

    log_info "  Submitted session: $session_id"

    # Try to cancel
    cancel_response=$(curl -s -X DELETE "$BASE_URL/work/$session_id")

    if echo "$cancel_response" | grep -q '"success":true'; then
        log_success "Session cancelled successfully"
        echo "  Response: $cancel_response"
    else
        # May have already completed
        log_warn "Cancellation may have failed (session might have already completed)"
        echo "  Response: $cancel_response"
    fi
}

poll_for_completion() {
    local session_id="$1"
    local max_attempts="${2:-30}"
    local interval="${3:-2}"

    log_info "Polling for session completion (max ${max_attempts} attempts, ${interval}s interval)..."

    for i in $(seq 1 $max_attempts); do
        response=$(curl -s "$BASE_URL/work/$session_id")
        status=$(echo "$response" | grep -o '"status":"[^"]*"' | cut -d'"' -f4 || echo "")

        case "$status" in
            "completed")
                log_success "Session completed successfully!"
                echo "  Final response: $response"
                return 0
                ;;
            "failed")
                log_warn "Session failed"
                echo "  Final response: $response"
                return 0  # Still a valid completion
                ;;
            "cancelled")
                log_warn "Session was cancelled"
                echo "  Final response: $response"
                return 0
                ;;
            "running"|"queued")
                echo "  Attempt $i/$max_attempts: Status is $status"
                sleep $interval
                ;;
            *)
                log_error "Unknown status: $status"
                echo "  Response: $response"
                return 1
                ;;
        esac
    done

    log_warn "Timeout waiting for completion"
    return 1
}

check_sqlite() {
    log_info "Checking SQLite database..."

    db_path="./data/dispatch.db"

    if [ ! -f "$db_path" ]; then
        log_warn "Database file not found at $db_path"
        return 0
    fi

    if command -v sqlite3 &> /dev/null; then
        echo "  Sessions in database:"
        sqlite3 "$db_path" "SELECT id, task_id, status, created_at FROM sessions ORDER BY created_at DESC LIMIT 5;"
        echo ""
        echo "  Queue depth:"
        sqlite3 "$db_path" "SELECT COUNT(*) FROM work_queue;"
        log_success "Database inspection complete"
    else
        log_warn "sqlite3 not installed, skipping database inspection"
    fi
}

check_worktrees() {
    log_info "Checking for orphaned worktrees..."

    if [ -d "./data/worktrees" ]; then
        worktree_count=$(ls -1 "./data/worktrees" 2>/dev/null | wc -l)
        echo "  Worktrees in data directory: $worktree_count"

        if [ "$worktree_count" -gt 0 ]; then
            ls -la "./data/worktrees"
        fi
    else
        echo "  No worktrees directory found"
    fi
}

# ============================================================================
# Main
# ============================================================================

main() {
    echo ""
    echo "============================================"
    echo "  Dispatch Phase 1 Manual Verification"
    echo "============================================"
    echo ""

    # Setup
    check_server
    setup_repo

    echo ""
    echo "--- Basic Endpoint Tests ---"
    echo ""

    # Basic tests
    test_health_endpoint
    test_queue_endpoint

    echo ""
    echo "--- Work Submission Tests ---"
    echo ""

    # Submit valid work and capture session ID
    session_output=$(test_submit_valid_work)
    session_id=$(echo "$session_output" | tail -1)

    # Submit invalid work
    test_submit_invalid_work

    echo ""
    echo "--- Session Status Tests ---"
    echo ""

    # Get session status
    if [ -n "$session_id" ]; then
        test_get_session_status "$session_id"
    fi

    # Get non-existent session
    test_get_nonexistent_session

    echo ""
    echo "--- Cancellation Tests ---"
    echo ""

    test_cancel_session

    echo ""
    echo "--- Completion Polling ---"
    echo ""

    # Poll for the first session to complete (if it hasn't)
    if [ -n "$session_id" ]; then
        poll_for_completion "$session_id" 10 1
    fi

    echo ""
    echo "--- Database & Worktree Inspection ---"
    echo ""

    check_sqlite
    check_worktrees

    echo ""
    echo "============================================"
    echo "  Manual Verification Complete"
    echo "============================================"
    echo ""
}

# Run main
main "$@"
