-- Add git info and callback tracking columns to sessions table
-- For P05_T04: Callback URL notifications with retry logic

-- Callback tracking
ALTER TABLE sessions ADD COLUMN callback_last_attempt TEXT;

-- Git info (populated on successful completion)
ALTER TABLE sessions ADD COLUMN commit_sha TEXT;
ALTER TABLE sessions ADD COLUMN branch TEXT;
ALTER TABLE sessions ADD COLUMN project_branch TEXT;
ALTER TABLE sessions ADD COLUMN files_changed INTEGER;
ALTER TABLE sessions ADD COLUMN insertions INTEGER;
ALTER TABLE sessions ADD COLUMN deletions INTEGER;
ALTER TABLE sessions ADD COLUMN diff TEXT;
